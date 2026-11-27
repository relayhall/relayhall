/**
 * W95 (card 0ea090b2; design v1.4 section 4; owner ruling E988): "Approve
 * selected" — at most 10 requests, each shown in full on the review page before
 * one fresh sign-in that is bound to exactly those requests.
 *
 * The board decides everything: the class of each request, its digest, the cap
 * and the binding. This module only carries what the page needs to ask: the
 * cap the page enforces too, the review page's path, and the manifest hash the
 * sign-in names (the server recomputes it and refuses any other).
 */

/** E741: "batches of at most 10"; the server refuses an 11th (APPROVAL_BATCH_TOO_LARGE). */
export const APPROVAL_BATCH_MAX = 10;

/** The review page; nginx serves it with frame-ancestors 'none' and X-Frame-Options DENY. */
export const APPROVAL_BATCH_REVIEW_PATH = '/approvals-batch-review/';

/** The review page's route. Case-sensitive; the page itself refuses every spelling but the DENY one (round-1 B1). */
export const APPROVALS_BATCH_REVIEW_ROUTE = { path: APPROVAL_BATCH_REVIEW_PATH, caseSensitive: true } as const;

export interface BatchManifestItem { approvalId: string; decisionDigest: string }

/** What the board says about a pending request it lets this session decide, while a switch is on. */
export interface StepUpOffer {
  class: 'L' | 'B' | 'H';
  decisionDigest: string;
  grace: boolean;
  batch: boolean;
  verifierFlags: string[];
}

/** The red lines the review page draws (design sections 0A and 3.2), in words. */
export const VERIFIER_FLAG_SENTENCES: Record<string, string> = {
  removes_review: 'This removes review from the Task: nobody would verify it.',
  removes_verifier: 'This clears the Verifier.',
  requester_as_verifier: 'This names the requester as the Verifier.',
  assignee_as_verifier: "This names the Task's Assignee as the Verifier.",
};

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * sha256 of the canonical manifest: `[[approvalId, decisionDigest], ...]`,
 * lower-cased and sorted by id, as JSON — the same bytes the board hashes.
 */
export async function manifestHash(manifest: readonly BatchManifestItem[]): Promise<string> {
  const pairs = manifest.map((item) => [item.approvalId.toLowerCase(), item.decisionDigest.toLowerCase()])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const bytes = new TextEncoder().encode(JSON.stringify(pairs));
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/** The review page URL for these approval ids (a full navigation, so the page's own headers apply). */
export function batchReviewHref(ids: readonly string[]): string {
  return `/dashboard${APPROVAL_BATCH_REVIEW_PATH}?ids=${ids.map(encodeURIComponent).join(',')}`;
}
