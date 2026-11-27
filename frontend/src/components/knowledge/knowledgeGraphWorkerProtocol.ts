/**
 * Message contract between KnowledgeGraphWorkerClient and knowledgeGraph.worker.
 * Kept dependency-free so both the main-thread client and the Web Worker share
 * the exact wire shape.
 */

export interface GraphLayoutNodeInput {
  id: string;
  x: number;
  y: number;
  pinned: boolean;
}

export interface GraphLayoutEdgeInput {
  source: string;
  target: string;
}

export interface GraphLayoutInput {
  nodes: GraphLayoutNodeInput[];
  edges: GraphLayoutEdgeInput[];
  ticks?: number;
}

export interface GraphLayoutNodePosition {
  id: string;
  x: number;
  y: number;
}

export interface GraphLayoutResult {
  positions: GraphLayoutNodePosition[];
  ticksRun: number;
  durationMs: number;
}

export interface KnowledgeGraphWorkerRequest {
  seq: number;
  input: GraphLayoutInput;
}

export type KnowledgeGraphWorkerReply =
  | { seq: number; ok: true; result: GraphLayoutResult }
  | { seq: number; ok: false; error: string };
