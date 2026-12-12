/**
 * Queue, estimates and inventory from the optional estate processing snapshot.
 */
export interface ProcessingPipeline {
  name: 'board' | 'notes' | 'documents';
  queued: number;
  running: number;
  retrying: number;
  failed: number;
  done: number;
  completedLastHour: number;
  secondsPerItem: number;
  etaSeconds: number;
  oldestPendingAt: string | null;
}

export type ProcessingStatus =
  | { available: false; reason: string }
  | {
    available: true;
    updatedAt: string;
    stale: boolean;
    state: 'idle' | 'working';
    pending: number;
    etaSeconds: number;
    pipelines: ProcessingPipeline[];
    inventory: {
      items: number;
      chunks: number;
      vectors: number;
      byCategory: Array<{ category: string; items: number; chunks: number; vectors: number }>;
    };
  };

export const PIPELINE_LABELS: Record<ProcessingPipeline['name'], string> = {
  board: 'Board reports and tasks',
  notes: 'Notes',
  documents: 'Uploaded documents',
};

const CATEGORY_LABELS: Record<string, string> = {
  'relayhall:report': 'Board reports',
  'relayhall:task': 'Board tasks',
  'relaybrain:note': 'Notes',
  'relaybrain:document': 'Documents (originals)',
  'relaybrain:document-text': 'Documents (extracted text)',
  'relaybrain:document-transcript': 'Documents (transcripts)',
};

export function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category;
}

/** "3 min 20 s", "45 s", "2 h 5 min"; "under a second" for 0 < s < 1. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 s';
  if (seconds < 1) return 'under a second';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  if (m > 0) return rest > 0 ? `${m} min ${rest} s` : `${m} min`;
  return `${rest} s`;
}

/**
 * Share of the current work that is done, 0..1: finished in the last hour against finished plus
 * still pending. An empty queue is complete (1). Never NaN.
 */
export function progressRatio(processing: { pending: number; pipelines: ProcessingPipeline[] }): number {
  if (processing.pending <= 0) return 1;
  const finished = processing.pipelines.reduce((sum, p) => sum + p.completedLastHour, 0);
  const total = finished + processing.pending;
  return total > 0 ? finished / total : 0;
}
