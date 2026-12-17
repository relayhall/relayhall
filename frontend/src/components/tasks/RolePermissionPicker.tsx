import { useEffect, useMemo, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';
import type { RoleExecutorKind } from './RoleExecutorPicker';
import type { ProfileRole } from './roleProfiles';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface RoleWarrantOption {
  id: string;
  name: string | null;
  status?: string | null;
  expiresAt?: string | null;
  autoManaged?: boolean;
  holderHandle?: string | null;
  ceilingScopes?: string[] | null;
  ceilingProfileId?: string | null;
  ceilingRulesCount?: number;
  anchors?: Array<{ anchorType: string; anchorId: string }>;
}

const NEEDED_SCOPES_BY_ROLE: Record<ProfileRole, ReadonlySet<string>> = {
  implementer: new Set(['tasks:read', 'tasks:write', 'reports:read', 'reports:write']),
  shepherd: new Set(['tasks:read', 'tasks:shepherd', 'reports:read']),
  verifier: new Set(['tasks:read', 'tasks:verify', 'reports:read', 'reports:write']),
};

export function warrantBreadthWarning(
  warrant: RoleWarrantOption | null | undefined,
  opts: {
    role?: ProfileRole;
    roleLabel?: string;
    scopeProjectId?: string | null;
    scopePhaseId?: string | null;
  },
): string | null {
  if (!warrant) return null;
  const reasons: string[] = [];
  const hasExplicitCeiling =
    warrant.ceilingScopes !== undefined
    || warrant.ceilingProfileId !== undefined
    || warrant.ceilingRulesCount !== undefined;
  if (hasExplicitCeiling) {
    const hasProfileOrRules = Boolean(warrant.ceilingProfileId) || Boolean(warrant.ceilingRulesCount && warrant.ceilingRulesCount > 0);
    if (warrant.ceilingScopes === null && !hasProfileOrRules) {
      reasons.push('an unbounded scope ceiling');
    } else if (Array.isArray(warrant.ceilingScopes) && opts.role) {
      const needed = NEEDED_SCOPES_BY_ROLE[opts.role];
      const extra = warrant.ceilingScopes.filter((s) => !needed.has(s));
      if (extra.length > 0) {
        reasons.push(`extra scopes (${extra.join(', ')})`);
      }
    }
  }
  if (Array.isArray(warrant.anchors) && warrant.anchors.length > 0) {
    if (opts.scopePhaseId) {
      const targetPhase = opts.scopePhaseId.toLowerCase();
      const broaderAnchor = warrant.anchors.some(
        (a) => a.anchorType === 'project' || (a.anchorType === 'phase' && a.anchorId.toLowerCase() !== targetPhase),
      );
      if (broaderAnchor || warrant.anchors.length > 1) {
        reasons.push('anchors broader than this Phase');
      }
    } else if (opts.scopeProjectId) {
      const targetProj = opts.scopeProjectId.toLowerCase();
      const broaderAnchor = warrant.anchors.some(
        (a) => a.anchorType === 'project' && a.anchorId.toLowerCase() !== targetProj,
      );
      if (broaderAnchor || warrant.anchors.length > 1) {
        reasons.push('anchors spanning multiple scopes');
      }
    }
  }
  if (reasons.length === 0) return null;
  const label = opts.roleLabel || 'this role';
  return `Upper-bound warning: this Warrant carries ${reasons.join(' and ')}, which is broader than needed for ${label}.`;
}

export interface UseConnectorAccountWarrantsParams {
  connectorPrincipalId?: string | null;
  accountPrincipalId?: string | null;
  role?: ProfileRole;
  taskId?: string | null;
  projectId?: string | null;
  phaseId?: string | null;
  enabled?: boolean;
}

/**
 * Fetches active non-auto-managed Warrants eligible for the selected Connector
 * (`GET /api/warrants`), for the searchable Warrant selector across Worker,
 * Shepherd, and Verifier tiles. Shepherd and Verifier enforce strict
 * Connector-holder custody so they filter strictly by `connectorPrincipalId`
 * (never sibling Connectors under `accountPrincipalId`), while Worker
 * preserves owning-account / Connector scope.
 */
export function useConnectorAccountWarrants({
  connectorPrincipalId,
  accountPrincipalId,
  role,
  taskId,
  projectId,
  phaseId,
  enabled = true,
}: UseConnectorAccountWarrantsParams): {
  warrants: RoleWarrantOption[];
  loading: boolean;
  unavailable: boolean;
} {
  const strictConnectorOnly = role === 'shepherd' || role === 'verifier';
  const scopeKey = strictConnectorOnly
    ? (connectorPrincipalId || '')
    : (accountPrincipalId || connectorPrincipalId || '');
  const [warrants, setWarrants] = useState<RoleWarrantOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!enabled || !scopeKey) {
      setWarrants([]);
      setLoading(false);
      setUnavailable(false);
      return;
    }
    let active = true;
    setLoading(true);
    setUnavailable(false);

    const params = new URLSearchParams({
      activeOnly: 'true',
      includeAutoManaged: 'false',
      limit: '100',
    });
    if (strictConnectorOnly) {
      if (connectorPrincipalId) {
        params.set('connectorPrincipalId', connectorPrincipalId);
      }
    } else if (accountPrincipalId) {
      params.set('accountPrincipalId', accountPrincipalId);
    } else if (connectorPrincipalId) {
      params.set('connectorPrincipalId', connectorPrincipalId);
    }
    if (role) params.set('role', role);
    if (taskId) params.set('taskId', taskId);
    else if (phaseId) params.set('phaseId', phaseId);
    else if (projectId) params.set('projectId', projectId);

    authenticatedFetch(`${API_BASE_URL}/warrants?${params.toString()}`)
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!active) return;
        if (!response.ok || data?.success === false || !Array.isArray(data?.warrants)) {
          setWarrants([]);
          setUnavailable(true);
          return;
        }
        setWarrants(
          data.warrants
            .filter((item: unknown): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((item: Record<string, unknown>) => ({
              id: String(item.id),
              name: typeof item.name === 'string' ? item.name : null,
              status: typeof item.status === 'string' ? item.status : null,
              expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : null,
              autoManaged: Boolean(item.autoManaged),
              holderHandle: typeof item.holderHandle === 'string' ? item.holderHandle : null,
              ceilingScopes: item.ceilingScopes === null
                ? null
                : Array.isArray(item.ceilingScopes)
                  ? item.ceilingScopes.map((s) => String(s))
                  : undefined,
              ceilingProfileId: typeof item.ceilingProfileId === 'string' ? item.ceilingProfileId : null,
              ceilingRulesCount: Array.isArray(item.ceilingRules) ? item.ceilingRules.length : 0,
              anchors: Array.isArray(item.anchors)
                ? item.anchors
                    .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
                    .map((a) => ({ anchorType: String(a.anchorType), anchorId: String(a.anchorId) }))
                : undefined,
            })),
        );
      })
      .catch(() => {
        if (active) {
          setWarrants([]);
          setUnavailable(true);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [enabled, scopeKey, accountPrincipalId, connectorPrincipalId, role, taskId, projectId, phaseId]);

  return { warrants, loading, unavailable };
}

export interface RolePermissionPickerProps {
  id?: string;
  roleLabel: string;
  radioGroupName: string;
  executorKind: RoleExecutorKind;
  /** Project/Phase Defaults always resolve permissions at run time (`Auto`). */
  defaultAutoOnly?: boolean;
  mode: 'auto' | 'warrant';
  onModeChange?: (mode: 'auto' | 'warrant') => void;
  warrantId: string | null;
  onWarrantChange?: (warrantId: string | null) => void;
  warrantOptions: readonly RoleWarrantOption[];
  warrantsLoading?: boolean;
  /** Pre-formatted permission summary from `task.rolePermissions[role]` when present. */
  role?: ProfileRole;
  scopeProjectId?: string | null;
  scopePhaseId?: string | null;
  stateSummary?: string | null;
  activeWarrant?: RoleWarrantOption | {
    id: string;
    name?: string | null;
    status?: string | null;
  } | null;
  editable: boolean;
  disabled?: boolean;
  emptyOptionsMessage?: string;
}

/**
 * Uniform Permission control shared across Worker, Shepherd, and Verifier
 * tiles: lets callers choose between `Auto` (auto-generated narrow warrant
 * with only required task capabilities) or a specific `Warrant` from a
 * searchable dropdown, while Project/Phase Defaults display read-only `Auto`.
 */
export function RolePermissionPicker({
  id,
  roleLabel,
  radioGroupName,
  executorKind,
  defaultAutoOnly = false,
  mode,
  onModeChange,
  warrantId,
  onWarrantChange,
  warrantOptions,
  warrantsLoading = false,
  role,
  scopeProjectId,
  scopePhaseId,
  stateSummary,
  activeWarrant = null,
  editable,
  disabled = false,
  emptyOptionsMessage,
}: RolePermissionPickerProps) {
  const isConnector = executorKind === 'connector';

  const mergedOptions = useMemo(() => {
    const list = [...warrantOptions];
    if (activeWarrant?.id && !list.some((w) => w.id === activeWarrant.id)) {
      const inactive = activeWarrant.status && activeWarrant.status !== 'active';
      const activeExtra = activeWarrant as Partial<RoleWarrantOption>;
      list.unshift({
        id: activeWarrant.id,
        name: inactive
          ? `${activeWarrant.name || activeWarrant.id} (${activeWarrant.status})`
          : activeWarrant.name || activeWarrant.id,
        status: activeWarrant.status ?? null,
        ...(activeExtra.expiresAt !== undefined ? { expiresAt: activeExtra.expiresAt } : {}),
        ...(activeExtra.ceilingScopes !== undefined ? { ceilingScopes: activeExtra.ceilingScopes } : {}),
        ...(activeExtra.ceilingProfileId !== undefined ? { ceilingProfileId: activeExtra.ceilingProfileId } : {}),
        ...(activeExtra.ceilingRulesCount !== undefined ? { ceilingRulesCount: activeExtra.ceilingRulesCount } : {}),
        ...(activeExtra.anchors !== undefined ? { anchors: activeExtra.anchors } : {}),
      });
    }
    return list;
  }, [warrantOptions, activeWarrant]);

  const selectedWarrant = useMemo(() => {
    const targetId = warrantId || activeWarrant?.id || null;
    if (!targetId) return null;
    return mergedOptions.find((w) => w.id === targetId) ?? null;
  }, [mergedOptions, warrantId, activeWarrant]);

  const breadthWarning = mode === 'warrant'
    ? warrantBreadthWarning(selectedWarrant, {
        role,
        roleLabel,
        scopeProjectId,
        scopePhaseId,
      })
    : null;

  const selectOptions = useMemo<SearchableSelectOption[]>(
    () =>
      mergedOptions.map((w) => ({
        value: w.id,
        label: w.name || w.id,
        meta: w.expiresAt ? `exp ${w.expiresAt.slice(0, 10)}` : w.holderHandle ? `@${w.holderHandle}` : undefined,
      })),
    [mergedOptions],
  );

  if (defaultAutoOnly) {
    return (
      <div className="task-role-part task-role-permission" data-role-part="permission">
        <span className="task-role-part-label">Permission</span>
        <div className="task-role-permission-row">
          {isConnector ? (
            <>
              <span className="task-role-permission-badge">Auto</span>
              <span className="task-role-permission-state">
                Automatic narrow warrant resolved when a Task runs
              </span>
            </>
          ) : executorKind === 'human' || executorKind === 'group' ? (
            <span className="task-role-permission-state">
              Direct role access (no execution warrant)
            </span>
          ) : (
            <span className="task-role-permission-state">
              Auto (when assigned to a Connector)
            </span>
          )}
        </div>
      </div>
    );
  }

  if (!isConnector && mode !== 'warrant' && !activeWarrant) {
    return (
      <div className="task-role-part task-role-permission" data-role-part="permission">
        <span className="task-role-part-label">Permission</span>
        <div className="task-role-permission-row">
          <span className="task-role-permission-state">
            {stateSummary
              || (executorKind === 'human' || executorKind === 'group'
                ? 'Direct access — no execution warrant required'
                : 'Default execution permission')}
          </span>
        </div>
      </div>
    );
  }

  const resolvedStateLabel =
    stateSummary
    || (mode === 'warrant'
      ? activeWarrant
        ? `Named Warrant: ${activeWarrant.name || activeWarrant.id}`
        : 'Select a Warrant below'
      : 'Auto narrow warrant (required task capabilities only)');

  return (
    <div className="task-role-part task-role-permission" data-role-part="permission">
      <span className="task-role-part-label">Permission</span>
      <div className="task-role-permission-row">
        {!editable ? (
          <span className="task-role-permission-badge">{mode === 'warrant' ? 'Warrant' : 'Auto'}</span>
        ) : null}
        <span className="task-role-permission-state">{resolvedStateLabel}</span>
      </div>
      {editable ? (
        <fieldset className="task-role-permission-controls">
          <legend className="sr-only">{roleLabel} permission mode</legend>
          <div className="task-role-permission-radios">
            <label className="task-role-permission-radio">
              <input
                type="radio"
                name={radioGroupName}
                value="auto"
                checked={mode === 'auto'}
                disabled={disabled}
                onChange={() => onModeChange?.('auto')}
              />
              <span>Auto</span>
            </label>
            <label className="task-role-permission-radio">
              <input
                type="radio"
                name={radioGroupName}
                value="warrant"
                checked={mode === 'warrant'}
                disabled={disabled}
                onChange={() => onModeChange?.('warrant')}
              />
              <span>Warrant</span>
            </label>
          </div>
          {mode === 'warrant' ? (
            warrantsLoading ? (
              <p className="task-detail-hint">Loading warrants…</p>
            ) : selectOptions.length > 0 ? (
              <SearchableSelect
                id={id}
                aria-label={`${roleLabel} warrant`}
                value={warrantId ?? ''}
                options={selectOptions}
                placeholder="Select a Warrant…"
                searchPlaceholder="Search warrants…"
                emptyMessage="No matching warrants"
                size="compact"
                disabled={disabled}
                onChange={(nextId) => {
                  if (nextId) onWarrantChange?.(nextId);
                }}
              />
            ) : (
              <p className="task-detail-hint">
                {emptyOptionsMessage || `No eligible Warrant covers this Task for ${roleLabel}.`}
              </p>
            )
          ) : null}
        </fieldset>
      ) : null}
      {breadthWarning ? (
        <p className="task-role-permission-warning" role="note">
          {breadthWarning}
        </p>
      ) : null}
    </div>
  );
}
