/**
 * RelayBrain "Processing" and "Processed items" cards of a native source's estate Overview.
 *
 * Seeded from the Overview's statistics, then refreshed on their own (every 10 s while the queue
 * has work, every 60 s when idle) so the rest of the Overview does not reload. Between refreshes
 * the ETA counts down once a second.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle, Clock, ListChecks, Loader } from 'lucide-react';
import { formatDateTime } from '../../utils/dateFormat';
import { ScrollTable } from '../ui/ScrollTable';
import { formatCount, loadContentStatistics } from './knowledgeOverview';
import {
  KIND_LABELS,
  PIPELINE_LABELS,
  categoryLabel,
  formatDuration,
  itemSearchState,
  loadBoardTitles,
  progressRatio,
  type ProcessingItem,
  type ProcessingStatus,
} from './knowledgeProcessing';
import './KnowledgeProcessingSection.css';

const WORKING_REFRESH_MS = 10_000;
const IDLE_REFRESH_MS = 60_000;

type AvailableProcessing = Extract<ProcessingStatus, { available: true }>;

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function ProcessingCard({ processing, receivedAt }: { processing: AvailableProcessing; receivedAt: number }) {
  const working = processing.state === 'working';
  const now = useNow(working);
  const remaining = Math.max(0, processing.etaSeconds - (now - receivedAt) / 1000);
  const ratio = progressRatio(processing);
  const percent = Math.round(ratio * 100);
  const finishedLastHour = processing.pipelines.reduce((sum, p) => sum + p.completedLastHour, 0);
  const failed = processing.pipelines.reduce((sum, p) => sum + p.failed, 0);

  let headline: string;
  if (processing.stale) headline = 'Status not updated recently';
  else if (!working) headline = 'Queue empty, nothing running';
  else headline = `${formatCount(processing.pending)} ${processing.pending === 1 ? 'item' : 'items'} in the queue`;

  let eta: string;
  if (!working) eta = 'Nothing to wait for';
  else if (remaining > 0) eta = `About ${formatDuration(remaining)} left`;
  else eta = 'Finishing';

  return (
    <section className="knowledge-overview-card knowledge-processing-card" aria-labelledby="ko-processing">
      <div className="knowledge-overview-card-head">
        {working ? (
          <Loader size={16} className="knowledge-overview-card-icon knowledge-processing-spin" aria-hidden="true" />
        ) : (
          <CheckCircle size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
        )}
        <h3 id="ko-processing" className="knowledge-overview-card-title">Processing</h3>
      </div>
      <div className="knowledge-processing-summary">
        <span
          className={`knowledge-overview-pill ${processing.stale ? 'knowledge-overview-pill--warn' : working
            ? 'knowledge-processing-pill--working' : 'knowledge-overview-pill--ok'}`}
          role="status"
        >
          {processing.stale ? (
            <AlertTriangle size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
          ) : working ? (
            <Loader size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
          ) : (
            <CheckCircle size={16} className="knowledge-overview-pill-icon" aria-hidden="true" />
          )}
          <span>{processing.stale ? 'Stale' : working ? 'Working' : 'Idle'}</span>
        </span>
        <span className="knowledge-processing-headline">{headline}</span>
        <span className="knowledge-processing-eta">
          <Clock size={16} aria-hidden="true" /> {eta}
        </span>
      </div>
      <div
        className="knowledge-processing-bar"
        role="progressbar"
        aria-label="Processing progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={working ? `${percent}% of the current work done` : 'Queue empty'}
      >
        <div
          className={`knowledge-processing-bar-fill${working ? ' knowledge-processing-bar-fill--working' : ''}`}
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="knowledge-overview-card-note">
        {working
          ? `${formatCount(finishedLastHour)} finished in the last hour, ${formatCount(processing.pending)} to go.`
          : `${formatCount(finishedLastHour)} finished in the last hour.`}
        {failed > 0 ? ` ${formatCount(failed)} failed for good and need attention.` : ''}
        {processing.stale ? ` Last update ${formatDateTime(processing.updatedAt)}: the ingest worker may be stopped.` : ''}
      </p>
      <ScrollTable caption="Processing by pipeline">
        <table className="knowledge-overview-table" aria-label="Processing by pipeline">
          <thead>
            <tr>
              <th scope="col">Pipeline</th>
              <th scope="col" className="knowledge-overview-table-num">Queued</th>
              <th scope="col" className="knowledge-overview-table-num">Running</th>
              <th scope="col" className="knowledge-overview-table-num">Retrying</th>
              <th scope="col" className="knowledge-overview-table-num">Failed</th>
              <th scope="col" className="knowledge-overview-table-num">Last hour</th>
              <th scope="col" className="knowledge-overview-table-num">Per item</th>
              <th scope="col" className="knowledge-overview-table-num">ETA</th>
            </tr>
          </thead>
          <tbody>
            {processing.pipelines.map((p) => (
              <tr key={p.name}>
                <th scope="row">{PIPELINE_LABELS[p.name]}</th>
                <td className="knowledge-overview-table-num">{formatCount(p.queued)}</td>
                <td className="knowledge-overview-table-num">{formatCount(p.running)}</td>
                <td className="knowledge-overview-table-num">{formatCount(p.retrying)}</td>
                <td className="knowledge-overview-table-num">{formatCount(p.failed)}</td>
                <td className="knowledge-overview-table-num">{formatCount(p.completedLastHour)}</td>
                <td className="knowledge-overview-table-num">{formatDuration(p.secondsPerItem)}</td>
                <td className="knowledge-overview-table-num">
                  {p.queued + p.running + p.retrying > 0 ? formatDuration(p.etaSeconds) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
      <ScrollTable caption="Contents by category">
        <table className="knowledge-overview-table" aria-label="Contents by category">
          <thead>
            <tr>
              <th scope="col">Category</th>
              <th scope="col" className="knowledge-overview-table-num">Items</th>
              <th scope="col" className="knowledge-overview-table-num">Chunks</th>
              <th scope="col" className="knowledge-overview-table-num">Vectors</th>
            </tr>
          </thead>
          <tbody>
            {processing.inventory.byCategory.map((c) => (
              <tr key={c.category}>
                <th scope="row">{categoryLabel(c.category)}</th>
                <td className="knowledge-overview-table-num">{formatCount(c.items)}</td>
                <td className="knowledge-overview-table-num">{formatCount(c.chunks)}</td>
                <td className="knowledge-overview-table-num">{formatCount(c.vectors)}</td>
              </tr>
            ))}
            <tr className="knowledge-processing-total">
              <th scope="row">Total</th>
              <td className="knowledge-overview-table-num">{formatCount(processing.inventory.items)}</td>
              <td className="knowledge-overview-table-num">{formatCount(processing.inventory.chunks)}</td>
              <td className="knowledge-overview-table-num">{formatCount(processing.inventory.vectors)}</td>
            </tr>
          </tbody>
        </table>
      </ScrollTable>
    </section>
  );
}

const SEARCH_STATE_LABELS = { searchable: 'Searchable', keyword: 'Keyword only', empty: 'No text' } as const;

function itemLink(item: ProcessingItem): string | null {
  if (item.kind === 'report') return `/reports/${item.id}`;
  if (item.kind === 'task') return `/tasks/${item.id}`;
  return null;
}

function ProcessedItemsCard({ processing }: { processing: AvailableProcessing }) {
  const [titles, setTitles] = useState<Map<string, string>>(new Map());
  const [kind, setKind] = useState<'all' | ProcessingItem['kind']>('all');
  const [query, setQuery] = useState('');
  const hasBoardItems = processing.items.some((i) => i.kind === 'report' || i.kind === 'task');
  const boardIds = processing.items.filter((i) => i.kind === 'report' || i.kind === 'task').map((i) => i.id).join(',');

  useEffect(() => {
    if (!hasBoardItems) return undefined;
    let live = true;
    void loadBoardTitles().then((loaded) => { if (live) setTitles(loaded); });
    return () => { live = false; };
  }, [hasBoardItems, boardIds]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return processing.items
      .filter((i) => kind === 'all' || i.kind === kind)
      .map((i) => ({ item: i, title: titles.get(i.id) ?? null }))
      .filter(({ item, title }) => !needle || (title ?? '').toLowerCase().includes(needle) || item.id.startsWith(needle));
  }, [processing.items, kind, query, titles]);

  return (
    <section className="knowledge-overview-card knowledge-processing-items" aria-labelledby="ko-processed-items">
      <div className="knowledge-overview-card-head">
        <ListChecks size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
        <h3 id="ko-processed-items" className="knowledge-overview-card-title">Processed items</h3>
      </div>
      <div className="knowledge-processing-filters">
        <label className="knowledge-processing-filter">
          <span>Type</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="all">All types</option>
            {(Object.keys(KIND_LABELS) as Array<ProcessingItem['kind']>).map((k) => (
              <option key={k} value={k}>{KIND_LABELS[k]}</option>
            ))}
          </select>
        </label>
        <label className="knowledge-processing-filter knowledge-processing-filter--grow">
          <span>Filter</span>
          <input
            type="search"
            value={query}
            placeholder="Title or id"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      {rows.length === 0 ? (
        <p className="knowledge-overview-card-note">No processed items match.</p>
      ) : (
        <ScrollTable caption="Processed items">
          <table className="knowledge-overview-table" aria-label="Processed items">
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">Type</th>
                <th scope="col">Search</th>
                <th scope="col" className="knowledge-overview-table-num">Chunks</th>
                <th scope="col" className="knowledge-overview-table-num">Version</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ item, title }) => {
                const link = itemLink(item);
                const state = itemSearchState(item);
                const label = title ?? `${KIND_LABELS[item.kind]} ${item.id.slice(0, 8)}`;
                return (
                  <tr key={`${item.kind}:${item.id}`}>
                    <th scope="row">
                      {link && title ? <Link to={link}>{label}</Link> : <span className="knowledge-processing-untitled">{label}</span>}
                    </th>
                    <td>{KIND_LABELS[item.kind]}</td>
                    <td>
                      <span className={`knowledge-processing-state knowledge-processing-state--${state}`}>
                        {SEARCH_STATE_LABELS[state]}
                      </span>
                    </td>
                    <td className="knowledge-overview-table-num">{`${formatCount(item.vectors)} / ${formatCount(item.chunks)}`}</td>
                    <td className="knowledge-overview-table-num">{formatCount(item.version)}</td>
                    <td>{item.updatedAt ? formatDateTime(item.updatedAt) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollTable>
      )}
      <p className="knowledge-overview-card-note">
        {processing.itemsTruncated ? `The newest ${formatCount(processing.items.length)} of ${formatCount(processing.inventory.items)} items. ` : ''}
        Reports and Tasks show their titles when you can read them here. Notes and documents are listed by id; open them
        from Notes or Search.
      </p>
    </section>
  );
}

export function KnowledgeProcessingSection({ sourceId, initial }: { sourceId: string; initial: ProcessingStatus }) {
  const [processing, setProcessing] = useState<ProcessingStatus>(initial);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const working = processing.available && processing.state === 'working';
  const liveRef = useRef(true);

  useEffect(() => {
    setProcessing(initial);
    setReceivedAt(Date.now());
  }, [initial]);

  useEffect(() => {
    liveRef.current = true;
    const timer = window.setTimeout(() => {
      void loadContentStatistics(sourceId).then((res) => {
        if (!liveRef.current || !res.ok) return;
        const data = res.data as { processing?: ProcessingStatus };
        if (data.processing) {
          setProcessing(data.processing);
          setReceivedAt(Date.now());
        }
      });
    }, working ? WORKING_REFRESH_MS : IDLE_REFRESH_MS);
    return () => {
      liveRef.current = false;
      window.clearTimeout(timer);
    };
  }, [sourceId, working, receivedAt]);

  if (!processing.available) {
    return (
      <section className="knowledge-overview-card" aria-labelledby="ko-processing">
        <div className="knowledge-overview-card-head">
          <AlertTriangle size={16} className="knowledge-overview-card-icon" aria-hidden="true" />
          <h3 id="ko-processing" className="knowledge-overview-card-title">Processing</h3>
        </div>
        <p className="knowledge-overview-card-note">
          {processing.reason === 'missing'
            ? 'The ingest worker has not reported its queue yet.'
            : 'Processing status is unavailable for this source.'}
        </p>
      </section>
    );
  }
  return (
    <div className="knowledge-processing-grid">
      <ProcessingCard processing={processing} receivedAt={receivedAt} />
      <ProcessedItemsCard processing={processing} />
    </div>
  );
}
