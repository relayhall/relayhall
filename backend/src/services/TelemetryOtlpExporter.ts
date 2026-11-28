/**
 * TelemetryOtlpExporter — Bounded, non-blocking, zero-backpressure ring queue
 * and single-flight OTLP/HTTP drain (RH-TW1d, card `097c9b79`, `E742` / `E943`).
 *
 * Invariants:
 *   - `enqueue()` is synchronous O(1), non-throwing, zero awaits, zero I/O.
 *   - Drops oldest entry on overflow (`droppedQueueFullTotal`).
 *   - Rejects any non-Tier-0 item at `enqueue()` AND again inside `buildOtlpLogsBody()`.
 *   - Sheds expired items past `maxAgeMs` at the start of every `flush()`.
 *   - Owns a single-flight `inFlight` lock so concurrent ticks never overlap.
 *   - Emits rate-limited secret-safe operational warnings (<= 1 per 60s) carrying
 *     only `destinationDigest`, status/reason code, and integer counters.
 */
import {
  telemetryExportConfig,
  type TelemetryExportConfig,
} from '../utils/telemetryExportConfig';
import {
  buildOtlpLogsBody,
  type TelemetryExportItem,
} from '../utils/telemetryOtlpExport';
import {
  defaultTelemetryExportTransport,
  type TelemetryExportTransport,
} from './TelemetryExportTransport';
import { logCaughtWarning } from '../utils/secretSafeLog';

const WARNING_RATE_LIMIT_MS = 60_000;

export interface TelemetryExportCounters {
  enqueuedTotal: number;
  deliveredEventsTotal: number;
  deliveredBatchesTotal: number;
  droppedNonTier0Total: number;
  droppedExportShapeTotal: number;
  droppedQueueFullTotal: number;
  droppedExpiredTotal: number;
  droppedRetryExhaustedTotal: number;
  droppedNonRetryableTotal: number;
  droppedRedirectRefusedTotal: number;
  droppedOversizedResponseTotal: number;
  droppedAddressRefusedTotal: number;
  sendFailuresTotal: number;
}

class BoundedRingQueue<T> {
  private buf: Array<T | undefined> = [];
  private head = 0;
  private count = 0;

  get size(): number {
    return this.count;
  }

  push(item: T, maxCapacity: number): boolean {
    if (this.buf.length !== maxCapacity) {
      const preserved = this.drainAll();
      this.buf = new Array<T | undefined>(maxCapacity);
      this.head = 0;
      this.count = 0;
      const start = Math.max(0, preserved.length - maxCapacity);
      for (let i = start; i < preserved.length; i += 1) {
        this.buf[this.count] = preserved[i];
        this.count += 1;
      }
    }
    let evicted = false;
    if (this.count === maxCapacity) {
      this.buf[this.head] = undefined;
      this.head = (this.head + 1) % maxCapacity;
      this.count -= 1;
      evicted = true;
    }
    const tail = (this.head + this.count) % maxCapacity;
    this.buf[tail] = item;
    this.count += 1;
    return evicted;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) % this.buf.length;
    this.count -= 1;
    return item;
  }

  filterOut(shouldDrop: (item: T) => boolean): number {
    if (this.count === 0) return 0;
    const retained: T[] = [];
    let dropped = 0;
    for (let i = 0; i < this.count; i += 1) {
      const idx = (this.head + i) % this.buf.length;
      const val = this.buf[idx];
      this.buf[idx] = undefined;
      if (val === undefined) continue;
      if (shouldDrop(val)) {
        dropped += 1;
      } else {
        retained.push(val);
      }
    }
    this.head = 0;
    this.count = retained.length;
    for (let i = 0; i < retained.length; i += 1) {
      this.buf[i] = retained[i];
    }
    return dropped;
  }

  private drainAll(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const idx = (this.head + i) % this.buf.length;
      const val = this.buf[idx];
      if (val !== undefined) out.push(val);
    }
    return out;
  }
}

export interface TelemetryOtlpExporterDeps {
  getConfig?: () => TelemetryExportConfig;
  transport?: TelemetryExportTransport;
  nowMs?: () => number;
  warn?: (line: string) => void;
}

export class TelemetryOtlpExporter {
  private readonly getConfig: () => TelemetryExportConfig;
  private readonly transport: TelemetryExportTransport;
  private readonly nowMs: () => number;
  private readonly warn: (line: string) => void;
  private readonly ring = new BoundedRingQueue<TelemetryExportItem>();
  private inFlight = false;
  private lastWarnAtMs = -WARNING_RATE_LIMIT_MS;

  private readonly counters: TelemetryExportCounters = {
    enqueuedTotal: 0,
    deliveredEventsTotal: 0,
    deliveredBatchesTotal: 0,
    droppedNonTier0Total: 0,
    droppedExportShapeTotal: 0,
    droppedQueueFullTotal: 0,
    droppedExpiredTotal: 0,
    droppedRetryExhaustedTotal: 0,
    droppedNonRetryableTotal: 0,
    droppedRedirectRefusedTotal: 0,
    droppedOversizedResponseTotal: 0,
    droppedAddressRefusedTotal: 0,
    sendFailuresTotal: 0,
  };

  constructor(deps: TelemetryOtlpExporterDeps = {}) {
    this.getConfig = deps.getConfig ?? telemetryExportConfig;
    this.transport = deps.transport ?? defaultTelemetryExportTransport;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.warn = deps.warn ?? ((line: string) => { console.warn(line); });
  }

  isActive(): boolean {
    try {
      return this.getConfig().active;
    } catch {
      return false;
    }
  }

  queueSize(): number {
    return this.ring.size;
  }

  isInFlight(): boolean {
    return this.inFlight;
  }

  snapshotCounters(): Readonly<TelemetryExportCounters> {
    return { ...this.counters };
  }

  /**
   * Synchronous O(1), non-throwing enqueue called after PostgreSQL INSERT
   * succeeds with a non-null `event_id`.
   */
  enqueue(item: TelemetryExportItem): void {
    try {
      const cfg = this.getConfig();
      if (!cfg.active) return;

      if (
        item.policyTier !== 0 ||
        item.record?.policy?.tier !== 0 ||
        item.record?.content?.policy_tier !== 0
      ) {
        this.counters.droppedNonTier0Total += 1;
        return;
      }

      const evicted = this.ring.push(
        {
          ...item,
          attempt: item.attempt ?? 1,
          enqueuedAtMs: item.enqueuedAtMs ?? this.nowMs(),
        },
        cfg.queueMax,
      );
      if (evicted) {
        this.counters.droppedQueueFullTotal += 1;
      }
      this.counters.enqueuedTotal += 1;
    } catch (err) {
      logCaughtWarning('[TelemetryOtlpExporter] enqueue failed', err);
    }
  }

  async flush(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.active || !cfg.url) return;
    if (this.inFlight) return;
    this.inFlight = true;

    try {
      this.evictExpired(cfg.maxAgeMs);

      while (this.ring.size > 0) {
        const batch: TelemetryExportItem[] = [];
        const now = this.nowMs();
        while (batch.length < cfg.batchSize && this.ring.size > 0) {
          const next = this.ring.shift()!;
          if (now - (next.enqueuedAtMs ?? now) > cfg.maxAgeMs) {
            this.counters.droppedExpiredTotal += 1;
            continue;
          }
          batch.push(next);
        }

        if (batch.length === 0) break;

        const built = buildOtlpLogsBody(batch);
        this.counters.droppedNonTier0Total += built.droppedNonTier0;
        this.counters.droppedExportShapeTotal += built.droppedExportShape;

        if (built.exportedCount === 0) {
          continue;
        }

        const result = await this.transport.send({
          url: cfg.url,
          headers: cfg.headers,
          allowPrivateAddress: cfg.allowPrivateAddress,
          timeoutMs: cfg.timeoutMs,
          bodyJson: JSON.stringify(built.body),
        });

        if (result.ok) {
          this.counters.deliveredBatchesTotal += 1;
          this.counters.deliveredEventsTotal += built.exportedCount;
          continue;
        }

        this.counters.sendFailuresTotal += 1;
        if (result.kind === 'redirect_refused') {
          this.counters.droppedRedirectRefusedTotal += batch.length;
        } else if (result.kind === 'oversized_response') {
          this.counters.droppedOversizedResponseTotal += batch.length;
        } else if (result.kind === 'address_refused') {
          this.counters.droppedAddressRefusedTotal += batch.length;
        }

        if (result.retryable) {
          const afterSendNow = this.nowMs();
          for (const item of batch) {
            const nextAttempt = (item.attempt ?? 1) + 1;
            if (afterSendNow - (item.enqueuedAtMs ?? afterSendNow) > cfg.maxAgeMs) {
              this.counters.droppedExpiredTotal += 1;
              continue;
            }
            if (nextAttempt > cfg.maxAttempts) {
              this.counters.droppedRetryExhaustedTotal += 1;
              continue;
            }
            const evicted = this.ring.push({ ...item, attempt: nextAttempt }, cfg.queueMax);
            if (evicted) {
              this.counters.droppedQueueFullTotal += 1;
            }
          }
        } else {
          this.counters.droppedNonRetryableTotal += batch.length;
        }

        this.emitRateLimitedWarning(cfg.destinationDigest ?? 'none', result.reason ?? result.kind, result.status);
        break;
      }
    } catch (err) {
      logCaughtWarning('[TelemetryOtlpExporter] flush failed', err);
    } finally {
      this.inFlight = false;
    }
  }

  private evictExpired(maxAgeMs: number): void {
    const now = this.nowMs();
    const dropped = this.ring.filterOut((item) => now - (item.enqueuedAtMs ?? now) > maxAgeMs);
    this.counters.droppedExpiredTotal += dropped;
  }

  private emitRateLimitedWarning(
    destinationDigest: string,
    reason: string,
    status: number | undefined,
  ): void {
    const now = this.nowMs();
    if (now - this.lastWarnAtMs < WARNING_RATE_LIMIT_MS) return;
    this.lastWarnAtMs = now;
    this.warn(
      `[TelemetryOtlpExporter] export failed destination=${destinationDigest} ` +
        `reason=${reason} status=${status ?? 'none'} ` +
        `delivered=${this.counters.deliveredEventsTotal} ` +
        `droppedFull=${this.counters.droppedQueueFullTotal} ` +
        `droppedExpired=${this.counters.droppedExpiredTotal} ` +
        `droppedRetry=${this.counters.droppedRetryExhaustedTotal} ` +
        `droppedShape=${this.counters.droppedExportShapeTotal}`,
    );
  }
}

export const telemetryOtlpExporter = new TelemetryOtlpExporter();
