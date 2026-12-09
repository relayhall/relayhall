# Category selectors and dynamic Compartments amendment v1.8: Compartment placement (`kind`, `project`)

Amendment v1.7 added the CodeMap opt-in. RelayBrain slice S0b (card 029705b4) lets a source say where a
Compartment sits, so the core's Project coverage allow-list (slice S0a) can admit a Project-only caller to
exactly the Compartments placed in its Project. Both fields are optional: a source that sends neither is
answered as before, and a Project-only caller then reaches none of its relayed results.

## 1. What changed in the schema

`selector-v2.schema.json` after this amendment: schema sha256 `6fc2835f4e96ff8832cb59c40dd1546a43e78cadf2a6aa9a6266d4c76e22b563`
(21,770 bytes). The v1.7 file was `ce96989a324cbd5f2fd89ede55191a89d0f586cb9e13c54bfcf7f69984b27ecd`.

The core's copy and the source's copy are byte-identical (the source's copy moved first, in slice S0b), and
each copy's own pin test holds the value above.

- `$defs.compartment.properties` gains `kind` (enum `personal`, `project`, `group`, `base`) and `project`
  (a lower-case UUID string).
- `$defs.compartment.dependentSchemas`: `project` requires `kind: "project"`.
- `$defs.compartment` `if`/`then`: `kind: "project"` requires `project`.

## 2. Rules

- No placement (neither key): today's wire; valid.
- `kind` in `personal`, `group` or `base`, without `project`: valid.
- `kind: "project"` with a lower-case UUID `project`: valid; the only placement that admits a Project-only caller.
- Refused by the schema: `kind: "project"` without `project`; `project` without `kind`, or with any other `kind`;
  a `kind` outside the enum; an upper-case or non-UUID `project`.
- A source that cannot name a canonical Project id sends no placement at all (never `kind: "project"` alone);
  the core reads such a Compartment as unplaced (`readCompartmentPlacement` returns null).
- Deploy order: the core with S0a live and read back first, then the source with S0b; rollback the other way.
