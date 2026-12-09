# Connector Descriptor Convention and Execution Block

Every Connector registered in RelayHall owns its own **Execution block**
declared in its capability descriptor ([services.md](services.md)): its
Connector-level `options` (with optional one-level `parameters`) and its
`units` (each with its own flat typed `inputs`). The board validates declared
shapes and renders pickers; it does not fix in advance which settings a
Connector may offer.

## Published convention names

The board publishes the following optional convention setting keys:

| Key | Level | Required shape | Rules that attach when declared |
|---|---|---|---|
| `model` | Connector `options` or `unit.inputs` | `type: "enum"` with values matching `^[A-Za-z0-9._:+\-/]{1,80}$` | Usage is counted by model; runs read the chosen model from one place; a Shepherd's Agent may switch only among the offered `model` choices |
| `effort` | Connector `options` or `unit.inputs` | `type: "enum"` whose values are a subset of the 7 board levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) | Runs read the chosen effort from one place; the board's own estimate picks only among offered `effort` levels; a Shepherd's Agent may raise effort only |

- Following the convention is **optional**. A Connector that does not declare
  `model` or `effort` is not refused, and none of the convention rules attach
  to it.
- Custom effort names (such as `reasoningEffort` or custom levels) must use a
  setting key other than `effort` so the board does not confuse them with the
  ordered seven-level scale.
- When both a Connector's `options` and a chosen unit's `inputs` declare
  `model` or `effort`, the unit's list takes precedence for that role.
- Adding a new key to this convention table requires an explicit design change
  ratified by the board owner.

## Optional `personality` hint

Personalities are board-supplied context available on every Connector and are
never refused. A descriptor may optionally declare top-level
`personality: "ignored"` as a display hint so role editors can inform callers
that the Connector does not consume a personality.

## Conditional settings (`availableWhen`)

Any setting (`options[]`, `options[].parameters[]`, `units[].inputs[]`) or
individual choice in an `enum` setting's `values[]` may carry `availableWhen`:

```json
{
  "key": "effort",
  "type": "enum",
  "availableWhen": [{ "setting": "model", "in": ["claude-opus-4-5"] }],
  "values": [
    { "value": "medium" },
    { "value": "high", "availableWhen": [{ "setting": "deepMode", "in": [true] }] }
  ]
}
```

Rules for `availableWhen`:
- Each condition is `{ "setting": "<key>", "in": [<values>] }` and **all**
  conditions in `availableWhen` must hold (logical AND).
- Target settings must be `enum` or `boolean` settings within the same block
  (Connector `options` may depend on Connector `options`; a unit's `inputs`
  may depend on that unit's `inputs` or on Connector `options`).
- Dependencies must form a directed acyclic graph (no self-references or
  cycles).
- On a write, conditions are evaluated against post-write values; setting an
  unavailable setting or choice is refused (`422 SETTING_NOT_AVAILABLE`), and
  changing a controlling setting cascade-clears stored dependants in
  dependency order.

## Unit roles

Each entry in `units[]` declares which Task roles may select it via `roles`
(subset of `implementer`, `shepherd`, `verifier`). When `roles` is omitted, a
unit defaults to `["implementer"]` (the worker role only).

## Publish shape checks

At descriptor publish (`PUT /api/services/{id}/descriptor` or `POST /api/services`):
- `model` and `effort` (where declared in `options` or `unit.inputs`) must be
  `enum` lists obeying the model character set and seven-level effort rules.
- Every `availableWhen` reference must name an existing `enum` or `boolean`
  setting in scope, list only declared values, and form no cycle.
- A bounded walk in dependency order verifies that at least one valid
  combination exists where every available required setting has an available
  value (`422 DESCRIPTOR_NO_VALID_COMBINATION` if none exists).
- If the combinatorial space exceeds the walk bound (`4096` steps), the
  descriptor still publishes with a `DESCRIPTOR_COMBINATION_WALK_BOUNDED`
  warning (`"not checked for a valid combination: too many"`). Any setting or
  choice that can never become available emits a
  `DESCRIPTOR_SETTING_NEVER_AVAILABLE` or `DESCRIPTOR_CHOICE_NEVER_AVAILABLE`
  warning.

## Reading descriptors

- **REST:** `GET /api/services/{id}/descriptor` and `GET /api/services/{id}/descriptor/versions/{version}`
- **CLI:** `relayhall service descriptor <service>`
- **MCP:** `relayhall_service_descriptor_get` (read-only; returns descriptors
  only for Connectors the caller may read, concealing unreadable Services and
  non-Connectors as not found; see [mcp.md](mcp.md))
