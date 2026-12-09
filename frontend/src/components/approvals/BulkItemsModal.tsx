import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { computeBulkAfterState, downloadBulkItemsCsv, fetchBulkItems, formatBulkStateSummary, type BulkItemRecord } from './approvals';
import './ChangeRequests.css';
import { ScrollTable } from '../ui/ScrollTable';

const FILTER_OPTIONS = [
  { value: 'all', label: 'All items' },
  { value: 'actionable', label: 'Actionable' },
  { value: 'applied', label: 'Applied' },
  { value: 'skipped', label: 'Skipped' },
  { value: 'failed', label: 'Failed or cancelled' },
] as const;

export function BulkItemsModal({
  approvalId,
  open,
  onClose,
  requested,
  labelOf,
}: {
  approvalId: string;
  open: boolean;
  onClose: () => void;
  requested?: Record<string, unknown>;
  labelOf?: (principalId: string) => string;
}) {
  const headingId = useId();
  const filterId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<string>('all');
  const [items, setItems] = useState<BulkItemRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [totalSnapshotCount, setTotalSnapshotCount] = useState(0);
  const [visibleMatchingCount, setVisibleMatchingCount] = useState(0);
  const [omittedUnreadableCount, setOmittedUnreadableCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const loadPage = useCallback(async (cursor: number | undefined, replace: boolean, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const page = await fetchBulkItems(approvalId, { cursor, limit: 50, filter }, signal);
      setItems((prev) => (replace ? page.items : [...prev, ...page.items]));
      setNextCursor(page.nextCursor);
      setTotalSnapshotCount(page.totalSnapshotCount);
      setVisibleMatchingCount(page.visibleMatchingCount);
      setOmittedUnreadableCount(page.omittedUnreadableCount);
    } catch (caught) {
      if ((caught as Error)?.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Failed to load bulk items');
    } finally {
      setLoading(false);
    }
  }, [approvalId, filter]);

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
    const controller = new AbortController();
    void loadPage(undefined, true, controller.signal);
    return () => controller.abort();
  }, [open, loadPage]);

  const handleExportCsv = async () => {
    setExportNotice(null);
    try {
      const { csv, omittedUnreadableCount: omitted } = await downloadBulkItemsCsv(approvalId, filter);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `bulk-items-${approvalId.slice(0, 8)}-${filter}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      if (omitted > 0) {
        setExportNotice(`Exported CSV (${omitted} unreadable item${omitted === 1 ? '' : 's'} omitted).`);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to export CSV');
    }
  };

  if (!open) return null;

  return createPortal(
    <div className="change-request-scrim" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div
        className="change-request-dialog bulk-items-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="change-request-dialog-head">
          <h2 id={headingId}>Bulk items ({visibleMatchingCount} visible of {totalSnapshotCount} total)</h2>
          <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close bulk items inspector" onClick={onClose} />
        </div>

        <div className="bulk-items-toolbar">
          <div className="form-group">
            <label htmlFor={filterId}>Status filter</label>
            <Select id={filterId} value={filter} onChange={(event) => setFilter(event.target.value)}>
              {FILTER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </Select>
          </div>
          <Button variant="secondary" size="compact" icon={<Download size={16} />} onClick={() => void handleExportCsv()}>
            Download CSV
          </Button>
        </div>

        {omittedUnreadableCount > 0 && (
          <p className="bulk-change-banner" role="note">
            {omittedUnreadableCount} matching item{omittedUnreadableCount === 1 ? '' : 's'} omitted (no read access).
          </p>
        )}
        {exportNotice && <p className="change-request-muted" role="status">{exportNotice}</p>}
        {error && <p className="bulk-change-alert" role="alert">{error}</p>}

        <ScrollTable caption="Bulk change items">
          <table className="change-request-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Object</th>
                <th scope="col">Eligibility</th>
                <th scope="col">Apply status</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
                <th scope="col">Note / Error</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && !loading && (
                <tr>
                  <td colSpan={7} className="change-request-muted">No matching readable items in this view.</td>
                </tr>
              )}
              {items.map((item) => {
                const afterState = computeBulkAfterState(item.beforeState, requested, item.filingEligibility);
                return (
                  <tr key={item.ordinal}>
                    <td>{item.ordinal + 1}</td>
                    <td>
                      <div>{item.title || item.objectId}</div>
                      <small className="change-request-muted">{item.objectType} · {item.objectId.slice(0, 8)}</small>
                    </td>
                    <td>{item.filingEligibility}{item.filingCode ? ` (${item.filingCode})` : ''}</td>
                    <td>{item.applyStatus}</td>
                    <td><code>{formatBulkStateSummary(item.beforeState, labelOf)}</code></td>
                    <td><code>{afterState ? formatBulkStateSummary(afterState, labelOf) : 'Unchanged (skipped)'}</code></td>
                    <td>{item.errorCode ? `${item.errorCode}${item.errorDetail ? `: ${item.errorDetail}` : ''}` : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollTable>

        <div className="change-request-actions">
          {nextCursor !== null && (
            <Button variant="secondary" size="compact" disabled={loading} onClick={() => void loadPage(nextCursor, false)}>
              {loading ? 'Loading…' : 'Load more'}
            </Button>
          )}
          <Button variant="secondary" size="compact" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
