/**
 * The one request the Visual Builder sends to save a draft version.
 *
 * `PATCH /blueprints/:id/versions/:n` takes the bare Blueprint document as its
 * body, exactly as MCP `relayhall_blueprint_draft_edit`, the CLI and REST
 * callers send it. The document contract is strict, so a wrapper such as
 * `{ document }` is refused as an unknown field (S-BP-SAVE). Only
 * `POST /blueprints/validate` and `POST /blueprints/import` take a wrapper.
 *
 * This module has no imports on purpose: the backend live contract
 * (`blueprintLiveContract.test.ts`) imports it and sends its output to the real
 * route, so the shape the dashboard sends is measured against the route that
 * receives it.
 */
export interface BlueprintDraftSaveRequest {
  path: string;
  method: 'PATCH';
  headers: { 'Content-Type': 'application/json' };
  body: string;
}

export function blueprintDraftSaveRequest(
  blueprintId: string,
  version: string | number,
  document: unknown,
): BlueprintDraftSaveRequest {
  return {
    path: `/blueprints/${encodeURIComponent(blueprintId)}/versions/${encodeURIComponent(String(version))}`,
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(document),
  };
}
