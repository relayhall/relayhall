# Category selectors and dynamic Compartments amendment v1.4: search ratings

A search hit showed one number, the source's fused score, about 0.02 on every
hit: a source with one ranking fuses that ranking alone, so the number says
only where the hit stands. The source's store already knows more: which
retrievers matched, its own score and whether a newer version exists. This
amendment carries that, additively. It does not represent deployment or human
TST acceptance.

## 1. What changed in the schema

`selector-v2.schema.json` after this amendment: schema sha256 `fbde2a3f35f5dd7f68efc28b543991b287cd5342d8fe82c561de6e2fbfe025cc`
(17,678 bytes). The v1.3 file was `53d03a7fadf3a2bb7992a3f633881bac93dc40f5c7409349731805d342fe8f43`.

The core's copy and the source's copy are byte-identical again: the source's
`$defs.result.properties.original` (the document a derived text belongs to) is
folded into the core's copy, and the source's copy gains `includeArchive` and
`archiveCategories` from amendment v1.2. Neither reader's behaviour changes for
those three; each copy's own pin test holds the value above.

Additive, optional properties:

- `$defs.result.properties.explain`: `{retrievers, legs?, sourceScore?,
  sourceScoreMax?, scoreKind?}`, closed. `retrievers` is a set of `lexical`
  and `semantic`; `legs` is the hit's rank (1..1000) in each leg the source
  fused; `sourceScore` (at least 0), `sourceScoreMax` (above 0, at most 1000)
  and `scoreKind` (`kf-weighted-rrf` or `rank-agreement`) come together or not
  at all.
- `$defs.result.properties.authorityClass`: `canonical`, `wrap-up`,
  `human-authored` or `agent-derived`.
- `$defs.result.properties.superseded`: `{by?: {ref, compartment}}`, closed. The
  object says a newer version exists; `by` names it, and a source sends `by`
  only when the caller may read that version.
- `$defs.sourceSearchRequest.properties.include_superseded`: boolean, sent by
  the core only when the caller asked for older versions.
- `$defs.query.properties.includeSuperseded`: boolean, the caller's opt-in.

Unchanged: `score` (its type, its meaning and the required set), `filter`,
`retrieval`, `compartment`, the descriptor and every get shape. A source that
sends none of the new fields stays conformant, and a core before this amendment
ignores them.

## 2. The rules

- **`score` keeps its meaning.** It is the source's ranking score as before
  (RelayBrain: its own reciprocal-rank fusion). The store's own score travels
  only in `explain.sourceScore`.
- **The bar.** A plane draws `sourceScore / sourceScoreMax`, clamped to 0..1.
  `kf-weighted-rrf` is the Knowledge Fabric broker's score (RRF k=60 times its
  authority weight: 1.2 canonical, 0.85 wrap-up) against the best possible in
  the mode that ran, `retrievers run × 1.2 / 61`: a canonical hit found first by
  both retrievers fills it, and one found first by one of two retrievers fills
  half. A lexical scan carries no such score, so its hits are "not scored".
  `rank-agreement` is a source's own fusion against first-in-every-leg; it
  measures agreement between rankings, not quality. A source with one ranking
  sends no score triple: rank only.
- **Superseded.** The core seals `by` into a handle in that version's
  Compartment under the same filter, so opening it re-applies every arm. The
  source decides readability under the caller's current authority, exactly as
  for a hit, and an unreadable, absent or out-of-budget newer version is the
  same empty object.
- **Validation.** The core keeps known keys only. A malformed `explain` or
  `authorityClass` is dropped, the score triple drops as a unit, a malformed
  `by` leaves the empty object, and none of it drops the result or marks
  `invalidResults`.
- **Older versions.** A source that has them hides them by default;
  `includeSuperseded: true` asks for them. It narrows nothing and grants
  nothing.

## 3. Pins

`backend/src/__tests__/knowledgeSelectorSchemaPin.test.ts` pins the sha256
above and reads it back from this file; the source keeps the same value in its
own test. `fixtures-ratings-v1.4.json` is one fixture every plane (REST, MCP,
CLI, dashboard) renders, so the four agree on the bar, the chips and the link.
