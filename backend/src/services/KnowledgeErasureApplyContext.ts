// KnowledgeErasureApplyContext.ts — the decide-issued apply context of a
// `knowledge.note_erase` approval (note erase design v1.4, section 1.6 "One
// producer"; owner rulings E785 Q2 = B and E794).
//
// The erasure-order signer refuses any call that does not carry one of these.
// The predicate is an object identity THIS module minted, on the pattern of
// the arm evaluation the caller-assertion signer requires: the WeakSet is
// module-private and nothing exports a way to add to it but `issue…` below,
// which the shared decide path calls inside the decide transaction, for the
// approval it is applying, and nowhere else. A hand-built object with every
// field right is refused. A context is spent by the signer on first use, so
// one decision signs at most one order.

export type ErasureApplyQueryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface KnowledgeErasureApplyContext {
  /** The target type of the approval being applied. The signer admits `knowledge.note_erase` only. */
  readonly targetType: string;
  /** The approval being applied: the order's `rid`. */
  readonly approvalId: string;
  /** The decide transaction's client: the emitted nonce is recorded on it, so a rolled-back decide leaves no row. */
  readonly client: ErasureApplyQueryable;
}

const APPLY_CONTEXTS = new WeakSet<KnowledgeErasureApplyContext>();

/** Minted by the shared decide path for the approval it applies, inside its transaction. */
export function issueKnowledgeErasureApplyContext(input: {
  targetType: string; approvalId: string; client: ErasureApplyQueryable;
}): KnowledgeErasureApplyContext {
  const context: KnowledgeErasureApplyContext = Object.freeze({
    targetType: String(input.targetType),
    approvalId: String(input.approvalId).toLowerCase(),
    client: input.client,
  });
  APPLY_CONTEXTS.add(context);
  return context;
}

/** Was this object minted by THIS module and not yet spent? */
export function isKnowledgeErasureApplyContext(candidate: unknown): candidate is KnowledgeErasureApplyContext {
  return typeof candidate === 'object' && candidate !== null
    && APPLY_CONTEXTS.has(candidate as KnowledgeErasureApplyContext);
}

/** Spend a context: the signer calls this once it has admitted one. */
export function spendKnowledgeErasureApplyContext(context: KnowledgeErasureApplyContext): void {
  APPLY_CONTEXTS.delete(context);
}
