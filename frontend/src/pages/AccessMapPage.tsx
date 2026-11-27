import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Network } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '../components/Button';
import { RequestStatus } from '../components/RequestStatus';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { authenticatedFetch } from '../utils/auth';
import {
  ALL_EDGE_KINDS,
  ACCESS_MAP_MAX_HOPS,
  MAP_FULL_BANNER,
  applyAccessMapPositions,
  applyNeighboursResponse,
  buildAccessMapLayoutInput,
  buildAccessMapSearchParams,
  createEmptyAccessMapState,
  defaultViewMode,
  foldBranch,
  parseAccessMapSearchParams,
  type AccessMapState,
  type AccessMapViewMode,
  type MapEdgeKind,
  type NeighboursApiResponse,
} from '../components/accessMap/accessMapModel';
import { KnowledgeGraphWorkerClient } from '../components/knowledge/knowledgeGraphWorkerClient';
import './AdministrationPages.css';
import './AccessMapPage.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

const VIEW_MODE_OPTIONS: Array<SegmentedOption<AccessMapViewMode>> = [
  { value: 'canvas', label: 'Canvas' },
  { value: 'list', label: 'List view' },
];

interface WhyVerdictDTO {
  action: string;
  allowed: boolean;
  bases: string[];
  nominatedBy: Array<{
    source: string;
    edgeId: string;
    fromNodeId: string;
    toNodeId: string;
    label: string;
  }>;
}

interface WhyApiResponse {
  success: boolean;
  verdicts: WhyVerdictDTO[];
  boardWide: {
    readableByEveryAuthenticatedPrincipal: boolean;
    administratorRoles: string[];
    rootSentinel: string;
  };
  semantics: string;
}

interface SimulateDeltaDTO {
  object: { type: string; id: string };
  action: string;
  before: boolean;
  after: boolean;
  outcome: 'new' | 'already_held' | 'none';
  basesAfter: string[];
}

interface SimulateApiResponse {
  success: boolean;
  group: { groupId: string; name: string };
  tier: 'use' | 'edit';
  candidate: { principalId: string | null; label: string; template: 'account' | 'standard' };
  deltas: SimulateDeltaDTO[];
  nextCursor: string | null;
  semantics: string;
}

function initialPreferredMode(): AccessMapViewMode {
  const reduced = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const width = typeof window !== 'undefined' ? window.innerWidth : 1280;
  return defaultViewMode(reduced, width);
}

export const AccessMapPage: React.FC = () => {
  const { me, scopes, loading, failed, reload } = useMyPrincipal();
  const [searchParams, setSearchParams] = useSearchParams();
  const parsedParams = useMemo(() => parseAccessMapSearchParams(searchParams.toString()), [searchParams]);

  const [viewMode, setViewMode] = useState<AccessMapViewMode>(() => parsedParams.view ?? initialPreferredMode());
  const [seedInput, setSeedInput] = useState<string>(() => parsedParams.centre ?? (me?.id ? `account:${me.id}` : ''));
  const [mapState, setMapState] = useState<AccessMapState>(() =>
    createEmptyAccessMapState(parsedParams.edges ?? ALL_EDGE_KINDS),
  );
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Why panel state
  const [whyTarget, setWhyTarget] = useState('');
  const [whyResult, setWhyResult] = useState<WhyApiResponse | null>(null);
  const [whyError, setWhyError] = useState<string | null>(null);

  // Simulate panel state (root login session only on Group tiles)
  const [simTier, setSimTier] = useState<'use' | 'edit'>('use');
  const [simCandidate, setSimCandidate] = useState('');
  const [simObject, setSimObject] = useState('');
  const [simResult, setSimResult] = useState<SimulateApiResponse | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const workerRef = useRef<KnowledgeGraphWorkerClient | null>(null);
  useEffect(() => {
    try {
      workerRef.current = new KnowledgeGraphWorkerClient();
    } catch {
      workerRef.current = null;
    }
    return () => {
      workerRef.current?.dispose();
      workerRef.current = null;
    };
  }, []);

  const isRootLoginSession = !loading && !failed && Boolean(scopes?.includes('root'));

  useEffect(() => {
    if (!seedInput && me?.id) {
      setSeedInput(`account:${me.id}`);
    }
  }, [me?.id, seedInput]);

  const searchStrRef = useRef(searchParams.toString());
  searchStrRef.current = searchParams.toString();
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;

  const syncUrl = useCallback(
    (nextState: AccessMapState, nextView: AccessMapViewMode) => {
      const open = [...nextState.nodes.values()]
        .filter((e) => e.expanded && e.node.id !== nextState.centreId)
        .map((e) => e.node.id);
      const nextSp = buildAccessMapSearchParams({
        centre: nextState.centreId,
        open,
        focus: nextState.focusId,
        edges: nextState.activeEdges,
        view: nextView,
      });
      if (nextSp.toString() !== searchStrRef.current) {
        setSearchParamsRef.current(nextSp, { replace: true });
      }
    },
    [],
  );

  const runLayout = useCallback(async (nextState: AccessMapState) => {
    if (!workerRef.current || nextState.nodes.size === 0) return;
    try {
      const input = buildAccessMapLayoutInput(nextState);
      const result = await workerRef.current.submit(input).result;
      setMapState((prev) => applyAccessMapPositions(prev, result.positions));
    } catch {
      // Layout worker is progressive enhancement; static ring coordinates remain usable.
    }
  }, []);

  const fetchNeighbours = useCallback(
    async (nodeId: string, cursor?: string | null, reset = false) => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({ node: nodeId, limit: '24', activeOnly: 'true' });
        if (mapState.activeEdges.size > 0 && mapState.activeEdges.size < ALL_EDGE_KINDS.length) {
          qs.set('edges', [...mapState.activeEdges].join(','));
        }
        if (cursor) qs.set('cursor', cursor);
        const res = await authenticatedFetch(`${API}/access-map/neighbours?${qs.toString()}`);
        const data = (await res.json()) as NeighboursApiResponse & { error?: string; message?: string };
        if (!res.ok || !data.success) {
          setErrorMsg(data.message || data.error || 'Could not load map neighbours');
          return;
        }
        setMapState((prev) => {
          const base = reset ? createEmptyAccessMapState(prev.activeEdges) : prev;
          const next = applyNeighboursResponse(base, data, Boolean(cursor));
          void runLayout(next);
          return next;
        });
      } catch {
        setErrorMsg('Failed to reach the Access Map service');
      } finally {
        setBusy(false);
      }
    },
    [mapState.activeEdges, runLayout],
  );

  useEffect(() => {
    if (!mapState.centreId) return;
    syncUrl(mapState, viewMode);
  }, [mapState, syncUrl, viewMode]);

  // Auto-load ?centre=... (or viewer's own Account) plus ?open=... and ?focus=... on initial mount
  const bootLoadedRef = useRef(false);
  useEffect(() => {
    if (bootLoadedRef.current || loading || failed) return;
    const initialSeed = parsedParams.centre ?? (me?.id ? `account:${me.id}` : null);
    if (!initialSeed) return;
    bootLoadedRef.current = true;
    setSeedInput((prev) => prev || initialSeed);
    const openToHydrate = parsedParams.open.filter((id) => id !== initialSeed);
    const focusToHydrate = parsedParams.focus;
    void (async () => {
      await fetchNeighbours(initialSeed, null, true);
      for (const openId of openToHydrate) {
        await fetchNeighbours(openId, null, false);
      }
      if (focusToHydrate) {
        setMapState((prev) => (prev.nodes.has(focusToHydrate) ? { ...prev, focusId: focusToHydrate } : prev));
      }
    })();
  }, [failed, fetchNeighbours, loading, me?.id, parsedParams.centre, parsedParams.focus, parsedParams.open]);

  const handleSeedSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = seedInput.trim();
    if (!trimmed) return;
    setWhyResult(null);
    setSimResult(null);
    void fetchNeighbours(trimmed, null, true);
  };

  const handleToggleEdgeFilter = (kind: MapEdgeKind) => {
    setMapState((prev) => {
      const nextEdges = new Set(prev.activeEdges);
      if (nextEdges.has(kind)) {
        if (nextEdges.size > 1) nextEdges.delete(kind);
      } else {
        nextEdges.add(kind);
      }
      return { ...prev, activeEdges: nextEdges };
    });
  };

  const handleViewChange = (next: AccessMapViewMode) => {
    setViewMode(next);
  };

  const handleFold = (nodeId: string) => {
    setMapState((prev) => foldBranch(prev, nodeId));
  };

  const handleFocus = (nodeId: string) => {
    setWhyResult(null);
    setWhyError(null);
    setSimResult(null);
    setSimError(null);
    setMapState((prev) => ({ ...prev, focusId: nodeId }));
  };

  const runWhy = async (principalId: string, objectId: string) => {
    setWhyError(null);
    try {
      const qs = new URLSearchParams({ principal: principalId, object: objectId });
      const res = await authenticatedFetch(`${API}/access-map/why?${qs.toString()}`);
      const data = (await res.json()) as WhyApiResponse & { message?: string; error?: string };
      if (!res.ok || !data.success) {
        setWhyError(data.message || data.error || 'Could not evaluate why');
        setWhyResult(null);
        return;
      }
      setWhyResult(data);
    } catch {
      setWhyError('Why request failed');
    }
  };

  const runSimulate = async (groupId: string, cursor?: string | null) => {
    setSimError(null);
    try {
      const qs = new URLSearchParams({ groupId, tier: simTier, limit: '24' });
      if (simCandidate.trim()) qs.set('candidateId', simCandidate.trim());
      if (simObject.trim()) qs.set('object', simObject.trim());
      if (cursor) qs.set('cursor', cursor);
      const res = await authenticatedFetch(`${API}/access-map/simulate?${qs.toString()}`);
      const data = (await res.json()) as SimulateApiResponse & { message?: string; error?: string };
      if (!res.ok || !data.success) {
        setSimError(data.message || data.error || 'Simulation failed');
        return;
      }
      setSimResult(data);
    } catch {
      setSimError('Simulation request failed');
    }
  };

  if (!loading && failed) {
    return (
      <RequestStatus
        loading={false}
        label="Checking authority…"
        error="Access map could not be loaded. Please try again."
        onRetry={reload}
      />
    );
  }

  const focusedEntry = mapState.focusId ? mapState.nodes.get(mapState.focusId) ?? null : null;
  const focusedNode = focusedEntry?.node ?? null;
  const visibleEdges = [...mapState.edges.values()].filter((e) => mapState.activeEdges.has(e.kind));
  const sortedNodes = [...mapState.nodes.values()].sort((a, b) => a.hop - b.hop || a.node.label.localeCompare(b.node.label));

  return (
    <div className="admin-page access-map-page">
      <header className="admin-page-header">
        <Network aria-hidden="true" />
        <h1>Access map</h1>
      </header>
      <p className="admin-page-intro">
        Active-only, read-only map of principals, groups, grants, compartments, and object authority.
      </p>

      <div className="access-map-toolbar">
        <form className="access-map-seed-form" onSubmit={handleSeedSubmit}>
          <div className="access-map-field" style={{ flex: '1 1 240px' }}>
            <label htmlFor="access-map-seed">Seed node (&lt;kind&gt;:&lt;id&gt;)</label>
            <input
              id="access-map-seed"
              type="text"
              value={seedInput}
              onChange={(e) => setSeedInput(e.target.value)}
              placeholder="account:<uuid>, group:<uuid>, task:<uuid>"
            />
          </div>
          <Button type="submit" disabled={busy}>
            {busy ? 'Loading…' : 'Open node'}
          </Button>
        </form>
        <SegmentedControl
          ariaLabel="View mode"
          options={VIEW_MODE_OPTIONS}
          value={viewMode}
          onChange={(next) => handleViewChange(next as AccessMapViewMode)}
        />
      </div>

      <div className="access-map-edge-filters" role="group" aria-label="Edge filters">
        {ALL_EDGE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="access-map-edge-chip"
            aria-pressed={mapState.activeEdges.has(kind)}
            onClick={() => handleToggleEdgeFilter(kind)}
          >
            {kind}
          </button>
        ))}
      </div>

      {mapState.fullReached && (
        <div className="access-map-banner" role="status">
          {MAP_FULL_BANNER}
        </div>
      )}
      {errorMsg && (
        <div className="admin-page-error" role="alert">
          {errorMsg}
        </div>
      )}

      <div className="access-map-workspace">
        {viewMode === 'canvas' ? (
          <section className="access-map-canvas-panel" aria-label="Permission map canvas">
            <svg className="access-map-svg" viewBox="0 0 880 520" role="img" aria-label="Permission map graph">
              {visibleEdges.map((edge) => {
                const from = mapState.nodes.get(edge.from);
                const to = mapState.nodes.get(edge.to);
                if (!from || !to) return null;
                return (
                  <g key={edge.id}>
                    <line
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke="var(--border-strong)"
                      strokeWidth={1.5}
                    />
                  </g>
                );
              })}
              {sortedNodes.map((entry) => {
                const selected = entry.node.id === mapState.focusId;
                return (
                  <g
                    key={entry.node.id}
                    transform={`translate(${entry.x}, ${entry.y})`}
                    onClick={() => handleFocus(entry.node.id)}
                    style={{ cursor: 'pointer' }}
                  >
                    <circle
                      r={entry.node.id === mapState.centreId ? 22 : 16}
                      fill={selected ? 'var(--accent-soft)' : 'var(--bg-elevated)'}
                      stroke={selected ? 'var(--accent-color)' : 'var(--border-strong)'}
                      strokeWidth={selected ? 2.5 : 1.5}
                    />
                    <text y={30} textAnchor="middle" fill="var(--text-primary)" fontSize="12">
                      {entry.node.label.slice(0, 26)}
                    </text>
                  </g>
                );
              })}
            </svg>
            {focusedEntry && (
              <div className="access-map-tree-actions" style={{ marginTop: '0.75rem' }}>
                {focusedEntry.hop < ACCESS_MAP_MAX_HOPS && (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void fetchNeighbours(focusedEntry.node.id)}
                  >
                    + Expand {focusedEntry.node.label}
                  </Button>
                )}
                {focusedEntry.nextCursor && (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void fetchNeighbours(focusedEntry.node.id, focusedEntry.nextCursor)}
                  >
                    +24 more
                  </Button>
                )}
                {focusedEntry.expanded && focusedEntry.node.id !== mapState.centreId && (
                  <Button type="button" onClick={() => handleFold(focusedEntry.node.id)}>
                    - Fold branch
                  </Button>
                )}
              </div>
            )}
          </section>
        ) : (
          <section className="access-map-tree-panel" aria-label="Accessible tree list view">
            {sortedNodes.length === 0 ? (
              <p>Enter a seed node above to explore active relationships.</p>
            ) : (
              <ul className="access-map-tree" role="tree" aria-label="Permission map nodes">
                {sortedNodes.map((entry) => {
                  const nodeEdges = visibleEdges.filter((e) => e.from === entry.node.id || e.to === entry.node.id);
                  return (
                    <li
                      key={entry.node.id}
                      role="treeitem"
                      aria-expanded={entry.expanded}
                      aria-selected={entry.node.id === mapState.focusId}
                      data-focused={entry.node.id === mapState.focusId ? 'true' : 'false'}
                      className="access-map-tree-item"
                    >
                      <div className="access-map-tree-row">
                        <button
                          type="button"
                          onClick={() => handleFocus(entry.node.id)}
                          style={{ background: 'none', border: 'none', color: 'inherit', textAlign: 'left', cursor: 'pointer', padding: 0 }}
                        >
                          <strong>[{entry.node.kind}] {entry.node.label}</strong>
                          <span style={{ marginLeft: '0.5rem', opacity: 0.75, fontSize: '0.75rem' }}>
                            hop {entry.hop}
                          </span>
                        </button>
                        <div className="access-map-tree-actions">
                          {entry.hop < ACCESS_MAP_MAX_HOPS && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              aria-label={`Expand ${entry.node.label}`}
                              onClick={() => void fetchNeighbours(entry.node.id)}
                            >
                              +
                            </button>
                          )}
                          {entry.nextCursor && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              onClick={() => void fetchNeighbours(entry.node.id, entry.nextCursor)}
                            >
                              Load more
                            </button>
                          )}
                          {entry.expanded && entry.node.id !== mapState.centreId && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              aria-label={`Fold ${entry.node.label}`}
                              onClick={() => handleFold(entry.node.id)}
                            >
                              -
                            </button>
                          )}
                        </div>
                      </div>
                      {nodeEdges.length > 0 && (
                        <ul style={{ marginTop: '0.4rem', paddingLeft: '1.25rem', fontSize: '0.8rem' }}>
                          {nodeEdges.map((edge) => (
                            <li key={edge.id}>
                              <code>{edge.kind}</code>: {edge.from} → {edge.to}
                              {edge.bases && edge.bases.length > 0 ? ` (${edge.bases.join(', ')})` : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                      {entry.labelOnlySubjects.length > 0 && (
                        <div className="access-map-label-chips" aria-label="Compartment subjects (label only)">
                          {entry.labelOnlySubjects.map((subj, idx) => (
                            <span key={`${entry.node.id}-subj-${idx}`} className="access-map-label-chip">
                              {subj.subjectKindLabel}: {subj.label} ({subj.operation})
                            </span>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        <aside className="access-map-details-panel" aria-label="Node details">
          {!focusedNode ? (
            <p>Select a node to inspect full details, explain access (`why`), or simulate group membership.</p>
          ) : (
            <>
              <h2>{focusedNode.label}</h2>
              <dl className="access-map-kv">
                <dt>ID</dt>
                <dd>{focusedNode.id}</dd>
                <dt>Kind</dt>
                <dd>{focusedNode.kind}</dd>
                <dt>Status</dt>
                <dd>{focusedNode.status}</dd>
                {Object.entries(focusedNode.attrs).map(([k, v]) => (
                  <React.Fragment key={k}>
                    <dt>{k}</dt>
                    <dd>{typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}</dd>
                  </React.Fragment>
                ))}
              </dl>

              {focusedEntry && focusedEntry.labelOnlySubjects.length > 0 && (
                <div className="access-map-subpanel">
                  <h3>Compartment subjects</h3>
                  <div className="access-map-label-chips">
                    {focusedEntry.labelOnlySubjects.map((subj, idx) => (
                      <span key={`detail-subj-${idx}`} className="access-map-label-chip">
                        {subj.subjectKindLabel}: {subj.label} ({subj.operation})
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {(focusedNode.kind === 'account' || focusedNode.kind === 'connector' || focusedNode.kind === 'agent') && (
                <div className="access-map-subpanel">
                  <h3>Why can this principal reach…?</h3>
                  <div className="access-map-field">
                    <label htmlFor="why-object-input">Object (&lt;type&gt;:&lt;uuid&gt;)</label>
                    <input
                      id="why-object-input"
                      type="text"
                      value={whyTarget}
                      onChange={(e) => setWhyTarget(e.target.value)}
                      placeholder="task:<uuid>"
                    />
                  </div>
                  <div style={{ marginTop: '0.5rem' }}>
                    <Button
                      type="button"
                      onClick={() => void runWhy(focusedNode.id.split(':')[1], whyTarget.trim())}
                    >
                      Explain why
                    </Button>
                  </div>
                  {whyError && <p role="alert">{whyError}</p>}
                  {whyResult && (
                    <div style={{ marginTop: '0.5rem', fontSize: '0.8rem' }}>
                      {whyResult.verdicts.length === 0 ? (
                        <p>No permitted actions.</p>
                      ) : (
                        <ul>
                          {whyResult.verdicts.map((v) => (
                            <li key={v.action}>
                              <strong>{v.action}</strong>: {v.bases.join(', ')}
                              {v.nominatedBy.length > 0 && (
                                <ul>
                                  {v.nominatedBy.map((n) => (
                                    <li key={n.edgeId}>nominated by: {n.label} ({n.edgeId})</li>
                                  ))}
                                </ul>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {isRootLoginSession && focusedNode.kind === 'group' && (
                <div className="access-map-subpanel">
                  <h3>Simulate new member</h3>
                  <div className="access-map-field">
                    <label htmlFor="sim-tier">Tier</label>
                    <select id="sim-tier" value={simTier} onChange={(e) => setSimTier(e.target.value as 'use' | 'edit')}>
                      <option value="use">use (member)</option>
                      <option value="edit">edit (manager)</option>
                    </select>
                  </div>
                  <div className="access-map-field" style={{ marginTop: '0.4rem' }}>
                    <label htmlFor="sim-candidate">Candidate Account UUID (optional)</label>
                    <input
                      id="sim-candidate"
                      type="text"
                      value={simCandidate}
                      onChange={(e) => setSimCandidate(e.target.value)}
                      placeholder="Blank standard template if omitted"
                    />
                  </div>
                  <div className="access-map-field" style={{ marginTop: '0.4rem' }}>
                    <label htmlFor="sim-object">Object filter (&lt;type&gt;:&lt;uuid&gt;, optional)</label>
                    <input
                      id="sim-object"
                      type="text"
                      value={simObject}
                      onChange={(e) => setSimObject(e.target.value)}
                      placeholder="All nominated objects (24/page)"
                    />
                  </div>
                  <div style={{ marginTop: '0.5rem' }}>
                    <Button type="button" onClick={() => void runSimulate(focusedNode.id.split(':')[1])}>
                      Run simulation
                    </Button>
                  </div>
                  {simError && <p role="alert">{simError}</p>}
                  {simResult && (
                    <div style={{ marginTop: '0.5rem', fontSize: '0.8rem' }}>
                      <p>
                        Candidate: <strong>{simResult.candidate.label}</strong> ({simResult.tier})
                      </p>
                      <ul>
                        {simResult.deltas
                          .filter((d) => d.outcome !== 'none')
                          .map((d) => (
                            <li key={`${d.object.type}:${d.object.id}:${d.action}`}>
                              [{d.outcome}] {d.object.type}:{d.object.id} — {d.action} ({d.basesAfter.join(', ')})
                            </li>
                          ))}
                      </ul>
                      {simResult.nextCursor && (
                        <Button
                          type="button"
                          onClick={() => void runSimulate(focusedNode.id.split(':')[1], simResult.nextCursor)}
                        >
                          Load more (24)
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
};

export default AccessMapPage;
