/**
 * RelayBrain's processing snapshot as the Overview shows it: the queue per pipeline, an ETA,
 * the inventory by category and the newest processed items (estate view only, opt-in
 * `processing` block of `GET /api/knowledge-source-content-statistics/:id`).
 *
 * Titles never come from the source: the block carries item kinds and ids only. Reports and
 * Tasks are named from RelayHall's own caller-scoped lists, so a row shows a title only when
 * the viewer may read that Report or Task here.
 */
import { authenticatedFetch } from '../../utils/auth';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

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

export interface ProcessingItem {
  kind: 'report' | 'task' | 'note' | 'document';
  id: string;
  version: number;
  updatedAt: string | null;
  chunks: number;
  vectors: number;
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
    items: ProcessingItem[];
    itemsTruncated: boolean;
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

export const KIND_LABELS: Record<ProcessingItem['kind'], string> = {
  report: 'Report',
  task: 'Task',
  note: 'Note',
  document: 'Document',
};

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

/** How an item stands in search: every chunk embedded, keyword only so far, or no searchable text. */
export function itemSearchState(item: ProcessingItem): 'searchable' | 'keyword' | 'empty' {
  if (item.chunks <= 0) return 'empty';
  return item.vectors >= item.chunks ? 'searchable' : 'keyword';
}

/** Titles of the Reports and Tasks the viewer may read, by id (RelayHall's own lists). */
export async function loadBoardTitles(): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const read = async (path: string, key: 'reports' | 'tasks') => {
    try {
      const response = await authenticatedFetch(`${API}${path}`);
      if (!response.ok) return;
      const body = (await response.json()) as Record<string, unknown> | null;
      const rows = body && Array.isArray(body[key]) ? (body[key] as unknown[]) : [];
      for (const row of rows) {
        if (row && typeof row === 'object') {
          const r = row as Record<string, unknown>;
          if (typeof r.id === 'string' && typeof r.title === 'string') titles.set(r.id, r.title);
        }
      }
    } catch {
      // A list that cannot be read leaves its rows untitled; the table still shows them.
    }
  };
  await Promise.all([read('/reports?limit=100', 'reports'), read('/tasks?limit=100', 'tasks')]);
  return titles;
}
