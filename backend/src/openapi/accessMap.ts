export const accessMapPaths: Record<string, any> = {
  '/access-map/categories': {
    get: {
      summary: 'Access map v2 (E1325, Part I §4.1): SQL-admitted per-category counts and directional branch metadata (`branches[]`, distinguishing `access` vs `context` links) for one seed node (principals:read), omitting categories/branches whose object page read scope the viewer lacks (R2). Uniform 504 ACCESS_MAP_TIMEOUT on timeout or parity fault (R4).',
      parameters: [
        { name: 'node', in: 'query', required: true, schema: { type: 'string' }, description: 'Typed seed <kind>:<id>' },
      ],
      responses: {
        '200': { description: 'OK - { success, node, categories, branches, projection, evaluatedAt, semantics }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - timeout or parity fault (uniform failure, zero counts)' },
      },
    },
  },
  '/access-map/neighbours': {
    get: {
      summary: 'Permission Map v1.4 (E1084): bounded 1-hop active-only relationship and authority expansion (principals:read). Supports optional `direction` and `targetKind` branch filtering before cursor/limit paging. Every object endpoint requires its own page read scope (OBJECT_PAGE_READ_SCOPE) plus authorizePoint. Zero verdict() calls; board-wide class:authenticated uses batched read-only SQL.',
      parameters: [
        { name: 'node', in: 'query', required: true, schema: { type: 'string' }, description: 'Typed seed <kind>:<id>' },
        { name: 'edges', in: 'query', schema: { type: 'string' }, description: 'Optional CSV of edge kinds' },
        { name: 'direction', in: 'query', schema: { type: 'string', enum: ['in', 'out'] }, description: 'Optional edge direction relative to seed node (`in` when edge.to === node, `out` when edge.from === node), applied before paging' },
        { name: 'targetKind', in: 'query', schema: { type: 'string' }, description: 'Optional peer node kind filter (`MapNodeKind`), applied before paging' },
        { name: 'cursor', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 }, description: 'Max 24 across mixed edge kinds, up to 100 when edges names one category edge kind' },
        { name: 'activeOnly', in: 'query', schema: { type: 'boolean', enum: [true], default: true } },
      ],
      responses: {
        '200': { description: 'OK - { success, node, nodes, edges, nextCursor, projection, evaluatedAt, semantics }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - the read ran out of time (time budget or statement timeout); a timeout, not a refusal' },
      },
    },
  },
  '/access-map/search': {
    get: {
      summary: 'Access map seed search (E1233): find a node by friendly name across groups, projects, phases, tasks, reports, skills, blueprints, personalities, services, tools, tool areas, access profiles, knowledge sources, identity providers and classes (principals:read). Accounts, Connectors and Agents are picked from GET /principals. Every result passes the same admission as /access-map/neighbours, so nothing the caller cannot read is named.',
      parameters: [
        { name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 2, maxLength: 100 }, description: 'Case-insensitive substring of the name' },
        { name: 'kinds', in: 'query', schema: { type: 'string' }, description: 'Optional CSV of node kinds to search' },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 24, default: 20 } },
      ],
      responses: {
        '200': { description: 'OK - { success, nodes, truncated, semantics }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - the read ran out of time (time budget or statement timeout); a timeout, not a refusal' },
      },
    },
  },
  '/access-map/why': {
    get: {
      summary: 'Permission Map v1.4 (E1084): live evaluator explanation for (principal, object, action?), clipped strictly via visibleNominatingEdges so why <= map for the same viewer. For a non-root viewer, a Grant, object role, Profile, Group-owned Project, bound Task, role-grant, project-report-read or task-evidence-reader basis is listed for an action only beside a visible row backing that basis for that action (role-grant: the role-linked Grant beside a role Task the viewer may read; project-report-read: the Project of the Report admitted to the viewer, with the read of that Project by the principal, decided as the evaluator decides this basis and without the Project visibility label, surviving the same rule; task-evidence-reader: a linked Task the viewer may read, never named), and an action left with no basis is omitted, so adding such a row hidden from the viewer does not change the answer, except: on a private object a hidden-only route can turn 404 into 200 with empty verdicts; Account-side bases of a Connector or Agent are not shown to non-root viewers.',
      parameters: [
        { name: 'principal', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
        { name: 'object', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'action', in: 'query', schema: { type: 'string' } },
      ],
      responses: {
        '200': { description: 'OK - { success, principal, object, verdicts, boardWide, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - the read ran out of time (time budget or statement timeout); a timeout, not a refusal' },
      },
    },
  },
  '/access-map/path': {
    get: {
      summary: 'Access map v2 (E1325, Part II §A.2): complete-or-nothing bounded shortest paths between two admitted nodes (`mode=access|relation`, depth <= 6, <= 500 admitted neighbours per node, <= 500 admitted expansions), with additive per-hop `hops[]` metadata distinguishing `access` vs `context` steps. Returns `{ paths: [], message: "No connection you can see" }` when no complete admitted path exists (P1); conceals non-disclosable principal endpoints in `access` mode with 404 ACCESS_MAP_NODE_NOT_FOUND (P3).',
      parameters: [
        { name: 'from', in: 'query', required: true, schema: { type: 'string' }, description: 'Typed start node <kind>:<id>' },
        { name: 'to', in: 'query', required: true, schema: { type: 'string' }, description: 'Typed end node <kind>:<id>' },
        { name: 'mode', in: 'query', schema: { type: 'string', enum: ['access', 'relation'], default: 'relation' } },
        { name: 'action', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 5, default: 3 } },
      ],
      responses: {
        '200': { description: 'OK - { success, from, to, mode, action, paths (with additive hops[]), message, bounds, projection, evaluatedAt, semantics }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - uniform failure on timeout' },
      },
    },
  },
  '/access-map/simulate': {
    get: {
      summary: 'Permission Map v1.4 (E1084): root-login-session-only read-only simulation of joining a Group (assumeMembership across all 4 Group SQL seams), capped at 24 objects/page and 1 concurrent run/caller via pg_try_advisory_xact_lock.',
      parameters: [
        { name: 'groupId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
        { name: 'tier', in: 'query', schema: { type: 'string', enum: ['use', 'edit'], default: 'use' } },
        { name: 'candidateId', in: 'query', schema: { type: 'string', format: 'uuid' } },
        { name: 'object', in: 'query', schema: { type: 'string' } },
        { name: 'cursor', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 24, default: 24 } },
      ],
      responses: {
        '200': { description: 'OK - { success, group, tier, candidate, deltas, nextCursor, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '403': { description: 'LOGIN_SESSION_REQUIRED / ROOT_SESSION_REQUIRED' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND' },
        '429': { description: 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - the read ran out of time (time budget or statement timeout); a timeout, not a refusal' },
      },
    },
  },
  '/access-map/simulate/summary': {
    get: {
      summary: 'Access map v2 simulation summary (AM2-7): order-enforced, decider-checked read-only summary across membership, objectRole, grant, toolAudience, and phaseRole changes; bearers receive per-type counts clipped to their own visibility and never Apply (E1270, E1299, E1300).',
      parameters: [
        { name: 'changeKind', in: 'query', schema: { type: 'string', enum: ['membership', 'objectRole', 'grant', 'toolAudience', 'phaseRole'] } },
        { name: 'groupId', in: 'query', schema: { type: 'string', format: 'uuid' } },
        { name: 'tier', in: 'query', schema: { type: 'string', enum: ['use', 'edit'] } },
        { name: 'object', in: 'query', schema: { type: 'string' } },
        { name: 'phaseId', in: 'query', schema: { type: 'string', format: 'uuid' } },
        { name: 'role', in: 'query', schema: { type: 'string', enum: ['user', 'manager', 'admin'] } },
        { name: 'resourceType', in: 'query', schema: { type: 'string' } },
        { name: 'resourceId', in: 'query', schema: { type: 'string', format: 'uuid' } },
        { name: 'verb', in: 'query', schema: { type: 'string', enum: ['read', 'write', 'use', 'invoke', 'admin'] } },
        { name: 'area', in: 'query', schema: { type: 'string' } },
        { name: 'candidateId', in: 'query', schema: { type: 'string', format: 'uuid' } },
      ],
      responses: {
        '200': { description: 'OK - { success, change, mode, canApply, numbersOnly, perType, actions, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '403': { description: 'Write decider refusal code (e.g. ROOT_SESSION_REQUIRED / OBJECT_SHARE_FORBIDDEN / STEWARD_GRANT_REQUIRES_STEWARD / ADMINISTRATOR_REQUIRED)' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - named seed absent or concealed' },
        '429': { description: 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT' },
        '503': { description: 'ACCESS_MAP_FAILED' },
        '504': { description: 'ACCESS_MAP_TIMEOUT' },
      },
    },
  },
  '/access-map/simulate/items': {
    get: {
      summary: 'Access map v2 simulation item page (AM2-7, E1300): login-session-only keyset-paged gained/reachable objects strictly after hiding (limit 1..100). Bearers always receive 403 LOGIN_SESSION_REQUIRED.',
      parameters: [
        { name: 'changeKind', in: 'query', schema: { type: 'string', enum: ['membership', 'objectRole', 'grant', 'toolAudience', 'phaseRole'] } },
        { name: 'type', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'cursor', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 } },
      ],
      responses: {
        '200': { description: 'OK - { success, change, mode, canApply, type, items, nextCursor, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '403': { description: 'LOGIN_SESSION_REQUIRED or write decider refusal code' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND' },
        '429': { description: 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT' },
        '503': { description: 'ACCESS_MAP_FAILED' },
        '504': { description: 'ACCESS_MAP_TIMEOUT' },
      },
    },
  },
  '/access-map/requirements': {
    get: {
      summary: 'AM2-9 What would it take for principal P to perform action on object X',
      tags: ['AccessMap'],
      parameters: [
        { name: 'principal', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'object', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'action', in: 'query', schema: { type: 'string' } },
      ],
      responses: {
        '200': { description: 'OK - { success, principal, object, action, disclosed, alreadyHolds, principalRole, options, summary, projection, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - caller-admitted object missing/concealed, or principal not in caller directory' },
        '503': { description: 'ACCESS_MAP_FAILED - evaluation failed; fails closed' },
        '504': { description: 'ACCESS_MAP_TIMEOUT - the read ran out of time (time budget or statement timeout); a timeout, not a refusal' },
      },
    },
  },
};
