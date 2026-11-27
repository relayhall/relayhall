export const accessMapPaths: Record<string, any> = {
  '/access-map/neighbours': {
    get: {
      summary: 'Permission Map v1.4 (E1084): bounded 1-hop active-only relationship and authority expansion (principals:read). Every object endpoint requires its own page read scope (OBJECT_PAGE_READ_SCOPE) plus authorizePoint. Zero verdict() calls; board-wide class:authenticated uses batched read-only SQL.',
      parameters: [
        { name: 'node', in: 'query', required: true, schema: { type: 'string' }, description: 'Typed seed <kind>:<id>' },
        { name: 'edges', in: 'query', schema: { type: 'string' }, description: 'Optional CSV of edge kinds' },
        { name: 'cursor', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 24, default: 24 } },
        { name: 'activeOnly', in: 'query', schema: { type: 'boolean', enum: [true], default: true } },
      ],
      responses: {
        '200': { description: 'OK - { success, node, nodes, edges, nextCursor, projection, evaluatedAt, semantics }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - fails closed' },
      },
    },
  },
  '/access-map/why': {
    get: {
      summary: 'Permission Map v1.4 (E1084): live evaluator explanation for (principal, object, action?), clipped strictly via visibleNominatingEdges so why <= map for the same viewer.',
      parameters: [
        { name: 'principal', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
        { name: 'object', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'action', in: 'query', schema: { type: 'string' } },
      ],
      responses: {
        '200': { description: 'OK - { success, principal, object, verdicts, boardWide, semantics, evaluatedAt }' },
        '400': { description: 'INVALID_ACCESS_MAP_QUERY' },
        '404': { description: 'ACCESS_MAP_NODE_NOT_FOUND - absent or concealed' },
        '503': { description: 'ACCESS_MAP_FAILED - fails closed' },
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
        '503': { description: 'ACCESS_MAP_FAILED - fails closed' },
      },
    },
  },
};
