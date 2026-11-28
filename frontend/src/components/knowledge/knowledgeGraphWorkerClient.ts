/**
 * Main-thread client for the knowledge graph layout Web Worker (slice G5, §3.7).
 * Reuses the single-slot supersession, structuredClone input isolation, strict
 * reply validation, bounded timeout and clean disposal patterns of
 * MapPlaneWorkerClient (components/map/mapPlaneWorkerClient.ts).
 */
import type {
  GraphLayoutInput,
  GraphLayoutResult,
  KnowledgeGraphWorkerRequest,
} from './knowledgeGraphWorkerProtocol';

export const GRAPH_WORKER_TIMEOUT_MS = 15_000;

export interface MinimalGraphWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: KnowledgeGraphWorkerRequest): void;
  terminate(): void;
}

export interface KnowledgeGraphLayoutJob {
  seq: number;
  result: Promise<GraphLayoutResult>;
  cancel(): void;
}

interface PendingJob {
  seq: number;
  input: GraphLayoutInput;
  resolve: (result: GraphLayoutResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function abortError(): Error {
  const err = new Error('Knowledge graph layout superseded');
  err.name = 'AbortError';
  return err;
}

function defaultWorkerFactory(): MinimalGraphWorker {
  return new Worker(new URL('./knowledgeGraph.worker.ts', import.meta.url), { type: 'module' });
}

function isValidLayoutResult(raw: unknown): raw is GraphLayoutResult {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<GraphLayoutResult>;
  if (!Array.isArray(candidate.positions)) return false;
  if (typeof candidate.ticksRun !== 'number' || !Number.isFinite(candidate.ticksRun) || candidate.ticksRun < 0) return false;
  if (typeof candidate.durationMs !== 'number' || !Number.isFinite(candidate.durationMs) || candidate.durationMs < 0) return false;
  for (const pos of candidate.positions) {
    if (!pos || typeof pos !== 'object') return false;
    if (typeof pos.id !== 'string' || pos.id.length === 0) return false;
    if (typeof pos.x !== 'number' || !Number.isFinite(pos.x)) return false;
    if (typeof pos.y !== 'number' || !Number.isFinite(pos.y)) return false;
  }
  return true;
}

export class KnowledgeGraphWorkerClient {
  private worker: MinimalGraphWorker | null = null;
  private nextSeq = 1;
  private inFlight: PendingJob | null = null;
  private queued: PendingJob | null = null;
  private disposed = false;
  private failed = false;

  constructor(
    private readonly createWorker: () => MinimalGraphWorker = defaultWorkerFactory,
    private readonly onFailure?: (err: Error) => void,
    private readonly timeoutMs: number = GRAPH_WORKER_TIMEOUT_MS,
  ) {}

  submit(input: GraphLayoutInput): KnowledgeGraphLayoutJob {
    const seq = this.nextSeq++;
    const result = new Promise<GraphLayoutResult>((resolve, reject) => {
      if (this.disposed) {
        reject(abortError());
        return;
      }
      if (this.failed) {
        reject(new Error('Knowledge graph layout worker is unavailable'));
        return;
      }
      let cloned: GraphLayoutInput;
      try {
        cloned = structuredClone(input);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.failWorker(error);
        reject(error);
        return;
      }
      if (this.queued) {
        this.settle(this.queued, abortError());
        this.queued = null;
      }
      const timer = setTimeout(() => this.onTimeout(seq), this.timeoutMs);
      const job: PendingJob = { seq, input: cloned, resolve, reject, timer };
      if (this.inFlight) {
        this.queued = job;
      } else {
        this.dispatch(job);
      }
    });
    return { seq, result, cancel: () => this.cancel(seq) };
  }

  dispose(): void {
    this.disposed = true;
    this.teardownWorker();
    const err = abortError();
    if (this.inFlight) this.settle(this.inFlight, err);
    if (this.queued) this.settle(this.queued, err);
    this.inFlight = null;
    this.queued = null;
  }

  private ensureWorker(): MinimalGraphWorker {
    if (!this.worker) {
      if (this.createWorker === defaultWorkerFactory && typeof Worker === 'undefined') {
        throw new Error('Web Workers are not available in this browser');
      }
      const w = this.createWorker();
      w.onmessage = (event) => this.handleMessage(event.data);
      w.onerror = (event) => this.failWorker(new Error(event?.message || 'Knowledge graph worker crashed'));
      w.onmessageerror = () => this.failWorker(new Error('Knowledge graph worker message deserialization failed'));
      this.worker = w;
    }
    return this.worker;
  }

  private dispatch(job: PendingJob): void {
    this.inFlight = job;
    try {
      this.ensureWorker().postMessage({ seq: job.seq, input: job.input });
    } catch (err) {
      this.failWorker(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      this.failWorker(new Error('Malformed worker reply'));
      return;
    }
    const msg = raw as { seq?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    if (typeof msg.seq !== 'number' || typeof msg.ok !== 'boolean') {
      this.failWorker(new Error('Malformed worker reply'));
      return;
    }
    if (!this.inFlight || msg.seq !== this.inFlight.seq) return;
    const done = this.inFlight;
    this.inFlight = null;
    clearTimeout(done.timer);

    if (!msg.ok) {
      const err = new Error(typeof msg.error === 'string' ? msg.error : 'Knowledge graph worker failed');
      done.reject(err);
      this.failWorker(err);
      return;
    }
    if (!isValidLayoutResult(msg.result)) {
      const err = new Error('Invalid layout coordinates from worker');
      done.reject(err);
      this.failWorker(err);
      return;
    }
    done.resolve(msg.result);
    if (this.queued) {
      const next = this.queued;
      this.queued = null;
      this.dispatch(next);
    }
  }

  private cancel(seq: number): void {
    if (this.queued?.seq === seq) {
      this.settle(this.queued, abortError());
      this.queued = null;
      return;
    }
    if (this.inFlight?.seq === seq) {
      this.settle(this.inFlight, abortError());
      this.inFlight = null;
      if (this.queued) {
        const next = this.queued;
        this.queued = null;
        this.dispatch(next);
      }
    }
  }

  private onTimeout(seq: number): void {
    if (this.inFlight?.seq !== seq && this.queued?.seq !== seq) return;
    this.failWorker(new Error('Knowledge graph layout worker timed out'));
  }

  private failWorker(err: Error): void {
    this.failed = true;
    this.teardownWorker();
    const active = this.inFlight;
    const waiting = this.queued;
    this.inFlight = null;
    this.queued = null;
    if (active) this.settle(active, err);
    if (waiting) this.settle(waiting, err);
    this.onFailure?.(err);
  }

  private teardownWorker(): void {
    if (!this.worker) return;
    const w = this.worker;
    this.worker = null;
    w.onmessage = null;
    w.onerror = null;
    if ('onmessageerror' in w) w.onmessageerror = null;
    w.terminate();
  }

  private settle(job: PendingJob, err: Error): void {
    clearTimeout(job.timer);
    job.reject(err);
  }
}
