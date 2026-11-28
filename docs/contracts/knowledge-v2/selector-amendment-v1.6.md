# Category selectors and dynamic Compartments amendment v1.6: governed original attachments (`kf:attachment`)

Amendment v1.5 added per-hit `match` numbers and query `reading`. Under MM-8,
Knowledge Fabric attachments (`kf:attachment`) surface alongside `relaybrain:document-text`
with `contentKind: "docs"` and expose their governed original attachment via the
result's `original` ref (`kf:attachment/(att|drv)_<26 base32>`), without exposing
any chunk addresses on the wire.

## 1. What changed in the schema

`selector-v2.schema.json` after this amendment: schema sha256 `0b2aff22c784bdc8e35c9c0fc8a33fc933106dfe4063b2093649a3b39ea2d704`
(19,561 bytes). The v1.5 file was `257f2f101c01f9a2a1a03360e28c2634d12d5058665e853201bb827e7b6921a2`.

The core's copy and the source's copy remain byte-identical, and each copy's
own pin test holds the value above.

- `$defs.result.properties.original.pattern` extends from `^doc/[0-9a-f]{32}$`
  to `^(?:doc/[0-9a-f]{32}|kf:attachment/(?:att|drv)_[a-z2-7]{26})$`.

## 2. Rules

- Sources revalidate compartment access, review-pause state (`E4`), quarantine,
  and tombstones on the original before releasing every search hit and every get window.
- Core accepts and seals `original` only on `relaybrain:document-text` (when the
  source declares `relaybrain:document`) and on `kf:attachment` (when the source
  declares `kf:attachment`).
- SHA-256 digests remain verification metadata only, never addresses, and no chunk
  addressing crosses the wire.
