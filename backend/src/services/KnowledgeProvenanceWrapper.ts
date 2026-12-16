/**
 * KnowledgeProvenanceWrapper.ts — RH-KW1 candidate C (card `0b4b779b`).
 *
 * §7.6's quoting rule, discharged BY CONSTRUCTION for the model-facing
 * rendering of a knowledge search.
 *
 * ── THE RULE, AND WHY IT IS TWO RULES ──
 *
 * §7.6: "no source-authored byte is ever emitted outside a delimited quoted
 * block, AND no wrapper string ever contains a source-authored byte."
 *
 * Both halves matter and they fail differently. A renderer that fences the
 * snippet but interpolates the title into a heading has kept the first half
 * and broken the second; one that builds every label from core values but
 * drops the snippet in raw has done the reverse. So this module has exactly
 * two kinds of string in it:
 *
 *   • WRAPPER strings, built only from CORE-side values — the source's
 *     registry id8 and its `SERVICE_SLUG_PATTERN` slug, the compartment
 *     AFTER §7.2's equality check against the declared list, the sealed
 *     handle (base64url, structurally inert), and core-normalized typed
 *     values (`contentKind`, `score`, `updatedAt`).
 *   • QUOTED blocks, which are the ONLY place a source-authored byte appears,
 *     produced by the shipped fencing mechanisms — `mcp/shape.untrusted` for
 *     free text and `promptTemplate.quotedJsonBlock` for structured values.
 *
 * ── THE VOCABULARY ──
 *
 * The design calls this the **provenance wrapper**. "Envelope" is RESERVED
 * for the S-A4/G-7 authority sense and appears nowhere in this feature (§7.6,
 * and breakdown `abc71ffb` §1).
 *
 * ── THE DECLARED CHANGE THIS FILE FORCED (breakdown finding F1) ──
 *
 * `utils/promptTemplate.ts`'s `quotedJsonBlock` and `quotedMarkdownBlock` were
 * NOT exported, though §2.3 and §7.6 name both as shipped mechanisms this
 * feature applies. Candidate C exports them rather than copying them: a
 * second growing-fence implementation is a second thing to get wrong, and the
 * evidence report says plainly that this is a change to a shipped file, not
 * untouched reuse.
 */
import { untrusted } from '../mcp/shape';
import { quotedJsonBlock } from '../utils/promptTemplate';
import type { KnowledgeCoverage } from './KnowledgeCoverage';
import type { KnowledgeGroup, KnowledgeEmittedResult } from './KnowledgeFanoutExecutor';

/**
 * The provenance label for one source: core-side values only.
 *
 * `id8` is the registry id's first eight characters — the shipped short-id
 * convention — and the slug already satisfies `SERVICE_SLUG_PATTERN`
 * (`ServiceRegistry.ts:42`), so neither can carry a byte a source chose.
 */
export function sourceProvenance(sourceId: string, sourceSlug: string): string {
  return `${sourceSlug} (${sourceId.slice(0, 8)})`;
}

/**
 * One result, rendered.
 *
 * The order is deliberate: the core-owned metadata first, so a reader (human
 * or model) sees WHERE this came from before it sees any source bytes, and
 * the fenced blocks last.
 */
/**
 * SR-S1: true when a group has at least one hit, at least one hit carries
 * `match.strength`, and no hit has `match.strength === 'strong'`. Empty groups
 * and groups predating S4 thresholds (`strength` absent) return false.
 */
export function groupNoStrongMatch(
  results: ReadonlyArray<{ match?: { strength?: string } }>,
): boolean {
  return results.length > 0
    && results.some((r) => r.match?.strength === 'strong' || r.match?.strength === 'weak')
    && !results.some((r) => r.match?.strength === 'strong');
}

/**
 * E1191 S-KN-RESULTS: the one count line under "# Results" ("12 results from
 * 2 sources"), counting only the sources that returned something; null when
 * nothing was returned. The dashboard and `relayhall knowledge search
 * --explain` print the same words
 * (docs/contracts/knowledge-v2/fixtures-results-summary-v1.json).
 */
export function knowledgeResultsCountText(groups: ReadonlyArray<{ results: readonly unknown[] }>): string | null {
  const total = groups.reduce((n, g) => n + g.results.length, 0);
  if (total === 0) return null;
  const sources = groups.filter((g) => g.results.length > 0).length;
  return `${total} ${total === 1 ? 'result' : 'results'} from ${sources} ${sources === 1 ? 'source' : 'sources'}`;
}

/** E1191 S-KN-FLOOR: the core's words above results that no source rated a close match. */
export const NO_CLOSE_MATCH_TEXT = 'No close match. Nearest results by meaning:';

/**
 * E1191 S-KN-FLOOR: true when there are results and EVERY source that returned
 * some rated them all weak (`groupNoStrongMatch`). A source that rates nothing
 * (no `match.strength`: no thresholds configured) makes it false, since the
 * core cannot tell. Nothing is dropped or re-ranked: the floor is the source's
 * own (RelayBrain `rating_thresholds`, docs/knowledge-search.md).
 */
export function answerNoCloseMatch(
  groups: ReadonlyArray<{ results: ReadonlyArray<{ match?: { strength?: string } }> }>,
): boolean {
  const returned = groups.filter((g) => g.results.length > 0);
  return returned.length > 0 && returned.every((g) => groupNoStrongMatch(g.results));
}

export function renderResult(result: KnowledgeEmittedResult, provenance: string, rank?: number): string {
  const metadata = quotedJsonBlock({
    ...(rank !== undefined ? { rank } : {}),
    handle: result.handle,
    // Stable note id design v2 (slice N1): core-computed, the same values REST returns.
    ...(result.noteId ? { noteId: result.noteId } : {}),
    compartment: result.compartment,
    contentKind: result.contentKind,
    ...(result.category ? { category: result.category } : {}),
    score: result.score,
    ...(result.updatedAt ? { updatedAt: result.updatedAt } : {}),
    ...(result.parentHandle ? { parentHandle: result.parentHandle } : {}),
    ...(result.parentNoteId ? { parentNoteId: result.parentNoteId } : {}),
    // Search ratings (selector amendment v1.4 & v1.5): core-validated fields
    // and sealed handles; every source-authored string stays inside the fence.
    ...(result.explain ? { explain: result.explain } : {}),
    ...(result.authorityClass ? { authorityClass: result.authorityClass } : {}),
    ...(result.superseded ? { superseded: result.superseded } : {}),
    ...(result.match ? { match: result.match } : {}),
  });
  const compartmentId = typeof result.compartment === 'string' ? result.compartment : result.compartment.id;
  return [
    rank !== undefined
      ? `- Rank ${rank} — result from ${provenance}, compartment ${compartmentId}`
      : `- result from ${provenance}, compartment ${compartmentId}`,
    metadata,
    untrusted(`${provenance} title`, result.title),
    untrusted(`${provenance} snippet`, result.snippet),
  ].join('\n');
}

/** One group, rendered under its own core-authored heading. */
export function renderGroup(group: KnowledgeGroup, incomplete = false): string {
  const provenance = sourceProvenance(group.sourceId, group.sourceSlug);
  const heading = `## ${provenance} — ${group.results.length} result(s)`;
  const lines = [heading];
  if (group.reading) lines.push(quotedJsonBlock({ reading: group.reading }));
  if (group.results.length === 0) {
    lines.push(incomplete ? 'No results returned from this incomplete source.' : 'no matching authorized results');
  } else {
    if (groupNoStrongMatch(group.results)) lines.push('No strong match');
    lines.push(...group.results.map((result, index) => renderResult(result, provenance, index + 1)));
  }
  return lines.join('\n');
}

/** E1191: the summary lines under "# Results": the count, then the no-close-match sentence when it holds. */
function resultsSummaryLines(groups: readonly KnowledgeGroup[]): string[] {
  const count = knowledgeResultsCountText(groups);
  return [
    ...(count ? [count] : []),
    ...(answerNoCloseMatch(groups) ? [NO_CLOSE_MATCH_TEXT] : []),
  ];
}

/**
 * Card 40e0e542: the one sentence that says what the search covered. The
 * archive is whatever categories the sources declare as archive, and
 * `archive.declaredBy` names the CONSULTED sources that declare one, so the
 * sentence is true in each situation the record describes (the L3 review's
 * rider):
 *
 *   - no consulted source declares an archive: there was none to exclude or
 *     include, whatever the opt-in said;
 *   - the default scope: the declared archive was subtracted;
 *   - the opt-in, and EVERY source that declares an archive refused it: the
 *     archive was requested, not searched;
 *   - the opt-in otherwise: the archive was searched.
 */
export function knowledgeScopeSentence(coverage: Pick<KnowledgeCoverage, 'archive' | 'refusedBySource'>): string {
  const declaredBy = coverage.archive?.declaredBy ?? [];
  if (declaredBy.length === 0) return 'Searched: current knowledge (no consulted source declares an archive).';
  if (coverage.archive.included !== true) return 'Searched: current knowledge; archive excluded (pass includeArchive: true).';
  if (declaredBy.every((id) => coverage.refusedBySource.includes(id))) {
    return 'Scope requested: current knowledge and the archive; the archive sources refused.';
  }
  return 'Searched: current knowledge and the archive (includeArchive: true).';
}

/**
 * The whole response, COVERAGE FIRST.
 *
 * §7.3: "coverage FIRST, then groups (ordering load-bearing: MCP text budget
 * must be able to truncate results, never the honesty record)". This function
 * is where that ordering becomes a property of the emitted TEXT rather than
 * of an object's key order, and acceptance item 7's second clause drills it
 * by budgeting the output and asserting the coverage block survived.
 *
 * The coverage record is entirely core-authored — ids, enum tokens and
 * integers — so quoting it is belt-and-braces rather than a containment
 * requirement. It is quoted anyway: a reader that has to decide which blocks
 * are trustworthy has already lost, and a uniform rule costs nothing.
 */
export function renderKnowledgeResponse(
  coverage: KnowledgeCoverage,
  groups: readonly KnowledgeGroup[],
  auditRef: string,
  query = '',
): string {
  const incompleteSources = new Set([
    ...(coverage.partialSources ?? []).map(entry => entry.id),
    ...coverage.truncatedResults,
    ...coverage.invalidResults,
  ]);
  const degraded = coverage.timedOut.length > 0
    || coverage.unavailable.length > 0
    || coverage.refusedBySource.length > 0
    || coverage.refusedByPolicy.length > 0
    || coverage.skipped.length > 0
    || incompleteSources.size > 0;
  const canRetry = !coverage.unavailable.some(entry => entry.reason === 'rate-limited') && (
    coverage.timedOut.length > 0
    || coverage.unavailable.some(entry => entry.reason === 'transport')
    || coverage.partialSources?.some(entry => entry.reasons.some(reason => reason === 'deadline' || reason === 'store-unavailable'))
  );

  const incomplete = coverage.consulted.length > coverage.answered.length || incompleteSources.size > 0;
  const retryableIds = canRetry
    ? [...new Set([
      ...coverage.timedOut,
      ...coverage.unavailable.filter((entry) => entry.reason === 'transport').map((entry) => entry.id),
      ...(coverage.partialSources ?? [])
        .filter((entry) => entry.reasons.some((reason) => reason === 'deadline' || reason === 'store-unavailable'))
        .map((entry) => entry.id),
    ])]
    : [];
  const hasScopedRetry = retryableIds.length > 0 && retryableIds.length < coverage.consulted.length;
  const deadlineDiagnostics = (coverage.partialSources ?? [])
    .filter((entry) => entry.deadlineFired !== undefined)
    .map((entry) =>
      `Boundary timing: source ${entry.id} reported partial (${entry.reasons.join(', ')}) at ${
        entry.deadlineFired === 'caller_deadline'
          ? 'caller request deadline (caller_deadline)'
          : 'source cold/internal deadline (source_deadline)'
      }.`,
    );
  const wholeQuery = query.trim().toLowerCase();
  const hasShorterWord = Array.from(query.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu))
    .some(([word]) => word.length >= 3 && word.toLowerCase() !== wholeQuery);
  const board = hasShorterWord && incomplete && groups.every(group => group.results.length === 0) && groups.find(group =>
    group.sourceSlug === 'board' && coverage.consulted.includes(group.sourceId)
    && coverage.answered.includes(group.sourceId) && !incompleteSources.has(group.sourceId),
  );

  return [
    '# Knowledge search coverage',
    // §7.5: "A degraded answer … is STATED in the tool/page rendering, never
    // silent." The sentence is core's, and it is emitted before the record it
    // describes so a truncating reader cannot lose it.
    degraded
      ? 'Some sources did not give a complete answer. See the coverage record below.'
      : 'Every source in your queryable set answered.',
    ...deadlineDiagnostics,
    ...(board ? [
      'The RelayHall Board matches literal text. If requested, try a single distinctive word from the original query.',
      `Keep the existing filters and set sources to ${JSON.stringify([board.sourceId])} to search only the Board.`,
      ...(hasScopedRetry ? [`Keep the existing filters and set sources to ${JSON.stringify(retryableIds)} to retry only the incomplete source(s).`] : []),
    ] : canRetry ? [
      'Repeat the search with the same filters to try to recover missing results.',
      ...(hasScopedRetry ? [`Keep the existing filters and set sources to ${JSON.stringify(retryableIds)} to retry only the incomplete source(s) without re-querying complete sources.`] : []),
    ] : []),
    // Card 40e0e542 (owner ruling E127 (5)): every answer states which scopes
    // were searched, in core's words, before the record it summarises.
    knowledgeScopeSentence(coverage),
    quotedJsonBlock(coverage),
    `audit reference: ${auditRef}`,
    '',
    '# Results',
    ...resultsSummaryLines(groups),
    ...groups.map(group => renderGroup(group, incompleteSources.has(group.sourceId))),
  ].join('\n');
}
