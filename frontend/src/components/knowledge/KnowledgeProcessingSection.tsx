/**
 * RelayBrain processing card of a native source's estate Overview.
 *
 * Seeded from the Overview's statistics, then refreshed on their own (every 10 s while the queue
 * has work, every 60 s when idle) so the rest of the Overview does not reload. Between refreshes
 * the ETA counts down once a second.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle, Clock, Loader } from 'lucide-react';
import { formatDateTime } from '../../utils/dateFormat';
import { ScrollTable } from '../ui/ScrollTable';
import { formatCount, loadContentStatistics } from './knowledgeOverview';
import {
  PIPELINE_LABELS,
  categoryLabel,
  formatDuration,
  progressRatio,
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

export function KnowledgeProcessingSection({ sourceId, initial }: { sourceId: string; initial: ProcessingStatus }) {
  const [processing, setProcessing] = useState<ProcessingStatus>(initial);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const working = processing.available && processing.state === 'working';
  useEffect(() => {
    setProcessing(initial);
    setReceivedAt(Date.now());
  }, [initial]);

  useEffect(() => {
    let active = true;
    let timer: number;
    const schedule = (hasWork: boolean) => {
      timer = window.setTimeout(async () => {
        const result = await loadContentStatistics(sourceId);
        if (!active) return;
        if (result.ok) {
          const data = result.data;
          const next = data.audience === 'estate' && 'processing' in data ? data.processing : undefined;
          setProcessing(next ?? { available: false, reason: 'unavailable' });
          setReceivedAt(Date.now());
        } else if (result.reason === 'refused' || result.reason === 'not-found') {
          setProcessing({ available: false, reason: 'unavailable' });
        } else {
          setProcessing((current) => current.available ? { ...current, stale: true } : current);
        }
        schedule(hasWork);
      }, hasWork ? WORKING_REFRESH_MS : IDLE_REFRESH_MS);
    };
    schedule(working);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [sourceId, working, initial]);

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
    <div className="knowledge-processing-section">
      <ProcessingCard processing={processing} receivedAt={receivedAt} />
    </div>
  );
}
