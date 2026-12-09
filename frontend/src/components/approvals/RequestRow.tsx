import React from 'react';
import { formatDateTime } from '../../utils/dateFormat';
import { BeforeAndAfter, changeTargetLabel } from './ChangeRequestDetail';
import { approvalKindLabel } from './approvals';
import { lapseWords, type MyRequestItem } from './myRequests';
import '../../pages/AccessManagerPage.css';
import './RequestRow.css';

/**
 * The request row parts shared by Approvals and My requests (cards aa3f2a58 /
 * 86bdd138, design v0.2 section 5, slice S2). Every sentence here is the
 * server's: who may decide (by role, never a person), whether this session may,
 * the collect window. Nothing on this page works authority out.
 */

/** The state chip. An approved row that still waits for its collect says so. */
export function RequestStateChip({ status, awaitingCollect = false }: { status: string; awaitingCollect?: boolean }) {
  return (
    <span className={`axm-status axm-status--${status}`}>
      {status === 'approved' && awaitingCollect ? 'approved · awaiting collect' : status}
    </span>
  );
}

export type CollectFacts = { required: boolean; expiresAt: string | null; collectedAt: string | null };

/** True while an approved row's collect is still open: required, not collected, and its window not yet closed. */
export function awaitingCollect(status: string, collect: CollectFacts | null, now = Date.now()): boolean {
  if (status !== 'approved' || !collect?.required || collect.collectedAt) return false;
  return !collect.expiresAt || Date.parse(collect.expiresAt) > now;
}

const when = (value: string) => <time dateTime={value}>{formatDateTime(value, value)}</time>;

/** "Collect by {time}" / "Collected {time}" / the closed window, for the kinds that are collected. */
export function CollectClock({ status, collect, now = Date.now() }: { status: string; collect: CollectFacts | null; now?: number }) {
  if (!collect?.required) return null;
  if (collect.collectedAt) return <span className="request-row-clock">Collected {when(collect.collectedAt)}</span>;
  if (collect.expiresAt) {
    if (status === 'approved' && Date.parse(collect.expiresAt) > now) {
      return <span className="request-row-clock request-row-clock--open">Collect by {when(collect.expiresAt)}</span>;
    }
    if (status === 'approved' || status === 'lapsed') {
      return <span className="request-row-clock">Not collected; the window closed {when(collect.expiresAt)}</span>;
    }
    return null;
  }
  return null;
}

/** Who may decide, by role, and — while pending — whether that is this session. */
export function DecidersLine({ rule, status, decidableByYou, yoursLabel = true }: { rule: string; status: string; decidableByYou: boolean; yoursLabel?: boolean }) {
  return (
    <div className="request-row-fact">
      Decided by: {rule}{' '}
      {status === 'pending' && (decidableByYou
        ? yoursLabel && <span className="request-row-yours">You can decide this</span>
        : <span className="request-row-others">Waiting on someone else</span>)}
    </div>
  );
}

const LAYER_LABELS: Record<string, string> = { connector: 'Connector', agent: 'Agent' };

function handleOf(principal: { principalId: string; handle: string | null }): string {
  return principal.handle ?? principal.principalId.slice(0, 8);
}

/** The kind's words: a change request reads by its target type. */
export function requestKindLabel(item: Pick<MyRequestItem, 'kind' | 'targetType'>): string {
  return item.kind === 'change' && item.targetType ? changeTargetLabel(item.targetType) : approvalKindLabel(item.kind);
}

/**
 * One request: chip · kind · summary · for whom · filed by (with its layer) ·
 * requested · lapses or the collect clock · deciders · actions, and an
 * expander with the field diff and the reasons. `mode="requester"` is My
 * requests: the row never carries decision controls; the host passes only
 * the requester's actions (withdraw, open, a link to Approvals).
 */
export function RequestRow({ item, mode, actions, now = Date.now() }: {
  item: MyRequestItem;
  mode: 'requester';
  actions?: React.ReactNode;
  now?: number;
}) {
  const filer = item.filedBy;
  const layer = LAYER_LABELS[filer.layer];
  const kindLabel = requestKindLabel(item);
  const hasDetail = item.fieldDiff.length > 0 || Boolean(item.reason);
  return (
    <li className="request-row" data-request-row={mode}>
      <div className="request-row-head">
        <RequestStateChip status={item.status} awaitingCollect={awaitingCollect(item.status, item.collect, now)} />
        <span className="request-row-kind">{kindLabel}</span>
        <strong className="request-row-summary">{item.summary}</strong>
        {item.forWhom && <span className="request-row-for">for {handleOf(item.forWhom)}</span>}
      </div>
      <div className="request-row-fact request-row-meta">
        <span>
          Filed by {handleOf(filer)}
          {layer && <span className={`request-row-layer request-row-layer--${filer.layer}`}>{layer}</span>}
          {filer.layer === 'agent' && filer.viaConnector && <> via {handleOf(filer.viaConnector)}</>}
        </span>
        <span>Requested {when(item.requestedAt)}</span>
        {item.status === 'pending' && item.lapsesAt && <span>Lapses {when(item.lapsesAt)}</span>}
        {item.decidedAt && item.status !== 'pending' && <span>Decided {when(item.decidedAt)}</span>}
        <CollectClock status={item.status} collect={item.collect} now={now} />
      </div>
      <DecidersLine rule={item.deciders.rule} status={item.status} decidableByYou={item.decidableByYou} yoursLabel={!item.openIn} />
      {mode === 'requester' && awaitingCollect(item.status, item.collect, now) && (
        <div className="request-row-fact request-row-next">
          Next step: Already approved — waiting on {handleOf(item.forWhom ?? filer)} to collect this credential.
        </div>
      )}
      {mode === 'requester' && item.status === 'pending' && (
        <div className="request-row-fact request-row-next">
          Next step: {item.decidableByYou
            ? 'Waiting on an approval decision — you can decide this in Approvals.'
            : 'Waiting on an approver to decide.'}
        </div>
      )}
      {item.statusReason && item.status === 'lapsed' && (
        <div className="request-row-fact">Lapsed: {lapseWords(item.statusReason)} <code>{item.statusReason}</code></div>
      )}
      {item.statusReason && item.status === 'denied' && <div className="request-row-fact">Denied: {item.statusReason}</div>}
      {actions && <div className="request-row-actions">{actions}</div>}
      {hasDetail && (
        <details className="request-row-more">
          <summary>Details</summary>
          {item.reason && (
            <div className="request-row-reason"><span className="request-row-label">Reason given: </span>{item.reason}</div>
          )}
          {item.fieldDiff.length > 0 && <BeforeAndAfter fields={item.fieldDiff} headingLevel={3} />}
        </details>
      )}
    </li>
  );
}
