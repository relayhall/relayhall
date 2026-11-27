# Category selectors and dynamic Compartments amendment v1.7: the CodeMap opt-in (`sources: ["codemap"]`)

Amendment v1.6 added governed original attachments. CodeMap design v2 (owner
ruling E961(b), CQ4 and Q3 option A; slices CM-2a on the source and RM-1b in
the core) keeps code symbols OUT of unified search unless the caller opts in:
the core's `sources[]` admits the token `"codemap"` beside Service ids, strips
it before narrowing by Service id, and tells each source what was asked with
two optional request flags.

## 1. What changed in the schema

`selector-v2.schema.json` after this amendment: schema sha256 `ce96989a324cbd5f2fd89ede55191a89d0f586cb9e13c54bfcf7f69984b27ecd`
(20,998 bytes). The v1.6 file was `0b2aff22c784bdc8e35c9c0fc8a33fc933106dfe4063b2093649a3b39ea2d704`.

The core's copy and the source's copy are byte-identical (the source's copy
moved first, in slice CM-2a), and each copy's own pin test holds the value
above.

- `$defs.query.properties.sources.items` admits a Service id OR the constant
  `"codemap"`.
- `$defs.sourceSearchRequest` gains two optional booleans: `include_codemap`
  (also search the CodeMap of the repositories the caller may read) and
  `codemap_only` (search the CodeMap only, skipping every prose store), with
  `codemap_only: true` requiring `include_codemap: true`.

## 2. Rules

- `sources` omitted, or naming Service ids only: prose only. The core sends
  neither flag, so the request is byte-identical to a v1.6 request.
- `sources: ["codemap"]`: every readable Service that declares the category
  `relaybrain:codemap`, with `include_codemap: true, codemap_only: true`; the
  core asks such a source for that category only.
- `sources: ["codemap", <Service id>, ...]`: those Services, with
  `include_codemap: true, codemap_only: false`.
- The token is a v2 selector field: a v1 request naming it is refused
  `INVALID_SELECTOR`.
- Build note R2-N1: without the opt-in the core removes `relaybrain:codemap`
  from the categories it asks every source to search, so the sealed-handle
  category check and the source's own `include_codemap` gate agree.
- A source without the CodeMap extension answers the CodeMap part with
  `retrieval: partial` / `store-unavailable`; prose search is unchanged.
