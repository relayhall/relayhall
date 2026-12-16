import { useMemo } from 'react';
import type { ConnectorSummary } from '../../hooks/useConnectorOptions';
import type { DirectoryPrincipal } from '../principals/principalDirectory';
import { IdentityPicker, type IdentityPickerOption } from '../principals/IdentityPicker';
import type { IdentityTreePrincipal } from '../principals/identityTree';
import { isConnectorSelectableByViewer, type ConnectorTreePrincipal } from './connectorTree';

export type RoleExecutorKind = 'none' | 'human' | 'group' | 'connector' | 'other';

export interface RoleExecutorResolution {
  principalId: string;
  kind: RoleExecutorKind;
  connector: ConnectorSummary | null;
  principal: IdentityTreePrincipal | null;
}

export interface RoleExecutorPickerProps {
  id?: string;
  value: string;
  onChange: (principalId: string, resolution: RoleExecutorResolution) => void;
  principals: readonly DirectoryPrincipal[];
  connectors: readonly ConnectorSummary[];
  viewerPrincipal?: IdentityTreePrincipal | null;
  /** Optional explicit candidate list from a scoped server endpoint (e.g. shepherds, verifiers, default-worker/candidates). */
  candidates?: readonly IdentityTreePrincipal[];
  /** Groups can hold Worker (implementer), while Shepherd and Verifier only admit Humans and Connectors. */
  allowGroups?: boolean;
  allowConnectors?: boolean;
  /** Optional principal IDs to omit from choices (except when already selected as `value`). */
  excludeIds?: readonly string[];
  leadingOptions?: readonly IdentityPickerOption[];
  trailingOptions?: readonly IdentityPickerOption[];
  disabled?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  labelFor?: (principal: IdentityTreePrincipal) => string;
  size?: 'standard' | 'compact';
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'data-testid'?: string;
}

/**
 * Resolve what kind of executor a principal id selects (none, human, group, or
 * Connector) and pair it with its `ConnectorSummary` when backed by a Connector.
 */
export function resolveExecutorSelection(
  principalId: string,
  principals: readonly IdentityTreePrincipal[],
  connectors: readonly ConnectorSummary[],
  extraCandidates?: readonly IdentityTreePrincipal[],
): RoleExecutorResolution {
  if (!principalId || principalId === '__none__') {
    return { principalId, kind: 'none', connector: null, principal: null };
  }
  const connector =
    connectors.find((c) => c.principalId === principalId)
    ?? connectors.find((c) => c.id === principalId)
    ?? null;
  const principal =
    principals.find((p) => p.id === principalId)
    ?? extraCandidates?.find((p) => p.id === principalId)
    ?? null;

  if (connector || principal?.kind === 'service') {
    return { principalId, kind: 'connector', connector, principal };
  }
  if (principal?.kind === 'group') {
    return { principalId, kind: 'group', connector: null, principal };
  }
  if (principal?.kind === 'human') {
    return { principalId, kind: 'human', connector: null, principal };
  }
  return { principalId, kind: 'other', connector: null, principal };
}

/**
 * Unified searchable "Who executes" picker used identically on Worker, Shepherd,
 * and Verifier tiles across Task Detail, Task Create, and Project/Phase Defaults.
 */
export function RoleExecutorPicker({
  id,
  value,
  onChange,
  principals,
  connectors,
  viewerPrincipal = null,
  candidates,
  allowGroups = false,
  allowConnectors = true,
  excludeIds,
  leadingOptions,
  trailingOptions,
  disabled = false,
  placeholder = 'Select person, group, or connector…',
  searchPlaceholder = 'Search person, group, or connector…',
  emptyMessage = 'No matching executor',
  labelFor: customLabelFor,
  size = 'compact',
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'data-testid': dataTestId,
}: RoleExecutorPickerProps) {
  const excluded = useMemo(() => new Set(excludeIds || []), [excludeIds]);

  const connectorByPrincipalId = useMemo(() => {
    const map = new Map<string, ConnectorSummary>();
    for (const connector of connectors) {
      if (connector.principalId) map.set(connector.principalId, connector);
    }
    return map;
  }, [connectors]);

  const principalById = useMemo(() => {
    const map = new Map<string, IdentityTreePrincipal>();
    for (const principal of principals) map.set(principal.id, principal);
    return map;
  }, [principals]);

  const contextPrincipals = useMemo(() => {
    const byId = new Map<string, IdentityTreePrincipal>();
    for (const principal of principals) byId.set(principal.id, principal);
    for (const candidate of candidates || []) {
      if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    }
    for (const connector of connectors) {
      if (connector.ownerPrincipalId && !byId.has(connector.ownerPrincipalId)) {
        byId.set(connector.ownerPrincipalId, {
          id: connector.ownerPrincipalId,
          kind: 'human',
          handle: connector.ownerHandle || connector.ownerPrincipalId.slice(0, 8),
          displayName: connector.ownerDisplayName || connector.ownerHandle || null,
          status: 'active',
          parentPrincipalId: null,
        });
      }
      if (connector.principalId && !byId.has(connector.principalId)) {
        byId.set(connector.principalId, {
          id: connector.principalId,
          kind: 'service',
          handle: connector.slug || connector.principalId.slice(0, 8),
          displayName: connector.name,
          status: 'active',
          parentPrincipalId: connector.ownerPrincipalId ?? null,
        });
      }
    }
    return Array.from(byId.values());
  }, [principals, candidates, connectors]);

  const resolvedCandidates = useMemo(() => {
    const treeById = new Map<string, ConnectorTreePrincipal>();
    for (const principal of contextPrincipals) {
      treeById.set(principal.id, {
        id: principal.id,
        kind: principal.kind,
        handle: principal.handle,
        displayName: principal.displayName,
        parentPrincipalId: principal.parentPrincipalId,
      });
    }

    const canPickConnector = (connector: ConnectorSummary): boolean =>
      isConnectorSelectableByViewer(
        connector,
        viewerPrincipal,
        treeById,
        value,
        (c) => c.principalId || '',
      );

    const out = new Map<string, IdentityTreePrincipal>();

    if (candidates) {
      for (const candidate of candidates) {
        const isCurrent = candidate.id === value;
        if (!isCurrent && excluded.has(candidate.id)) continue;
        if (candidate.kind === 'group' && !allowGroups && !isCurrent) continue;
        if (candidate.kind === 'service') {
          if (!allowConnectors && !isCurrent) continue;
          const conn = connectorByPrincipalId.get(candidate.id);
          if (conn && !canPickConnector(conn)) continue;
        }
        const dir = principalById.get(candidate.id);
        out.set(candidate.id, {
          ...candidate,
          displayName: candidate.displayName ?? dir?.displayName ?? null,
          parentPrincipalId: candidate.parentPrincipalId ?? dir?.parentPrincipalId ?? null,
          status: candidate.status ?? dir?.status ?? 'active',
        });
      }
      return Array.from(out.values());
    }

    for (const principal of principals) {
      const isCurrent = principal.id === value;
      if (!isCurrent && excluded.has(principal.id)) continue;
      if (!isCurrent && (principal.status ?? 'active') !== 'active') continue;

      if (principal.kind === 'human') {
        out.set(principal.id, principal);
      } else if (principal.kind === 'group' && (allowGroups || isCurrent)) {
        out.set(principal.id, principal);
      } else if (principal.kind === 'service') {
        const conn = connectorByPrincipalId.get(principal.id);
        if (conn && ((allowConnectors && canPickConnector(conn)) || isCurrent)) {
          out.set(principal.id, {
            ...principal,
            displayName: conn.name || principal.displayName,
            parentPrincipalId: principal.parentPrincipalId ?? conn.ownerPrincipalId ?? null,
          });
        } else if (isCurrent) {
          out.set(principal.id, principal);
        }
      } else if (isCurrent) {
        out.set(principal.id, principal);
      }
    }

    if (allowConnectors) {
      for (const connector of connectors) {
        if (!connector.principalId) continue;
        const pid = connector.principalId;
        const isCurrent = pid === value;
        if (!isCurrent && excluded.has(pid)) continue;
        if (!canPickConnector(connector)) continue;
        if (!out.has(pid)) {
          const dir = principalById.get(pid);
          out.set(pid, {
            id: pid,
            kind: 'service',
            handle: dir?.handle || connector.slug || pid.slice(0, 8),
            displayName: connector.name || dir?.displayName || null,
            status: dir?.status || 'active',
            parentPrincipalId: dir?.parentPrincipalId ?? connector.ownerPrincipalId ?? null,
          });
        }
      }
    }

    return Array.from(out.values());
  }, [
    contextPrincipals,
    candidates,
    principals,
    connectors,
    connectorByPrincipalId,
    principalById,
    viewerPrincipal,
    value,
    excluded,
    allowGroups,
    allowConnectors,
  ]);

  const labelFor = (principal: IdentityTreePrincipal): string => {
    if (customLabelFor) return customLabelFor(principal);
    const conn = connectorByPrincipalId.get(principal.id);
    if (conn) return conn.name;
    return principal.displayName || principal.handle;
  };

  return (
    <IdentityPicker
      id={id}
      value={value}
      onChange={(nextId) =>
        onChange(
          nextId,
          resolveExecutorSelection(nextId, contextPrincipals, connectors, candidates),
        )
      }
      candidates={resolvedCandidates}
      context={contextPrincipals}
      labelFor={labelFor}
      leadingOptions={leadingOptions}
      trailingOptions={trailingOptions}
      disabled={disabled}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      emptyMessage={emptyMessage}
      size={size}
      className={className}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      data-testid={dataTestId}
    />
  );
}
