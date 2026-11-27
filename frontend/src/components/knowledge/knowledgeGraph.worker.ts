/// <reference lib="webworker" />
import { computeKnowledgeGraphLayout } from './knowledgeGraphLayout';
import type { KnowledgeGraphWorkerReply, KnowledgeGraphWorkerRequest } from './knowledgeGraphWorkerProtocol';

const scope: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<unknown>) => {
  const msg = event.data as Partial<KnowledgeGraphWorkerRequest> | null;
  if (!msg || typeof msg.seq !== 'number' || !Number.isSafeInteger(msg.seq) || !msg.input || typeof msg.input !== 'object') {
    return;
  }
  const { seq, input } = msg as KnowledgeGraphWorkerRequest;
  let reply: KnowledgeGraphWorkerReply;
  try {
    reply = { seq, ok: true, result: computeKnowledgeGraphLayout(input) };
  } catch (err) {
    reply = { seq, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  scope.postMessage(reply);
};
