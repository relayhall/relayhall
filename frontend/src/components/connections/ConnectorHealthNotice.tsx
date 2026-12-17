import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Copy, EyeOff, Info, RefreshCw, RotateCcw, Sparkles, Terminal, X,
} from 'lucide-react';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import {
  resolveActiveBoardOrigin,
  type ClientDistributionStatus,
  type Connection,
  type VerifiedDeviceBindingSummary,
} from '../../types/connections';
import { Button } from '../Button';
import {
  acknowledgeConnectorIssue,
  cacheConnectorHealthDismissals,
  deriveConnectorHealthIssues,
  dismissalMapFromList,
  ignoreConnectorIssueCategory,
  isConnectorIssueHidden,
  loadConnectorHealthDismissals,
  restoreConnectorIssue,
  type ConnectorHealthDismissal,
  type ConnectorHealthIssue,
} from './connectorHealth';
import './ConnectorHealthNotice.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ConnectorHealthNoticeVariant = 'dashboard' | 'action-center' | 'connections';

interface DeviceInventoryPayload {
  success?: boolean;
  items?: VerifiedDeviceBindingSummary[];
}

interface DismissalsPayload {
  success?: boolean;
  dismissals?: ConnectorHealthDismissal[];
  dismissal?: ConnectorHealthDismissal;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export interface ConnectorHealthNoticeProps {
  variant?: ConnectorHealthNoticeVariant;
  connections?: Connection[];
  onRefresh?: () => void;
  onDismissalsChange?: (dismissals: Record<string, ConnectorHealthDismissal>) => void;
}

/**
 * Surfaces connector version drift, binding/device blockers, misconfigurations,
 * and manual/notify-only status on Dashboard, Action Center, and My Connections,
 * with copyable CLI fixes, AI agent self-update prompts, and persisted
 * Acknowledge / Close / Ignore controls per connector and issue category.
 */
export const ConnectorHealthNotice: React.FC<ConnectorHealthNoticeProps> = ({
  variant = 'dashboard',
  connections,
  onRefresh,
  onDismissalsChange,
}) => {
  const { me } = useMyPrincipal();
  const principalId = me?.id ?? null;

  const [inventory, setInventory] = useState<VerifiedDeviceBindingSummary[]>([]);
  const [clientStatus, setClientStatus] = useState<ClientDistributionStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [serverPersistence, setServerPersistence] = useState(false);
  const [persistError, setPersistError] = useState<string | null>(null);
  const principalIdRef = useRef<string | null>(principalId);
  principalIdRef.current = principalId;
  const serverPersistenceRef = useRef(false);
  const [dismissals, setDismissals] = useState<Record<string, ConnectorHealthDismissal>>(() => (
    loadConnectorHealthDismissals(principalId)
  ));

  useEffect(() => {
    if (serverPersistenceRef.current) {
      // Never let async principal resolution clobber server-authoritative dismissals with stale localStorage.
      setDismissals((current) => cacheConnectorHealthDismissals(principalId, current));
      return;
    }
    const cached = loadConnectorHealthDismissals(principalId);
    setDismissals((current) => ({ ...cached, ...current }));
  }, [principalId]);

  useEffect(() => {
    onDismissalsChange?.(dismissals);
  }, [dismissals, onDismissalsChange]);

  const loadHealth = useCallback(async () => {
    try {
      const [invRes, clientRes, dismissalsRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/connectors/device-inventory?scope=own&includeDraft=true`),
        authenticatedFetch(`${API_BASE}/connectors/client/status`),
        authenticatedFetch(`${API_BASE}/connectors/health-notices/dismissals`).catch(() => null),
      ]);
      if (invRes && invRes.ok) {
        const invJson = (await invRes.json()) as DeviceInventoryPayload;
        if (Array.isArray(invJson?.items)) {
          setInventory(invJson.items);
        }
      }
      if (clientRes && clientRes.ok) {
        const clientJson = (await clientRes.json()) as ClientDistributionStatus;
        if (clientJson && typeof clientJson.configured === 'boolean') {
          setClientStatus(clientJson);
        }
      }
      if (dismissalsRes && dismissalsRes.ok) {
        const dismissJson = (await dismissalsRes.json()) as DismissalsPayload;
        if (Array.isArray(dismissJson?.dismissals)) {
          const serverMap = dismissalMapFromList(dismissJson.dismissals);
          serverPersistenceRef.current = true;
          setServerPersistence(true);
          const cached = cacheConnectorHealthDismissals(principalIdRef.current, serverMap);
          setDismissals(cached);
        }
      }
    } catch {
      // Fail quietly when unauthenticated or mocked without device inventory routes.
    } finally {
      setLoaded(true);
    }
  }, [principalId]);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth, connections]);

  const boardOrigin = resolveActiveBoardOrigin() || 'https://your-relayhall-board';

  const allIssues = useMemo(() => deriveConnectorHealthIssues({
    inventory,
    clientStatus,
    connections,
    boardOrigin,
  }), [inventory, clientStatus, connections, boardOrigin]);

  const { visibleIssues, hiddenIssues } = useMemo(() => {
    const visible: ConnectorHealthIssue[] = [];
    const hidden: Array<{ issue: ConnectorHealthIssue; dismissal: ConnectorHealthDismissal }> = [];
    for (const issue of allIssues) {
      const hit = isConnectorIssueHidden(issue, dismissals);
      if (hit) hidden.push({ issue, dismissal: hit });
      else visible.push(issue);
    }
    return { visibleIssues: visible, hiddenIssues: hidden };
  }, [allIssues, dismissals]);

  const handleCopy = async (token: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedId(token);
      window.setTimeout(() => {
        setCopiedId((current) => (current === token ? null : current));
      }, 2000);
    }
  };

  const saveRemoteDismissal = async (
    issue: ConnectorHealthIssue,
    mode: 'acknowledged' | 'ignored',
    prevDismissals: Record<string, ConnectorHealthDismissal>,
  ) => {
    if (!UUID_RE.test(issue.connectorPrincipalId)) return;
    setPersistError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/connectors/health-notices/dismissals`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connectorPrincipalId: issue.connectorPrincipalId,
          category: issue.category,
          mode,
          signature: mode === 'ignored' ? '*' : issue.signature,
          connectorName: issue.connectorName,
          headline: issue.headline,
        }),
      });
      if (!res?.ok) {
        if (serverPersistence) {
          const restored = cacheConnectorHealthDismissals(principalId, prevDismissals);
          setDismissals(restored);
          setPersistError('Could not save connector notice preference to the board.');
        }
        return;
      }
      const data = (await res.json().catch(() => null)) as DismissalsPayload | null;
      if (data?.dismissal) {
        setServerPersistence(true);
        setDismissals((current) => {
          const merged = {
            ...current,
            [`${data.dismissal!.connectorPrincipalId}::${data.dismissal!.category}`]: data.dismissal!,
          };
          return cacheConnectorHealthDismissals(principalId, merged);
        });
      }
    } catch {
      if (serverPersistence) {
        const restored = cacheConnectorHealthDismissals(principalId, prevDismissals);
        setDismissals(restored);
        setPersistError('Could not reach the board to save connector notice preference.');
      }
    }
  };

  const handleAcknowledge = (issue: ConnectorHealthIssue) => {
    const prev = dismissals;
    const next = acknowledgeConnectorIssue(principalId, issue);
    setDismissals(next);
    void saveRemoteDismissal(issue, 'acknowledged', prev);
  };

  const handleIgnore = (issue: ConnectorHealthIssue) => {
    const prev = dismissals;
    const next = ignoreConnectorIssueCategory(principalId, issue);
    setDismissals(next);
    void saveRemoteDismissal(issue, 'ignored', prev);
  };

  const handleRestore = (connectorPrincipalId: string, category: ConnectorHealthIssue['category']) => {
    const prev = dismissals;
    const next = restoreConnectorIssue(principalId, connectorPrincipalId, category);
    setDismissals(next);
    if (!UUID_RE.test(connectorPrincipalId)) return;
    setPersistError(null);
    void (async () => {
      try {
        const res = await authenticatedFetch(
          `${API_BASE}/connectors/health-notices/dismissals/${encodeURIComponent(connectorPrincipalId)}/${encodeURIComponent(category)}`,
          { method: 'DELETE' },
        );
        if (!res?.ok && serverPersistence) {
          const restored = cacheConnectorHealthDismissals(principalId, prev);
          setDismissals(restored);
          setPersistError('Could not restore connector notice on the board.');
        }
      } catch {
        if (serverPersistence) {
          const restored = cacheConnectorHealthDismissals(principalId, prev);
          setDismissals(restored);
          setPersistError('Could not reach the board to restore connector notice.');
        }
      }
    })();
  };

  if (!loaded) return null;
  if (visibleIssues.length === 0 && hiddenIssues.length === 0) return null;
  // On the home Dashboard, keep hidden-only notices completely silent just like DecisionNotice.
  if (visibleIssues.length === 0 && variant === 'dashboard') return null;

  if (visibleIssues.length === 0 && hiddenIssues.length > 0) {
    return (
      <section
        className="connector-health-notice connector-health-notice--quiet"
        aria-label="Connector health and version notices"
        data-testid="connector-health-notice"
      >
        {persistError && (
          <p className="connector-health-card-summary" role="alert">{persistError}</p>
        )}
        <div className="connector-health-hidden-row">
          <span>
            {hiddenIssues.length} acknowledged or ignored connector {hiddenIssues.length === 1 ? 'notice' : 'notices'} hidden.
          </span>
          <Button
            variant="secondary"
            size="compact"
            onClick={() => setShowHidden((prev) => !prev)}
          >
            {showHidden ? 'Hide dismissed' : `Manage hidden (${hiddenIssues.length})`}
          </Button>
        </div>
        {showHidden && (
          <ul className="connector-health-hidden-list">
            {hiddenIssues.map(({ issue, dismissal }) => (
              <li key={issue.id} className="connector-health-hidden-row">
                <span>
                  <strong>{issue.connectorName}</strong> · {issue.categoryLabel} ({dismissal.mode})
                </span>
                <Button
                  variant="secondary"
                  size="compact"
                  icon={<RotateCcw size={16} />}
                  onClick={() => handleRestore(issue.connectorPrincipalId, issue.category)}
                >
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  }

  const hasError = visibleIssues.some((issue) => issue.severity === 'error');
  const hasWarning = visibleIssues.some((issue) => issue.severity === 'warning');
  const toneClass = hasError
    ? 'connector-health-notice--error'
    : hasWarning
      ? ''
      : 'connector-health-notice--info';

  const affectedConnectors = new Set(visibleIssues.map((issue) => issue.connectorPrincipalId)).size;
  const categoryCounts = new Map<string, number>();
  for (const issue of visibleIssues) {
    categoryCounts.set(issue.categoryLabel, (categoryCounts.get(issue.categoryLabel) ?? 0) + 1);
  }

  return (
    <section
      className={`connector-health-notice ${toneClass}`.trim()}
      aria-label="Connector health and version notices"
      data-testid="connector-health-notice"
    >
      <div className="connector-health-summary">
        {hasError || hasWarning
          ? <AlertTriangle size={20} className="connector-health-icon" aria-hidden="true" />
          : <Info size={20} className="connector-health-icon" aria-hidden="true" />}
        <div className="connector-health-summary-body">
          <p className="connector-health-headline">
            {hasError || hasWarning ? (
              <>
                <strong>
                  {visibleIssues.length} connector {visibleIssues.length === 1 ? 'issue needs' : 'issues need'} attention
                </strong>
                {' '}across {affectedConnectors} {affectedConnectors === 1 ? 'connector' : 'connectors'}
              </>
            ) : (
              <>
                <strong>
                  {visibleIssues.length} manual or notify-only {visibleIssues.length === 1 ? 'connector note' : 'connector notes'}
                </strong>
                {' '}across {affectedConnectors} {affectedConnectors === 1 ? 'connector' : 'connectors'}
              </>
            )}
          </p>
          <ul className="connector-health-facts">
            {[...categoryCounts.entries()].map(([label, count]) => (
              <li key={label}>{label}: {count}</li>
            ))}
          </ul>
        </div>
        <div className="connector-health-actions">
          <Button
            variant="secondary"
            size="compact"
            icon={expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            ariaExpanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Hide fixes' : 'Fix & agent prompts'}
          </Button>
          {variant !== 'connections' && (
            <Link className="connector-health-link" to="/settings/connections">
              Connections
            </Link>
          )}
          <Button
            variant="secondary"
            size="compact"
            icon={<RefreshCw size={16} />}
            ariaLabel="Refresh connector health"
            onClick={() => {
              void loadHealth();
              onRefresh?.();
            }}
          >
            Refresh
          </Button>
        </div>
      </div>

      {persistError && (
        <p className="connector-health-card-summary" role="alert">{persistError}</p>
      )}
      {expanded && (
        <ul className="connector-health-list">
          {visibleIssues.map((issue) => {
            const cmdText = issue.cliCommands.join('\n');
            const cmdCopyId = `${issue.id}:cli`;
            const promptCopyId = `${issue.id}:prompt`;
            return (
              <li key={issue.id} className="connector-health-card" data-testid={`connector-health-item-${issue.id}`}>
                <div className="connector-health-card-head">
                  <div>
                    <p className="connector-health-card-title">{issue.headline}</p>
                    <div className="connector-health-card-meta">
                      <span className={`connector-health-badge connector-health-badge--${issue.severity}`}>
                        {issue.categoryLabel}
                      </span>
                      {issue.installedVersion && <span>Installed v{issue.installedVersion}</span>}
                      {issue.latestVersion && <span>Latest v{issue.latestVersion}</span>}
                      {issue.platform && <span>{issue.platform}</span>}
                      {issue.blockerCodes.map((code) => (
                        <code key={code}>{code}</code>
                      ))}
                    </div>
                  </div>
                  <Link className="connector-health-link" to={issue.settingsHref}>
                    Open connector
                  </Link>
                </div>

                <p className="connector-health-card-summary">{issue.summary}</p>

                <ol className="connector-health-steps">
                  {issue.steps.map((step, idx) => (
                    <li key={idx}>{step}</li>
                  ))}
                </ol>

                {issue.cliCommands.length > 0 && (
                  <div className="connector-health-pre-block">
                    <div className="connector-health-pre-head">
                      <span><Terminal size={16} aria-hidden="true" /> Fix &amp; upgrade CLI commands</span>
                      <Button
                        variant="secondary"
                        size="compact"
                        icon={copiedId === cmdCopyId ? <Check size={16} /> : <Copy size={16} />}
                        onClick={() => { void handleCopy(cmdCopyId, cmdText); }}
                      >
                        {copiedId === cmdCopyId ? 'Copied commands' : 'Copy CLI commands'}
                      </Button>
                    </div>
                    <pre className="connector-health-pre">{cmdText}</pre>
                  </div>
                )}

                <div className="connector-health-pre-block">
                  <div className="connector-health-pre-head">
                    <span><Sparkles size={16} aria-hidden="true" /> Paste into your AI agent to self-update or diagnose</span>
                    <Button
                      variant="secondary"
                      size="compact"
                      icon={copiedId === promptCopyId ? <Check size={16} /> : <Copy size={16} />}
                      onClick={() => { void handleCopy(promptCopyId, issue.agentPrompt); }}
                    >
                      {copiedId === promptCopyId ? 'Copied prompt' : 'Copy agent prompt'}
                    </Button>
                  </div>
                  <pre className="connector-health-pre">{issue.agentPrompt}</pre>
                </div>

                <div className="connector-health-card-controls">
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={<X size={16} />}
                    onClick={() => handleAcknowledge(issue)}
                  >
                    Acknowledge &amp; close
                  </Button>
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={<EyeOff size={16} />}
                    onClick={() => handleIgnore(issue)}
                  >
                    Ignore category
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {hiddenIssues.length > 0 && (
        <div className="connector-health-hidden-panel">
          <div className="connector-health-hidden-row">
            <span>
              {hiddenIssues.length} hidden connector {hiddenIssues.length === 1 ? 'notice' : 'notices'} (acknowledged or ignored).
            </span>
            <Button
              variant="secondary"
              size="compact"
              onClick={() => setShowHidden((prev) => !prev)}
            >
              {showHidden ? 'Hide list' : `Show hidden (${hiddenIssues.length})`}
            </Button>
          </div>
          {showHidden && (
            <ul className="connector-health-hidden-list">
              {hiddenIssues.map(({ issue, dismissal }) => (
                <li key={issue.id} className="connector-health-hidden-row">
                  <span>
                    <strong>{issue.connectorName}</strong> · {issue.categoryLabel} ({dismissal.mode})
                  </span>
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={<RotateCcw size={16} />}
                    onClick={() => handleRestore(issue.connectorPrincipalId, issue.category)}
                  >
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
};
