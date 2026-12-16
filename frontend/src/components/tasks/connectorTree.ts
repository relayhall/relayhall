/**
 * Searchable Human -> Connectors tree model + SD-C1/SD-C2 public selectability
 * filtering (card 27070841).
 *
 * Groups visible Connectors under their owning Human Account (`Human ->
 * Connectors`), with parentless / org-wide Connectors under `Shared / Org
 * Service Connectors`. When `selectability` (`219`) is present on a Connector,
 * only the viewer's own Connectors plus `shared` and `on_approval` Connectors
 * are offered (other people's `personal` Connectors are hidden; the currently
 * selected value is preserved if already bound). When `selectability` is
 * absent (pre-`219` servers/fixtures), degrades cleanly without filtering out
 * connectors.
 */
import type { ConnectorSelectability, ConnectorSummary } from '../../hooks/useConnectorOptions';

export interface ConnectorTreePrincipal {
  id: string;
  kind: string;
  handle: string;
  displayName?: string | null;
  parentPrincipalId?: string | null;
}

export interface ConnectorOwnerInfo {
  id: string;
  label: string;
  handle: string | null;
  isViewer: boolean;
}

export interface ConnectorTreeLeaf {
  connector: ConnectorSummary;
  submitValue: string;
  label: string;
  handleOrSlug: string;
  selectability?: ConnectorSelectability;
  ownedByViewer: boolean;
  requiresApproval: boolean;
  deviceSummary?: {
    visibleDeviceLabel: string | null;
    bindingState: string;
    availability: string;
    launchReadiness: string;
    reportingFreshness: string;
    organizationKey?: string;
  };
}

export interface ConnectorTreeGroup {
  id: string;
  kind: 'human' | 'shared';
  label: string;
  handle: string | null;
  isViewer: boolean;
  children: ConnectorTreeLeaf[];
}

export interface ConnectorTreeResult {
  groups: ConnectorTreeGroup[];
  visibleConnectors: ConnectorSummary[];
  hiddenPrivateCount: number;
}

export function viewerHumanRootId(
  viewer: ConnectorTreePrincipal | null | undefined,
  byId: ReadonlyMap<string, ConnectorTreePrincipal>,
): string | null {
  if (!viewer) return null;
  if (viewer.kind === 'human') return viewer.id;
  let current: ConnectorTreePrincipal | undefined = viewer;
  for (let depth = 0; depth < 6 && current?.parentPrincipalId; depth += 1) {
    const parent = byId.get(current.parentPrincipalId);
    if (!parent) return current.parentPrincipalId;
    if (parent.kind === 'human') return parent.id;
    current = parent;
  }
  return viewer.parentPrincipalId ?? viewer.id;
}

export function resolveConnectorOwner(
  connector: ConnectorSummary,
  byId: ReadonlyMap<string, ConnectorTreePrincipal>,
  viewerRoot: string | null,
): ConnectorOwnerInfo | null {
  if (connector.ownerPrincipalId) {
    const fromDir = byId.get(connector.ownerPrincipalId);
    const handle = connector.ownerHandle ?? fromDir?.handle ?? null;
    const display = connector.ownerDisplayName ?? fromDir?.displayName ?? null;
    const label = display && handle && display !== handle
      ? `${display} (@${handle})`
      : display || (handle ? `@${handle}` : connector.ownerPrincipalId);
    return {
      id: connector.ownerPrincipalId,
      label,
      handle,
      isViewer: Boolean(viewerRoot && connector.ownerPrincipalId === viewerRoot),
    };
  }

  if (connector.principalId) {
    let cursor = byId.get(connector.principalId);
    for (let depth = 0; depth < 6 && cursor; depth += 1) {
      if (cursor.kind === 'human') {
        const label = cursor.displayName && cursor.displayName !== cursor.handle
          ? `${cursor.displayName} (@${cursor.handle})`
          : cursor.displayName || `@${cursor.handle}`;
        return {
          id: cursor.id,
          label,
          handle: cursor.handle,
          isViewer: Boolean(viewerRoot && cursor.id === viewerRoot),
        };
      }
      if (!cursor.parentPrincipalId) break;
      cursor = byId.get(cursor.parentPrincipalId);
    }
  }

  return null;
}

export function isOwnedByViewer(
  connector: ConnectorSummary,
  owner: ConnectorOwnerInfo | null,
  viewer: ConnectorTreePrincipal | null | undefined,
  viewerRoot: string | null,
): boolean {
  if (owner?.isViewer) return true;
  if (viewerRoot && connector.ownerPrincipalId === viewerRoot) return true;
  if (viewer?.id && connector.principalId && connector.principalId === viewer.id) return true;
  return false;
}

export function isConnectorSelectableByViewer(
  connector: ConnectorSummary,
  viewer: ConnectorTreePrincipal | null | undefined,
  byId: ReadonlyMap<string, ConnectorTreePrincipal>,
  currentValue?: string,
  valueFor: (connector: ConnectorSummary) => string = (c) => c.id,
): boolean {
  if (currentValue && valueFor(connector) === currentValue) return true;
  const selectability = connector.selectability;
  if (selectability === undefined) return true;
  if (selectability === 'shared' || selectability === 'on_approval') return true;
  const viewerRoot = viewerHumanRootId(viewer, byId);
  const owner = resolveConnectorOwner(connector, byId, viewerRoot);
  return isOwnedByViewer(connector, owner, viewer, viewerRoot);
}

export function buildConnectorTree({
  connectors,
  principals = [],
  viewerPrincipal = null,
  query = '',
  currentValue = '',
  valueFor = (c) => c.id,
}: {
  connectors: readonly ConnectorSummary[];
  principals?: readonly ConnectorTreePrincipal[];
  viewerPrincipal?: ConnectorTreePrincipal | null;
  query?: string;
  currentValue?: string;
  valueFor?: (connector: ConnectorSummary) => string;
}): ConnectorTreeResult {
  const byId = new Map<string, ConnectorTreePrincipal>();
  for (const p of principals) byId.set(p.id, p);
  const viewerRoot = viewerHumanRootId(viewerPrincipal, byId);
  const needle = query.trim().toLowerCase();

  const visibleConnectors: ConnectorSummary[] = [];
  let hiddenPrivateCount = 0;

  const humanMap = new Map<string, ConnectorTreeGroup>();
  const sharedGroup: ConnectorTreeGroup = {
    id: '__shared_org__',
    kind: 'shared',
    label: 'Shared / Org Service Connectors',
    handle: null,
    isViewer: false,
    children: [],
  };

  for (const connector of connectors) {
    const owner = resolveConnectorOwner(connector, byId, viewerRoot);
    const ownedByViewer = isOwnedByViewer(connector, owner, viewerPrincipal, viewerRoot);
    const selectable = isConnectorSelectableByViewer(connector, viewerPrincipal, byId, currentValue, valueFor);

    if (!selectable) {
      hiddenPrivateCount += 1;
      continue;
    }

    visibleConnectors.push(connector);

    const db = connector.deviceBinding;
    const leaf: ConnectorTreeLeaf = {
      connector,
      submitValue: valueFor(connector),
      label: connector.name,
      handleOrSlug: connector.slug,
      selectability: connector.selectability,
      ownedByViewer,
      requiresApproval: connector.selectability === 'on_approval' && !ownedByViewer,
      ...(db
        ? {
            deviceSummary: {
              visibleDeviceLabel: db.visibleDeviceLabel ?? db.displayAlias ?? null,
              bindingState: db.bindingState,
              availability: db.availability,
              launchReadiness: db.launchReadiness,
              reportingFreshness: db.reportingFreshness,
              organizationKey: connector.organizationKey,
            },
          }
        : {}),
    };

    const matchesLeaf =
      !needle
      || leaf.label.toLowerCase().includes(needle)
      || leaf.handleOrSlug.toLowerCase().includes(needle)
      || Boolean(leaf.deviceSummary?.visibleDeviceLabel?.toLowerCase().includes(needle))
      || Boolean(leaf.deviceSummary?.organizationKey?.toLowerCase().includes(needle))
      || Boolean(leaf.deviceSummary?.availability?.toLowerCase().includes(needle));

    if (owner && connector.selectability !== 'shared') {
      const matchesOwner =
        !needle
        || owner.label.toLowerCase().includes(needle)
        || (owner.handle ? owner.handle.toLowerCase().includes(needle) : false)
        || (owner.isViewer && 'you'.includes(needle));
      if (!matchesLeaf && !matchesOwner) continue;
      let group = humanMap.get(owner.id);
      if (!group) {
        group = {
          id: owner.id,
          kind: 'human',
          label: owner.label,
          handle: owner.handle,
          isViewer: owner.isViewer,
          children: [],
        };
        humanMap.set(owner.id, group);
      }
      group.children.push(leaf);
    } else {
      const matchesShared =
        !needle
        || 'shared / org service connectors'.includes(needle)
        || 'org'.includes(needle)
        || 'shared'.includes(needle);
      if (!matchesLeaf && !matchesShared) continue;
      sharedGroup.children.push(leaf);
    }
  }

  const humanGroups = [...humanMap.values()].sort((a, b) => {
    if (a.isViewer !== b.isViewer) return a.isViewer ? -1 : 1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
  for (const g of humanGroups) {
    g.children.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  }
  sharedGroup.children.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));

  const groups: ConnectorTreeGroup[] = [...humanGroups];
  if (sharedGroup.children.length > 0) groups.push(sharedGroup);

  return { groups, visibleConnectors, hiddenPrivateCount };
}
