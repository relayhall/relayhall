/**
 * THE ONE IDENTITY TREE (card c081e504, ruling E1184). Every surface that
 * picks an Account, Connector or Agent groups the principals it may offer the
 * same way: a Person (or a parentless service Account) at the top, that
 * Account's Connectors under it, and each Connector's Agents under that.
 *
 * Pure and derived only from fields `GET /principals` already returns
 * (`kind`, `status`, `parentPrincipalId`, `handle`) — no extra read. Spawned
 * per-task Agents (handle `agent:<harness>:<task>`) and disabled identities
 * are hidden by default so hundreds of them never flood a picker; the
 * picker's toggle brings them back, and the currently selected identity is
 * always kept visible.
 */

export interface IdentityTreePrincipal {
  id: string;
  kind: string;
  handle: string;
  displayName?: string | null;
  /** Absent means active (some candidate lists carry no status). */
  status?: string | null;
  parentPrincipalId?: string | null;
}

export interface IdentityTreeNode<P extends IdentityTreePrincipal = IdentityTreePrincipal> {
  principal: P;
  /** True when this principal is one of the picker's candidates. A
   *  non-candidate appears only as the Account or Connector a candidate sits
   *  under, and cannot be chosen. */
  selectable: boolean;
  /** True when the default view would have hidden it (disabled or spawned). */
  hiddenByDefault: boolean;
  depth: number;
  children: IdentityTreeNode<P>[];
}

export interface IdentityTreeResult<P extends IdentityTreePrincipal = IdentityTreePrincipal> {
  roots: IdentityTreeNode<P>[];
  /** Candidates left out only because they are disabled or spawned. */
  hiddenCount: number;
  /** Candidates shown (selectable rows). */
  shownCount: number;
}

export interface BuildIdentityTreeOptions<P extends IdentityTreePrincipal> {
  /** The principals the picker may submit. */
  candidates: readonly P[];
  /** Extra principals used only to place candidates under their Account and
   *  Connector (usually the whole directory the surface already read). */
  context?: readonly IdentityTreePrincipal[];
  showHidden?: boolean;
  /** Keep active Agent principals (including spawned ones) visible by default. */
  showActiveAgents?: boolean;
  /** Lower-cased search text; empty shows everything. */
  query?: string;
  /** Candidate ids shown even when hidden by default (the current value). */
  keepVisible?: ReadonlySet<string>;
  /** The row label the picker renders, searched alongside handle and kind. */
  labelOf?: (principal: P) => string;
}

const SPAWNED_AGENT_HANDLE = /^agent:[^:\s]+:\S+$/;

/** A per-task Agent spawned by a harness (`agent:hermes:4b801e59`). */
export function isSpawnedAgent(principal: Pick<IdentityTreePrincipal, 'kind' | 'handle'>): boolean {
  return principal.kind === 'agent' && SPAWNED_AGENT_HANDLE.test(principal.handle);
}

/** Disabled (any non-active status) or spawned: kept out of the default view. */
export function isHiddenByDefault(principal: Pick<IdentityTreePrincipal, 'kind' | 'handle' | 'status'>): boolean {
  return (principal.status ?? 'active') !== 'active' || isSpawnedAgent(principal);
}

/** The layer word shown beside a row. */
export function identityKindLabel(principal: Pick<IdentityTreePrincipal, 'kind' | 'parentPrincipalId'>): string {
  if (principal.kind === 'human') return 'Person';
  if (principal.kind === 'agent') return 'Agent';
  if (principal.kind === 'service') return principal.parentPrincipalId ? 'Connector' : 'Service account';
  if (principal.kind === 'group') return 'Group';
  return principal.kind;
}

export function defaultIdentityLabel(principal: Pick<IdentityTreePrincipal, 'displayName' | 'handle'>): string {
  return principal.displayName || principal.handle;
}

const KIND_ORDER: Record<string, number> = { human: 0, service: 1, agent: 2 };

function compareNodes<P extends IdentityTreePrincipal>(labelOf: (p: P) => string) {
  return (a: IdentityTreeNode<P>, b: IdentityTreeNode<P>): number => {
    const ka = KIND_ORDER[a.principal.kind] ?? 3;
    const kb = KIND_ORDER[b.principal.kind] ?? 3;
    if (ka !== kb) return ka - kb;
    return labelOf(a.principal).localeCompare(labelOf(b.principal), undefined, { sensitivity: 'base' });
  };
}

export function identityMatches(
  principal: IdentityTreePrincipal,
  label: string,
  needle: string,
): boolean {
  if (!needle) return true;
  return [label, principal.handle, principal.displayName ?? '', identityKindLabel(principal)]
    .some((text) => text.toLowerCase().includes(needle));
}

export function buildIdentityTree<P extends IdentityTreePrincipal>(
  options: BuildIdentityTreeOptions<P>,
): IdentityTreeResult<P> {
  const {
    candidates,
    context = [],
    showHidden = false,
    showActiveAgents = false,
    query = '',
    keepVisible = new Set<string>(),
  } = options;
  const labelOf = options.labelOf ?? ((p: P) => defaultIdentityLabel(p));
  const needle = query.trim().toLowerCase();

  const index = new Map<string, IdentityTreePrincipal>();
  for (const p of context) index.set(p.id, p);
  for (const p of candidates) index.set(p.id, p);
  const candidateIds = new Set(candidates.map((p) => p.id));

  const labelFor = (p: IdentityTreePrincipal): string =>
    candidateIds.has(p.id) ? labelOf(p as P) : defaultIdentityLabel(p);

  /** Ancestors nearest-first, cycle-safe. */
  const ancestorsOf = (p: IdentityTreePrincipal): IdentityTreePrincipal[] => {
    const chain: IdentityTreePrincipal[] = [];
    const seen = new Set<string>([p.id]);
    let parentId = p.parentPrincipalId ?? null;
    while (parentId && !seen.has(parentId)) {
      const parent = index.get(parentId);
      if (!parent) break;
      chain.push(parent);
      seen.add(parentId);
      parentId = parent.parentPrincipalId ?? null;
    }
    return chain;
  };

  const candidateHidden = (p: IdentityTreePrincipal): boolean =>
    showActiveAgents && p.kind === 'agent' && (p.status ?? 'active') === 'active'
      ? false
      : isHiddenByDefault(p);

  const included = new Set<string>();
  let hiddenCount = 0;
  let shownCount = 0;
  for (const candidate of candidates) {
    const ancestors = ancestorsOf(candidate);
    const passesQuery = identityMatches(candidate, labelFor(candidate), needle)
      || ancestors.some((a) => identityMatches(a, labelFor(a), needle));
    if (!passesQuery) continue;
    if (!showHidden && candidateHidden(candidate) && !keepVisible.has(candidate.id)) {
      hiddenCount += 1;
      continue;
    }
    shownCount += 1;
    included.add(candidate.id);
    for (const a of ancestors) included.add(a.id);
  }

  const nodes = new Map<string, IdentityTreeNode<P>>();
  for (const id of included) {
    const principal = index.get(id)!;
    nodes.set(id, {
      principal: principal as P,
      selectable: candidateIds.has(id),
      hiddenByDefault: candidateHidden(principal),
      depth: 0,
      children: [],
    });
  }
  const roots: IdentityTreeNode<P>[] = [];
  for (const node of nodes.values()) {
    const parentId = node.principal.parentPrincipalId ?? null;
    const parent = parentId ? nodes.get(parentId) : undefined;
    // A parent chain that comes back to this node is a cycle: show it flat.
    const cyclic = parent !== undefined
      && (parent === node || ancestorsOf(parent.principal).some((a) => a.id === node.principal.id));
    if (parent && !cyclic) parent.children.push(node);
    else roots.push(node);
  }
  const compare = compareNodes<P>((p) => labelFor(p));
  const settle = (list: IdentityTreeNode<P>[], depth: number, seen: Set<string>) => {
    list.sort(compare);
    for (const node of list) {
      node.depth = depth;
      if (seen.has(node.principal.id)) { node.children = []; continue; }
      seen.add(node.principal.id);
      settle(node.children, depth + 1, seen);
    }
  };
  settle(roots, 0, new Set());
  return { roots, hiddenCount, shownCount };
}

/** Depth-first rows of the tree, skipping the children of collapsed nodes. */
export function visibleIdentityRows<P extends IdentityTreePrincipal>(
  roots: readonly IdentityTreeNode<P>[],
  isExpanded: (node: IdentityTreeNode<P>) => boolean,
): Array<{ node: IdentityTreeNode<P>; parentId: string | null }> {
  const rows: Array<{ node: IdentityTreeNode<P>; parentId: string | null }> = [];
  const walk = (list: readonly IdentityTreeNode<P>[], parentId: string | null) => {
    for (const node of list) {
      rows.push({ node, parentId });
      if (node.children.length > 0 && isExpanded(node)) walk(node.children, node.principal.id);
    }
  };
  walk(roots, null);
  return rows;
}
