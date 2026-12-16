/**
 * THE KNOWLEDGE SEARCH CONSOLE'S READ MODEL (card 1fd5de08, line 1).
 *
 * Every value on the console comes from the governed routes the MCP tools
 * use: `POST /knowledge-queries` (relayhall_knowledge_source_search) and
 * `GET /knowledge-contents` (relayhall_knowledge_source_get), plus the
 * caller's queryable set from `GET /knowledge-sources`. The core decides what
 * the caller may see and filters it before it answers; nothing here removes,
 * adds or reorders a result. The helpers below only DESCRIBE what the core
 * already returned: the explain view and the coverage lines are made from the
 * fields of the answer, never from a second request or a hidden field.
 */

import { stripLeadingFrontMatterForSnippet } from './markdown/knowledgeFrontMatter';

export type KnowledgeCompartment = string | { id: string; label?: string };

/** One entry of `GET /knowledge-sources`: a source this caller may query. */
export interface KnowledgeSource {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  categories?: string[];
  /** The archive categories the source declares (owner ruling E869: Browse never offers them). */
  archiveCategories?: string[];
  compartments?: string[];
  compartment_mode?: string;
  protocol_version?: number;
  claimsMode: string;
  /** The board's own source (F14-3b: it takes no compartment grants, so the Access tab never addresses it). */
  inProcess?: boolean;
  /** Notes design v1.2 ?6 (N9) and F14 ?3.6 (N10): present when this source supports bounded note neighbourhoods. */
  notes?: { protocol_version: 1; neighbourhood?: true; links?: true; list?: true; backlinks?: true; edges?: true };
  /** ATT-B5 (§6.1): document write and digestion capability metadata. */
  documents?: {
    maxBytes?: number;
    mediaTypes?: string[];
    digestion?: {
      ocr: boolean;
      ocrLanguages?: string[];
      captions: boolean;
      layout: 'docling' | 'text';
      embeddings?: 'off' | 'text' | 'multimodal';
      embeddingsExternal?: boolean;
      embeddingsProvider?: string;
      transcription?: 'off' | 'local' | 'external';
      transcriptionExternal?: boolean;
      transcriptionProvider?: string;
      transcriptionModel?: string;
    };
  };
  media?: { maxBytes: number; mediaTypes: string[] };
}

/** One result as it leaves the core: the reference is a sealed handle. */
export interface KnowledgeHit {
  handle: string;
  /** Stable note id (slice N1): the same for one reader and one note; never sent back to the core. */
  noteId?: string;
  title: string;
  snippet: string;
  contentKind: string;
  category?: string;
  compartment: KnowledgeCompartment;
  score?: number;
  updatedAt?: string;
  parentHandle?: string;
  parentNoteId?: string;
  original?: string;
  originalNoteId?: string;
  /** Search ratings (selector amendment v1.4): additive; `score` is unchanged. */
  explain?: KnowledgeExplain;
  authorityClass?: string;
  /** A newer version exists; `by` is its sealed handle, present only when the caller may read it. */
  superseded?: { by?: string; byNoteId?: string };
  /** Honest match numbers and rule notes (selector amendment v1.5): additive; `score` is unchanged. */
  match?: KnowledgeMatch;
}

/**
 * The key a reader uses to tell that two answers named the same note (stable
 * note id design v2 section 6, slice N1): the core's `noteId` when the answer
 * carries one, else the handle (an older core, or a request without a
 * principal). Every handle is sealed with a fresh nonce, so a handle alone
 * never matches a repeat.
 */
export function noteKey(entry: { handle: string; noteId?: unknown }): string {
  return typeof entry.noteId === 'string' && entry.noteId.length > 0 ? entry.noteId : entry.handle;
}

/** What the source said about one hit (core-validated). */
export interface KnowledgeExplain {
  retrievers?: string[];
  legs?: { lexical?: number; semantic?: number };
  sourceScore?: number;
  sourceScoreMax?: number;
  scoreKind?: string;
}

export interface KnowledgeMatch {
  meaning?: number;
  words: number;
  strength?: 'strong' | 'weak';
  wordScoreRaw?: number;
  rules?: string[];
}

export interface KnowledgeReading {
  kinds: string[];
  rules: string[];
  hint?: string;
  reranker?: string;
}

export interface KnowledgeGroup {
  sourceId: string;
  sourceSlug: string;
  reading?: KnowledgeReading;
  results: KnowledgeHit[];
}

export interface KnowledgeCoverage {
  consulted: string[];
  answered: string[];
  timedOut: string[];
  unavailable: { id: string; reason?: string; retryAfterSeconds?: number; httpStatus?: number; refusalCode?: string }[];
  refusedBySource: string[];
  refusedByPolicy: string[];
  skipped: { id: string; reason: string }[];
  partialSources?: { id: string; reasons: string[]; deadlineFired?: 'caller_deadline' | 'source_deadline' }[];
  truncatedResults: string[];
  invalidResults: string[];
  searchedCategories?: { id: string; categories: string[] | 'all' }[];
  archive?: { included: boolean; declaredBy?: string[] };
}

export interface KnowledgeAnswer {
  coverage: KnowledgeCoverage;
  groups: KnowledgeGroup[];
  auditRef: string;
}

/** `GET /knowledge-contents`: one byte window of a cited revision. */
export interface KnowledgeContent {
  content?: string;
  content_base64?: string;
  continuation?: string;
  sha256?: string;
  offset?: number;
  totalBytes?: number;
  byteLength?: number;
  truncated?: boolean;
  notModified?: boolean;
  provenance?: { sourceId?: string; compartment?: KnowledgeCompartment; contentKind?: string; category?: string };
  /** A v1 (legacy) answer names its compartment here, with no provenance block. */
  compartment?: string;
  retrieval?: { status: string; reasons: string[] };
  auditRef?: string;
}

/** A compartment as people read it: its label, with the id when both exist. */
export function compartmentText(compartment: KnowledgeCompartment | undefined): string {
  if (compartment === undefined) return '';
  if (typeof compartment === 'string') return compartment;
  return compartment.label ? `${compartment.label} (${compartment.id})` : compartment.id;
}

/** Short compartment label for compact list cards, omitting the raw UUID when a label exists. */
export function compartmentLabel(compartment: KnowledgeCompartment | undefined): string {
  if (compartment === undefined) return '';
  if (typeof compartment === 'string') return compartment;
  return compartment.label || compartment.id;
}

export interface InterleavedKnowledgeHit {
  group: KnowledgeGroup;
  groupIndex: number;
  hit: KnowledgeHit;
  rankIndex: number;
}

/**
 * Interleave hits across answering groups strictly by per-source rank
 * (Rank 1 from each source, then Rank 2, etc.). Never compares scores
 * or reranks across sources.
 */
export function interleaveKnowledgeGroups(groups: readonly KnowledgeGroup[]): InterleavedKnowledgeHit[] {
  const maxLen = groups.reduce((max, g) => Math.max(max, g.results.length), 0);
  const items: InterleavedKnowledgeHit[] = [];
  for (let rankIndex = 0; rankIndex < maxLen; rankIndex += 1) {
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      const group = groups[groupIndex];
      if (rankIndex < group.results.length) {
        items.push({ group, groupIndex, hit: group.results[rankIndex], rankIndex });
      }
    }
  }
  return items;
}

const TITLE_UNICODE_ESCAPE_RE = /\\u([0-9a-fA-F]{4})/g;

/**
 * Decode literal `\uXXXX` escapes in displayed knowledge titles into Unicode
 * characters when the code point is printable (>= 0x20, excluding control
 * range 0x7F..0x9F and UTF-16 surrogates 0xD800..0xDFFF). Malformed escapes
 * and disallowed code points remain untouched.
 */
export function unescapeKnowledgeTitle(raw: string): string {
  if (!raw || !raw.includes('\\u')) return raw;
  return raw.replace(TITLE_UNICODE_ESCAPE_RE, (match, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (
      !Number.isFinite(code)
      || code < 0x20
      || (code >= 0x7f && code <= 0x9f)
      || (code >= 0xd800 && code <= 0xdfff)
    ) {
      return match;
    }
    return String.fromCharCode(code);
  });
}

/** The compartments a source declares, as the scope selector describes them. */
export function sourceCompartmentsText(source: KnowledgeSource): string {
  if (source.compartment_mode === 'dynamic-opaque') return 'Compartments: set per item by the source';
  const declared = source.compartments ?? [];
  return declared.length ? `Compartments: ${declared.join(', ')}` : 'Compartments: none declared';
}

/** The score as a fixed two-place figure, or a plain "not reported". */
export function scoreText(score: number | undefined): string {
  return typeof score === 'number' && Number.isFinite(score) ? score.toFixed(2) : 'not reported';
}

/**
 * SEARCH RATINGS (knowledge views S9, owner answer Q4 A; selector amendment
 * v1.4): one hit's rating as every plane draws it, from the fields the core
 * returned and nothing else. The parity fixture
 * docs/contracts/knowledge-v2/fixtures-ratings-v1.4.json pins the same view
 * for REST, MCP, the CLI and this page.
 *
 *   - the bar is the source's OWN score against the best possible in the mode
 *     that ran (`explain.sourceScore / explain.sourceScoreMax`), never `score`;
 *     a source with one ranking sends no score, so it has no bar, only a rank;
 *   - "Words" / "Meaning" are the retrievers that matched;
 *   - the authority class is the source's;
 *   - "Superseded" links the newer version only when the core sealed one, which
 *     it does only for a version the viewer may read.
 */
export interface RatingView {
  barPercent: number | null;
  barLabel: 'score' | 'rank agreement' | null;
  chips: string[];
  authority: string | null;
  superseded: 'link' | 'word' | null;
}
const RATING_BAR_LABEL: Record<string, 'score' | 'rank agreement'> = { 'kf-weighted-rrf': 'score', 'rank-agreement': 'rank agreement' };
const RATING_CHIPS: Array<[string, string]> = [['lexical', 'Words'], ['semantic', 'Meaning']];
const RATING_AUTHORITY: Record<string, string> = {
  canonical: 'Canonical', 'wrap-up': 'Wrap-up', 'human-authored': 'Human-authored', 'agent-derived': 'Agent-derived',
};
export function ratingView(hit: Pick<KnowledgeHit, 'explain' | 'authorityClass' | 'superseded'>): RatingView {
  const explain = hit.explain ?? {};
  const { sourceScore, sourceScoreMax, scoreKind } = explain;
  const scored = typeof sourceScore === 'number' && Number.isFinite(sourceScore)
    && typeof sourceScoreMax === 'number' && Number.isFinite(sourceScoreMax) && sourceScoreMax > 0
    && typeof scoreKind === 'string' && scoreKind in RATING_BAR_LABEL;
  const barPercent = scored ? Math.floor(Math.min(1, Math.max(0, sourceScore / sourceScoreMax)) * 100 + 0.5) : null;
  const retrievers = Array.isArray(explain.retrievers) ? explain.retrievers : [];
  return {
    barPercent,
    barLabel: scored ? RATING_BAR_LABEL[scoreKind] : null,
    chips: RATING_CHIPS.filter(([name]) => retrievers.includes(name)).map(([, label]) => label),
    authority: (hit.authorityClass && RATING_AUTHORITY[hit.authorityClass]) || null,
    superseded: hit.superseded === undefined ? null : (hit.superseded.by ? 'link' : 'word'),
  };
}

/**
 * The distinct words of a query, lower-cased, two characters or longer. Used
 * only to point at the words of the caller's OWN query that appear in the
 * title or snippet the core returned.
 */
export function queryTerms(query: string): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 2);
  return [...new Set(words)];
}

/**
 * Exact `kf-bm25-v1` query-term counter (selector amendment v1.5, owner Q1 A;
 * parity fixture docs/contracts/knowledge-v2/fixtures-ratings-v1.5.json).
 */
export const KF_BM25_TOKENIZER_VERSION = 'kf-bm25-v1';
const KF_BM25_STOPWORDS = new Set([
  'the', 'an', 'and', 'or', 'but', 'of', 'to', 'for', 'in', 'on', 'at', 'by', 'with', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
  'not', 'no', 'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could', 'should',
  'may', 'might', 'than', 'then', 'so', 'if', 'into', 'about', 'over', 'under', 'out', 'up',
  'we', 'you', 'they', 'he', 'she', 'them', 'his', 'her', 'our', 'your', 'their',
  'oraz', 'lub', 'ani', 'ale', 'czy', 'jak', 'jest', 'sa', 'są', 'byc', 'być', 'bylo', 'było',
  'byla', 'była', 'nie', 'tak', 'to', 'ten', 'ta', 'te', 'tego', 'tej', 'tym', 'tych',
  'sie', 'się', 'ze', 'że', 'za', 'na', 'do', 'od', 'po', 'przez', 'przy', 'dla', 'jako',
  'juz', 'już', 'tez', 'też', 'wiec', 'więc', 'ktory', 'który', 'ktora', 'która', 'ktore', 'które',
  'jego', 'jej', 'ich', 'mi', 'mnie', 'nam', 'was', 'go', 'co', 'gdy', 'aby', 'bo', 'lecz', 'tylko', 'jeszcze',
]);
const KF_BM25_FOLD_EXTRA: Record<string, string> = {
  'ł': 'l', 'đ': 'd', 'ø': 'o', 'ħ': 'h', 'ı': 'i', 'ŧ': 't', 'æ': 'ae', 'œ': 'oe', 'þ': 'th', 'ð': 'd',
};

/** Distinct words from the submitted query, kept in their original spelling for literal Board search. */
export function boardRecoveryWords(query: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const [word] of query.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)) {
    const lower = word.toLowerCase();
    if (seen.has(lower) || Array.from(word).length < 3 || lower === query.trim().toLowerCase()
      || KF_BM25_STOPWORDS.has(lower) || /^(?:who|what|when|where|why|how|which|whom|whose)$/.test(lower)) continue;
    seen.add(lower);
    words.push(word);
  }
  return words.sort((a, b) => b.length - a.length).slice(0, 8);
}

function kfBm25Normalise(text: string): string {
  return text.normalize('NFKC').replace(/[ßẞ]/g, 'ss').toLowerCase();
}

function kfBm25Fold(token: string): string {
  const stripped = Array.from(token.normalize('NFKD')).filter((ch) => !/\p{M}/u.test(ch)).join('');
  return Array.from(stripped).map((ch) => KF_BM25_FOLD_EXTRA[ch] ?? ch).join('');
}

function kfBm25Forms(token: string): string[] {
  const folded = kfBm25Fold(token);
  return folded === token ? [token] : [token, folded];
}

export function kfBm25QueryTerms(query: string): string[] {
  const clean = kfBm25Normalise(query);
  const out: string[] = [];
  for (const m of clean.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const word = m[0];
    if (Array.from(word).length < 2 || KF_BM25_STOPWORDS.has(word)) continue;
    for (const form of kfBm25Forms(word)) {
      if (!KF_BM25_STOPWORDS.has(form)) out.push(form);
    }
  }
  for (const m of clean.matchAll(/[\p{L}\p{M}\p{N}]+(?:[._-]+[\p{L}\p{M}\p{N}]+)+/gu)) {
    const run = m[0];
    if (/[\p{Nd}._]/u.test(run)) out.push(...kfBm25Forms(run));
  }
  return [...new Set(out)];
}

export function kfBm25QueryTermCount(query: string): number {
  return kfBm25QueryTerms(query).length;
}

export interface MatchView {
  summary: string;
  meaningText: string | null;
  wordsText: string | null;
  strength: 'strong' | 'weak' | null;
  rawWordScore: string | null;
  rules: string[];
}

export function matchView(hit: Pick<KnowledgeHit, 'match'>, query: string): MatchView {
  const match = hit.match;
  if (!match || typeof match.words !== 'number' || !Number.isFinite(match.words)) {
    return { summary: 'not measured', meaningText: null, wordsText: null, strength: null, rawWordScore: null, rules: [] };
  }
  const hasMeaning = typeof match.meaning === 'number' && Number.isFinite(match.meaning);
  const meaningText = hasMeaning
    ? `Meaning ${Math.min(1, Math.max(0, match.meaning!)).toFixed(2)}`
    : 'Meaning not measured';
  const termCount = kfBm25QueryTermCount(query);
  const clampedWords = Math.min(1, Math.max(0, match.words));
  const wordsText = termCount > 0
    ? `Words ${Math.min(termCount, Math.max(0, Math.round(clampedWords * termCount)))} of ${termCount}`
    : `Words ${clampedWords.toFixed(2)}`;
  const strength = match.strength === 'strong' || match.strength === 'weak' ? match.strength : null;
  const rawWordScore = typeof match.wordScoreRaw === 'number' && Number.isFinite(match.wordScoreRaw)
    ? `raw BM25 ${match.wordScoreRaw.toFixed(2)}`
    : null;
  const rules = Array.isArray(match.rules) ? match.rules.filter((r): r is string => typeof r === 'string' && r.length > 0) : [];
  return {
    summary: `${meaningText} · ${wordsText}`,
    meaningText,
    wordsText,
    strength,
    rawWordScore,
    rules,
  };
}

export interface GroupMatchView {
  noStrongMatch: boolean;
  emptyGroup: boolean;
  readAs: string | null;
  rules: string[];
  hint: string | null;
  rerankerNote: string | null;
}

export function groupNoStrongMatch(results: ReadonlyArray<Pick<KnowledgeHit, 'match'>>): boolean {
  return results.length > 0
    && results.some((r) => r.match?.strength === 'strong' || r.match?.strength === 'weak')
    && !results.some((r) => r.match?.strength === 'strong');
}

/**
 * E1191 S-KN-RESULTS: how many results a search asks each source for, and the
 * most one source may return (the contract's `limitPerSource` bound, 1..25).
 * "Show more from <source>" asks that one source again at the maximum; the
 * search contract has no cursor, so 25 per source is as far as paging goes.
 */
export const KNOWLEDGE_LIMIT_PER_SOURCE = 8;
export const KNOWLEDGE_LIMIT_PER_SOURCE_MAX = 25;

/**
 * E1191 S-KN-RESULTS: the one count line above the results ("12 results from
 * 2 sources"), counting only the sources that returned something; null when
 * there is nothing to count (the empty state speaks then). The MCP rendering
 * and `relayhall knowledge search --explain` print the same words
 * (docs/contracts/knowledge-v2/fixtures-results-summary-v1.json).
 */
export function resultsCountText(groups: ReadonlyArray<Pick<KnowledgeGroup, 'results'>>): string | null {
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
 * (no `match.strength`: it has no thresholds configured) makes it false, since
 * the core cannot tell. The core never drops or re-ranks a result for this; the
 * floor is the source's own (RelayBrain `rating_thresholds`, docs/knowledge-search.md).
 */
export function answerNoCloseMatch(groups: ReadonlyArray<Pick<KnowledgeGroup, 'results'>>): boolean {
  const returned = groups.filter((g) => g.results.length > 0);
  return returned.length > 0 && returned.every((g) => groupNoStrongMatch(g.results));
}

export function groupMatchView(group: Pick<KnowledgeGroup, 'results' | 'reading'>): GroupMatchView {
  const reading = group.reading;
  const kinds = Array.isArray(reading?.kinds) ? reading!.kinds.filter((k): k is string => typeof k === 'string' && k.length > 0) : [];
  const rules = Array.isArray(reading?.rules) ? reading!.rules.filter((r): r is string => typeof r === 'string' && r.length > 0) : [];
  const hint = typeof reading?.hint === 'string' && reading.hint.length > 0 ? reading.hint : null;
  const rerankerNote = reading?.reranker === 'skipped' ? 're-ranker not applied' : null;
  return {
    noStrongMatch: groupNoStrongMatch(group.results),
    emptyGroup: group.results.length === 0,
    readAs: kinds.length > 0 ? `Read as: ${kinds.join(', ')}` : null,
    rules,
    hint,
    rerankerNote,
  };
}

export interface ExplainRow {
  term: string;
  detail: string;
}

export interface ExplainInput {
  hit: KnowledgeHit;
  /** 1-based position in the source's own list. */
  rank: number;
  groupSize: number;
  sourceId: string;
  sourceLabel: string;
  coverage: KnowledgeCoverage;
  query: string;
  formatInstant: (value: string) => string;
}

/**
 * WHY THIS RESULT IS HERE, from the fields the core already returned.
 *
 * The score and the order are the SOURCE's: the core clamps a score to 0..1,
 * keeps each source's own order and never reranks across sources. What the
 * source searched (its categories, the archive) is the core's coverage
 * record. The "your words" line compares the caller's own query with the
 * title and snippet on screen; it claims nothing about text it cannot see.
 */
export function explainHit(input: ExplainInput): ExplainRow[] {
  const { hit, coverage } = input;
  const rows: ExplainRow[] = [];
  const rating = ratingView(hit);
  const sourceScore = hit.explain?.sourceScore;
  const sourceScoreMax = hit.explain?.sourceScoreMax;
  const hasSourceScale =
    typeof sourceScore === 'number' && Number.isFinite(sourceScore)
    && typeof sourceScoreMax === 'number' && Number.isFinite(sourceScoreMax) && sourceScoreMax > 0
    && rating.barPercent !== null;
  rows.push({ term: 'Source', detail: `${input.sourceLabel} answered this search.` });
  rows.push({
    term: 'Score',
    detail: hasSourceScale
      ? `${scoreText(sourceScore)} of ${scoreText(sourceScoreMax)} max (${rating.barPercent}% on this source's fusion scale — see Rating below; not a 0–100% scale). The core never reranks across sources.`
      : typeof hit.score === 'number'
        ? `${scoreText(hit.score)} of 1.00, as the source ranked it. The core keeps every score between 0 and 1 and never reranks across sources.`
        : 'The source reported no score.',
  });
  rows.push({ term: 'Position', detail: `${input.rank} of ${input.groupSize} from this source, in the source's own order.` });
  if (hit.match) {
    const mv = matchView(hit, input.query);
    const parts = [mv.summary];
    if (mv.rawWordScore) parts.push(mv.rawWordScore);
    rows.push({ term: 'Match', detail: parts.join(' · ') });
    if (mv.rules.length) rows.push({ term: 'Rules', detail: mv.rules.join('; ') });
  }
  if (rating.barPercent !== null) {
    rows.push({
      term: 'Rating',
      detail: rating.barLabel === 'rank agreement'
        ? `${rating.barPercent}% rank agreement: how closely the source's rankings agreed on this result, against first in every ranking. It is not a measure of quality.`
        : `${rating.barPercent}% of the best score possible in this search: first for every retriever that ran, in a canonical note.`,
    });
  } else if (hit.explain) {
    rows.push({ term: 'Rating', detail: 'Not scored: the source ranked this result without a score to compare.' });
  }
  if (rating.chips.length) rows.push({ term: 'Matched on', detail: rating.chips.map((chip) => chip === 'Words' ? 'Words (the text)' : 'Meaning (similar ideas)').join(', ') });
  const legs = hit.explain?.legs;
  if (legs && (legs.lexical !== undefined || legs.semantic !== undefined)) {
    rows.push({ term: 'Ranks', detail: [legs.lexical !== undefined ? `words ${legs.lexical}` : '', legs.semantic !== undefined ? `meaning ${legs.semantic}` : ''].filter(Boolean).join(', ') });
  }
  if (rating.authority) rows.push({ term: 'Authority', detail: rating.authority });
  if (rating.superseded) {
    rows.push({ term: 'Superseded', detail: rating.superseded === 'link' ? 'A newer version exists; open it from the result.' : 'A newer version exists.' });
  }
  const visibleSnippet = stripLeadingFrontMatterForSnippet(hit.snippet);
  const haystack = `${hit.title}\n${visibleSnippet}`.toLowerCase();
  const found = queryTerms(input.query).filter((term) => haystack.includes(term));
  rows.push({
    term: 'Your words',
    detail: found.length
      ? `Found in the title or snippet: ${found.map((term) => `"${term}"`).join(', ')}.`
      : 'None of your words appear in the title or snippet; the source matched on text the snippet does not show.',
  });
  rows.push({ term: 'Content kind', detail: hit.contentKind });
  const searched = coverage.searchedCategories?.find((entry) => entry.id === input.sourceId)?.categories;
  const searchedText = searched === undefined
    ? ''
    : searched === 'all' ? ' The source searched all of its categories.' : ` The source searched: ${searched.join(', ')}.`;
  rows.push({ term: 'Category', detail: `${hit.category ?? 'None reported'}.${searchedText}` });
  rows.push({ term: 'Compartment', detail: compartmentText(hit.compartment) });
  if (hit.updatedAt) rows.push({ term: 'Updated', detail: input.formatInstant(hit.updatedAt) });
  if (coverage.archive?.declaredBy?.includes(input.sourceId)) {
    rows.push({
      term: 'Archive',
      detail: coverage.archive.included ? 'This search included the archive.' : 'This search left the archive out.',
    });
  }
  if (hit.parentHandle) rows.push({ term: 'Part of', detail: 'A section of a larger item. The reader opens this section.' });
  return rows;
}

export type SourceStateKind =
  | 'partial' | 'timedOut' | 'unavailable' | 'refusedBySource' | 'refusedByPolicy' | 'skipped';

export interface SourceState {
  id: string;
  kind: SourceStateKind;
  text: string;
}

function unavailableText(entry: KnowledgeCoverage['unavailable'][number]): string {
  const retry = typeof entry.retryAfterSeconds === 'number' ? `, try again in ${entry.retryAfterSeconds} s` : '';
  if (entry.reason === 'transport') return `unavailable (transport: the core could not reach this source)${retry}; this answer is incomplete.`;
  if (entry.reason === 'rate-limited') return `unavailable (rate-limited: the source is refusing more requests for now)${retry}; this answer is incomplete.`;
  if (entry.reason === 'request-refused') {
    const details = [
      typeof entry.httpStatus === 'number' ? `HTTP ${entry.httpStatus}` : '',
      entry.refusalCode ?? '',
    ].filter(Boolean);
    return `unavailable (request refused by source${details.length ? `: ${details.join(' · ')}` : ''}: check declared categories or selector filter)${retry}; this answer is incomplete.`;
  }
  return `unavailable${entry.reason ? ` (${entry.reason})` : ''}${retry}; this answer is incomplete.`;
}

const SKIP_TEXT: Record<string, string> = {
  kinds: 'not searched (it holds none of the selected content kinds).',
  categories: 'not searched (none of the selected categories apply, or all of its categories are archive).',
  'unsupported-selector': 'not searched (it does not support this selection).',
};

/**
 * Every source that did NOT give a complete answer, with what happened, in
 * the core's words. Each consulted source lands in exactly one outcome
 * bucket; a partial answer is an answered source with reasons.
 */
export function sourceStates(coverage: KnowledgeCoverage, label: (id: string) => string): SourceState[] {
  const states: SourceState[] = [];
  for (const entry of coverage.skipped) {
    states.push({ id: entry.id, kind: 'skipped', text: `${label(entry.id)}: ${SKIP_TEXT[entry.reason] ?? `not searched (${entry.reason}).`}` });
  }
  for (const id of coverage.timedOut) states.push({ id, kind: 'timedOut', text: `${label(id)}: timed out; this answer is incomplete.` });
  for (const entry of coverage.unavailable) states.push({ id: entry.id, kind: 'unavailable', text: `${label(entry.id)}: ${unavailableText(entry)}` });
  for (const id of coverage.refusedBySource) states.push({ id, kind: 'refusedBySource', text: `${label(id)}: refused by the source; this answer is incomplete.` });
  for (const id of coverage.refusedByPolicy) states.push({ id, kind: 'refusedByPolicy', text: `${label(id)}: refused by policy; this answer is incomplete.` });
  for (const entry of coverage.partialSources ?? []) {
    const detail = entry.deadlineFired === 'caller_deadline'
      ? `${entry.reasons.join(', ')}; caller budget reached`
      : entry.deadlineFired === 'source_deadline'
        ? `${entry.reasons.join(', ')}; source cold/internal budget reached`
        : entry.reasons.join(', ');
    states.push({ id: entry.id, kind: 'partial', text: `${label(entry.id)}: partial (${detail})` });
  }
  return states;
}

/** Source ids eligible for a bounded retry when incomplete (excludes rate-limited answers). */
export function retryableIncompleteSourceIds(coverage: KnowledgeCoverage): string[] {
  if (coverage.unavailable.some((entry) => entry.reason === 'rate-limited')) return [];
  return [...new Set([
    ...coverage.timedOut,
    ...coverage.unavailable.filter((entry) => entry.reason === 'transport').map((entry) => entry.id),
    ...(coverage.partialSources ?? [])
      .filter((entry) => entry.reasons.some((reason) => reason === 'deadline' || reason === 'store-unavailable'))
      .map((entry) => entry.id),
  ])];
}

/** Merge a scoped retry response into the current answer without discarding fast-source results. */
export function mergeScopedRetryAnswer(
  current: KnowledgeAnswer,
  retry: KnowledgeAnswer,
  retriedIds: readonly string[],
): KnowledgeAnswer {
  const scope = new Set(retriedIds);
  const keepNonRetried = (id: string) => !scope.has(id);
  const retryConsulted = new Set(retry.coverage.consulted);
  const nextConsulted = [
    ...current.coverage.consulted.filter(keepNonRetried),
    ...retry.coverage.consulted.filter((id) => scope.has(id)),
  ];
  const consultedSet = new Set(nextConsulted);
  const retryGroupsById = new Map(retry.groups.filter((g) => scope.has(g.sourceId)).map((g) => [g.sourceId, g]));
  const nextGroups: KnowledgeGroup[] = [];
  const placed = new Set<string>();
  for (const group of current.groups) {
    if (!scope.has(group.sourceId)) {
      nextGroups.push(group);
      continue;
    }
    if (!consultedSet.has(group.sourceId)) continue;
    const updated = retryGroupsById.get(group.sourceId);
    if (updated) {
      nextGroups.push(updated);
      placed.add(group.sourceId);
    }
  }
  for (const group of retry.groups) {
    if (scope.has(group.sourceId) && consultedSet.has(group.sourceId) && !placed.has(group.sourceId)) {
      nextGroups.push(group);
      placed.add(group.sourceId);
    }
  }
  const declaredBy = [...new Set([
    ...(current.coverage.archive?.declaredBy ?? []).filter((id) => keepNonRetried(id) && consultedSet.has(id)),
    ...(retry.coverage.archive?.declaredBy ?? []).filter((id) => scope.has(id) && consultedSet.has(id)),
  ])];
  const searchedCategories = [
    ...(current.coverage.searchedCategories ?? []).filter((entry) => keepNonRetried(entry.id) && consultedSet.has(entry.id)),
    ...(retry.coverage.searchedCategories ?? []).filter((entry) => scope.has(entry.id) && consultedSet.has(entry.id)),
  ];
  return {
    auditRef: retry.auditRef,
    groups: nextGroups,
    coverage: {
      consulted: nextConsulted,
      answered: [...current.coverage.answered.filter(keepNonRetried), ...retry.coverage.answered.filter((id) => scope.has(id))],
      timedOut: [...current.coverage.timedOut.filter(keepNonRetried), ...retry.coverage.timedOut.filter((id) => scope.has(id))],
      unavailable: [...current.coverage.unavailable.filter((e) => keepNonRetried(e.id)), ...retry.coverage.unavailable.filter((e) => scope.has(e.id))],
      refusedBySource: [...current.coverage.refusedBySource.filter(keepNonRetried), ...retry.coverage.refusedBySource.filter((id) => scope.has(id))],
      refusedByPolicy: [...current.coverage.refusedByPolicy.filter(keepNonRetried), ...retry.coverage.refusedByPolicy.filter((id) => scope.has(id))],
      skipped: [
        ...current.coverage.skipped.filter((e) => keepNonRetried(e.id) || retryConsulted.has(e.id)),
        ...retry.coverage.skipped.filter((e) => scope.has(e.id)),
      ],
      partialSources: [
        ...(current.coverage.partialSources ?? []).filter((e) => keepNonRetried(e.id)),
        ...(retry.coverage.partialSources ?? []).filter((e) => scope.has(e.id)),
      ],
      truncatedResults: [...current.coverage.truncatedResults.filter(keepNonRetried), ...retry.coverage.truncatedResults.filter((id) => scope.has(id))],
      invalidResults: [...current.coverage.invalidResults.filter(keepNonRetried), ...retry.coverage.invalidResults.filter((id) => scope.has(id))],
      ...(current.coverage.searchedCategories || retry.coverage.searchedCategories ? { searchedCategories } : {}),
      ...(current.coverage.archive ? { archive: { included: current.coverage.archive.included, declaredBy } } : {}),
    },
  };
}

export type AnswerOutcome = 'complete' | 'partial' | 'none-answered' | 'nothing-searched';

/** The verdict on an answer, from its coverage record alone. */
export function answerOutcome(coverage: KnowledgeCoverage): AnswerOutcome {
  if (coverage.consulted.length === 0) return 'nothing-searched';
  if (coverage.answered.length === 0) return 'none-answered';
  const degraded = coverage.answered.length < coverage.consulted.length
    || (coverage.partialSources?.length ?? 0) > 0
    || coverage.truncatedResults.length > 0
    || coverage.invalidResults.length > 0;
  return degraded ? 'partial' : 'complete';
}

export const OUTCOME_TEXT: Record<AnswerOutcome, string> = {
  complete: 'Complete: every source searched answered in full.',
  partial: 'Partial: some sources did not answer in full, so results may be missing.',
  'none-answered': 'No source answered. This is not the same as "nothing found".',
  'nothing-searched': 'No source was searched with this selection.',
};

/** What an empty result list means, honestly, for this coverage record. */
export function emptyAnswerText(coverage: KnowledgeCoverage): string {
  const outcome = answerOutcome(coverage);
  if (outcome === 'complete') return 'No matching results in the sources you can read.';
  if (outcome === 'nothing-searched') return 'No results: no source was searched. Widen the selection and search again.';
  if (outcome === 'none-answered') return 'No results, because no source answered. Try again later.';
  return 'No results so far, but this answer is incomplete: some sources did not answer in full.';
}

/**
 * HOW A KNOWLEDGE REQUEST FAILED, mapped ONCE for the reader and the console.
 *
 * Every code below is one the core answers on the three knowledge routes:
 *  - the get executor's refusal tokens. A v2 answer carries them as `code`,
 *    with the two ACCESS tokens (`not_authorized`, `source_refused`)
 *    collapsed to `refused`; a v1 answer, or a handle that never unsealed,
 *    carries the token as `refused` alone;
 *  - the search route's caller-input codes (a query, kinds, sources, limit or
 *    timeout out of bounds, a selector the contract refuses, a selection too
 *    broad), which name the caller's own input and so are shown as the core
 *    words them;
 *  - the codes the middleware in front of every route answers with: the scope
 *    ceiling (`FORBIDDEN`), a credential pinned to another transport, a
 *    concealed surface (`RESOURCE_NOT_FOUND`), the rate limit and the two
 *    fail-closed services of the session and delegation checks.
 *
 * ACCESS refusals keep the core's concealment: ONE sentence that names no
 * cause, because the core gives the same answer for "no access", "no such
 * item" and a source that refused. Every other code is NOT an access
 * statement and is never shown as one: a source that is unavailable for now,
 * a source answer the core could not read, a link that is no longer valid,
 * content that changed between windows. A code this table does not know is a
 * generic failure with Retry, never the access sentence.
 */
export type KnowledgeFailureKind =
  | 'access' | 'unavailable' | 'invalidAnswer' | 'staleLink' | 'changed' | 'request' | 'failed';

/** Where the failure is shown: the reader (one item) or the search console. */
export type KnowledgeSurface = 'read' | 'search';

export interface KnowledgeFailure {
  kind: KnowledgeFailureKind;
  text: string;
  /** Whether asking again unchanged can succeed. */
  retry: boolean;
  auditRef?: string;
}

const ACCESS_CODES: ReadonlySet<string> = new Set([
  'refused', 'not_authorized', 'source_refused', 'FORBIDDEN', 'TRANSPORT_MISMATCH', 'RESOURCE_NOT_FOUND',
]);
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'source_unavailable', 'source_timed_out', 'transport',
  'RATE_LIMITED', 'SESSION_AUTH_UNAVAILABLE', 'DELEGATION_EVALUATOR_FAILED', 'AUTHORIZATION_UNAVAILABLE',
]);
const INVALID_ANSWER_CODES: ReadonlySet<string> = new Set(['source_protocol_error', 'source_response_invalid']);
const STALE_LINK_CODES: ReadonlySet<string> = new Set([
  'handle_malformed', 'handle_tampered', 'handle_key_retired', 'handle_key_unknown', 'handle_version_unsupported',
  'invalid_continuation', 'continuation_without_content_hash', 'invalid_cursor',
]);
const REQUEST_CODES: ReadonlySet<string> = new Set([
  'KNOWLEDGE_QUERY_INVALID', 'KNOWLEDGE_KINDS_INVALID', 'KNOWLEDGE_SOURCES_INVALID', 'KNOWLEDGE_LIMIT_INVALID',
  'KNOWLEDGE_TIMEOUT_INVALID', 'INVALID_SELECTOR', 'SOURCE_SELECTION_TOO_BROAD',
  // Slice N1: the core's page cap for one walk; asking again with the same cursor cannot succeed.
  'cursor_limit',
]);

const ACCESS_TEXT: Record<KnowledgeSurface, string> = {
  read: 'This item cannot be opened for you. It may have changed or moved, or your access may have changed: the core checks your access again on every read.',
  search: 'Knowledge search is not available to you. Your access may have changed: the core checks your access again on every request.',
};
const SERVICE_UNAVAILABLE_TEXT = 'The knowledge service is unavailable right now. Try again.';
const UNAVAILABLE_TEXT: Record<KnowledgeSurface, string> = {
  read: 'The source is unavailable right now. Try again.',
  search: SERVICE_UNAVAILABLE_TEXT,
};
const INVALID_ANSWER_TEXT = 'The source answered with something that could not be read.';
const STALE_LINK_TEXT = 'This link to the item is no longer valid. Search again.';
const CHANGED_TEXT = 'This item changed since its first window was read. Open it again from the results.';
const FAILED_TEXT = 'Something went wrong and nothing was shown. Try again.';
/**
 * Knowledge views design v5 §2.2 and v6 item b: a vault source serves backlinks
 * and neighbourhoods only once its link index carries the update they need.
 */
export const LINK_INDEX_PENDING_TEXT = 'Available after the link index update.';

/**
 * The audit reference of a refusal, in either form the core mints: `ka_` and
 * 32 hex digits (a search's ledger row) or a UUID (a v2 read's receipt).
 * Anything else is not a reference and is not shown.
 */
const AUDIT_REF_PATTERN = /^(?:ka_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export function auditRefOf(body: unknown): string | undefined {
  const value = body && typeof body === 'object' ? (body as { auditRef?: unknown }).auditRef : undefined;
  return typeof value === 'string' && AUDIT_REF_PATTERN.test(value) ? value : undefined;
}

/** The core's own words for a caller-input refusal, which name only that input. */
function requestText(body: Record<string, unknown>): string {
  if (typeof body.message === 'string' && body.message) return body.message;
  if (typeof body.error === 'string' && body.error) return body.error;
  return 'The knowledge request was not accepted.';
}

/** A request that got no readable answer at all: a dropped connection, a proxy page. */
export function unreachableFailure(): KnowledgeFailure {
  return { kind: 'unavailable', text: SERVICE_UNAVAILABLE_TEXT, retry: true };
}

/** One answer that is not a success, as the reader or the console shows it. */
export function classifyKnowledgeFailure(status: number, body: unknown, surface: KnowledgeSurface): KnowledgeFailure {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const code = typeof record.code === 'string' ? record.code : typeof record.refused === 'string' ? record.refused : undefined;
  const auditRef = auditRefOf(record);
  const make = (kind: KnowledgeFailureKind, text: string, retry: boolean): KnowledgeFailure =>
    ({ kind, text, retry, ...(auditRef ? { auditRef } : {}) });
  if (code !== undefined) {
    if (ACCESS_CODES.has(code)) return make('access', ACCESS_TEXT[surface], false);
    if (TRANSIENT_CODES.has(code)) return make('unavailable', UNAVAILABLE_TEXT[surface], true);
    if (INVALID_ANSWER_CODES.has(code)) return make('invalidAnswer', INVALID_ANSWER_TEXT, true);
    if (STALE_LINK_CODES.has(code)) return make('staleLink', STALE_LINK_TEXT, false);
    if (code === 'content_changed') return make('changed', CHANGED_TEXT, false);
    if (code === 'SOURCE_CATEGORY_NOT_DECLARED') {
      const detail = typeof record.message === 'string' && record.message
        ? record.message
        : typeof record.error === 'string' && record.error
          ? record.error
          : 'The source answered with a category that is not declared by the link\'s pinned descriptor version.';
      return make('request', detail.includes(code) ? detail : `${detail} (${code})`, false);
    }
    if (code === 'not_supported') return make('request', 'This source does not support note link navigation.', false);
    if (code === 'not_available_yet') return make('request', LINK_INDEX_PENDING_TEXT, false);
    if (code === 'invalid_depth') return make('request', 'Neighbourhood depth must be 1 or 2.', false);
    if (REQUEST_CODES.has(code)) return make('request', requestText(record), false);
  }
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return make('unavailable', UNAVAILABLE_TEXT[surface], true);
  }
  if (status === 400 || status === 422) {
    return make('request', requestText(record), false);
  }
  return make('failed', FAILED_TEXT, true);
}

/** A failure as one line of text, with its audit reference when it has one. */
export function failureMessage(failure: KnowledgeFailure): string {
  return failure.auditRef ? `${failure.text} Audit reference: ${failure.auditRef}` : failure.text;
}

/** Decode a base64 byte window as UTF-8 text, or say it is binary. */
export function decodeWindow(content: KnowledgeContent): { text: string; binary: boolean } {
  if (content.content !== undefined) return { text: content.content, binary: false };
  if (content.content_base64 === undefined) return { text: '', binary: false };
  try {
    const bytes = Uint8Array.from(atob(content.content_base64), (c) => c.charCodeAt(0));
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), binary: false };
  } catch {
    return { text: 'Binary byte window. Use the API or the CLI for byte-exact retrieval.', binary: true };
  }
}
