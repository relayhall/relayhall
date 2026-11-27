// changeTargetOperations.ts — the accepted operation values of a change
// target (card 0ea090b2; design W95 v1.4 section 3.2, census item 2 (a)).
//
// Each family module that registers a target with an `operation` field
// exports ONE accepted-operation constant for it, and that target's validator
// gates the requested operation through `isAcceptedOperation(<constant>, …)`,
// never through a literal list of its own. The constant lists every spelling
// the validator accepts, aliases included, because what the validator accepts
// is what a request can ask for.
//
// The step-up grace census (`stepUpGraceClassCensus.test.ts`) reads these
// constants: an operation value is destructive iff it matches
// `DESTRUCTIVE_OPERATION_PATTERN`, and a destructive value in a constant must be
// named by that target's `destructive` declaration in the target table.

/** An operation value that deletes, erases or purges (design section 3.2, census item 2 (a)). */
export const DESTRUCTIVE_OPERATION_PATTERN = /delete|erase|purge|hard/;

/** True when `value` is one of the `accepted` operation spellings. */
export function isAcceptedOperation<T extends string>(accepted: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (accepted as readonly string[]).includes(value);
}
