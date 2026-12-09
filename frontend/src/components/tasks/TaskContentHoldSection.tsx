import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import type {
  ReadableConsentRecordView,
  TaskContentConsentResponse,
  TaskContentHold,
  TaskContentHoldRoleDetail,
} from '../../types/task';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

const ROLE_LABELS: Record<'implementer' | 'shepherd' | 'verifier', string> = {
  implementer: 'Implementer',
  shepherd: 'Shepherd',
  verifier: 'Verifier',
};

const FIELD_LABELS: Record<string, string> = {
  title: 'Title',
  description: 'Description',
  notes: 'Notes',
  subtasks: 'Subtasks',
  definitionOfDone: 'Definition of done',
  constraints: 'Constraints',
  links: 'Links',
  tags: 'Tags',
  personality: 'Personality',
  projectId: 'Project',
  phaseId: 'Phase',
};

async function parseJsonEnvelope(response: Response): Promise<Record<string, unknown>> {
  const raw = await response.text();
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { message: raw };
  }
}

function isEmptyFieldValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

function formatFieldValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(empty)';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function summarizeRoleChanges(role: TaskContentHoldRoleDetail): string {
  const connectorLabel = role.serviceName || role.serviceId;
  const fieldNames = role.differingFields.map(field => FIELD_LABELS[field] || field).join(', ');
  const editors = Array.from(
    new Set(
      role.changes
        .map(change => change.changedByHandle || change.changedByPrincipalId)
        .filter((value): value is string => Boolean(value)),
    ),
  );
  const parts = [`${ROLE_LABELS[role.role]} (${connectorLabel})`];
  if (fieldNames) parts.push(`changed: ${fieldNames}`);
  if (editors.length > 0) parts.push(`by ${editors.join(', ')}`);
  if (role.since) parts.push(`since ${formatDateTime(role.since)}`);
  return parts.join(' · ');
}

interface TaskContentHoldSectionProps {
  taskId: string;
  contentHold?: TaskContentHold;
  onFeedback?: (message: string) => void;
}

/**
 * CC-5 (5ef69aae §3.7, §5): Displays either the non-disclosing content-hold
 * notice (non-readers) or full Connector hold details + side-by-side diff,
 * Confirm, and Discard-old-text controls (Connector readers/owners).
 */
export function TaskContentHoldSection({ taskId, contentHold, onFeedback }: TaskContentHoldSectionProps) {
  const queryClient = useQueryClient();
  const [diffOpen, setDiffOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const roles = contentHold?.roles ?? [];
  const hasOwnerView = roles.length > 0;

  const consentQuery = useQuery<TaskContentConsentResponse>({
    queryKey: ['task-content-consent', taskId],
    enabled: hasOwnerView && diffOpen,
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/content-consent`);
      const data = await parseJsonEnvelope(response);
      if (!response.ok || data.success === false) {
        throw new Error(typeof data.message === 'string' ? data.message : 'Could not load content consent diff.');
      }
      return data as unknown as TaskContentConsentResponse;
    },
  });

  const confirmMutation = useMutation({
    mutationFn: async (payload: {
      role: 'implementer' | 'shepherd' | 'verifier';
      fields?: string[];
      consentDigests: Record<string, string>;
    }) => {
      setActionError(null);
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/content-confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonEnvelope(response);
      if (!response.ok || data.success === false) {
        const message = typeof data.message === 'string' ? data.message : 'Content confirmation failed.';
        const code = typeof data.code === 'string' ? data.code : undefined;
        throw Object.assign(new Error(message), { code });
      }
      return data;
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] }),
        queryClient.invalidateQueries({ queryKey: ['task-content-consent', taskId] }),
      ]);
      const scope = variables.fields?.length === 1
        ? (FIELD_LABELS[variables.fields[0]] || variables.fields[0])
        : 'all changed fields';
      onFeedback?.(`Confirmed ${scope} for ${ROLE_LABELS[variables.role]}.`);
    },
    onError: async (error: Error & { code?: string }) => {
      setActionError(error.message);
      if (error.code === 'CONTENT_CHANGED_SINCE_VIEW') {
        await Promise.all([
          consentQuery.refetch(),
          queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] }),
        ]);
      }
    },
  });

  const discardMutation = useMutation({
    mutationFn: async (payload: { role: 'implementer' | 'shepherd' | 'verifier'; field: string }) => {
      setActionError(null);
      const response = await authenticatedFetch(`${API_BASE_URL}/tasks/${encodeURIComponent(taskId)}/content-consent/discard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonEnvelope(response);
      if (!response.ok || data.success === false) {
        throw new Error(typeof data.message === 'string' ? data.message : 'Could not discard old kept text.');
      }
      return data;
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task-detail', taskId] }),
        queryClient.invalidateQueries({ queryKey: ['task-content-consent', taskId] }),
      ]);
      onFeedback?.(`Discarded old kept ${FIELD_LABELS[variables.field] || variables.field} text without confirming.`);
    },
    onError: (error: Error) => {
      setActionError(error.message);
    },
  });

  if (!contentHold || (!contentHold.held && contentHold.enforced === false)) {
    return null;
  }

  if (!contentHold.held && !contentHold.wouldHold && !hasOwnerView) {
    return null;
  }

  if (!hasOwnerView) {
    if (!contentHold.held) return null;
    return (
      <div className="task-detail-content-hold-banner" role="status" data-testid="task-content-hold-banner">
        <div className="task-detail-content-hold-summary">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>{contentHold.message || 'This Task is waiting for a confirmation.'}</span>
        </div>
      </div>
    );
  }

  const busy = confirmMutation.isPending || discardMutation.isPending;
  const bannerLead = contentHold.held
    ? 'Waiting for confirmation:'
    : 'Unconfirmed changes:';

  const records: ReadableConsentRecordView[] = consentQuery.data?.records ?? [];
  const reviewableRecords = records.filter(
    record => record.differingFields.length > 0 || Object.values(record.fields).some(field => field.keptTextCleared),
  );

  return (
    <>
      <div className="task-detail-content-hold-banner" role="status" data-testid="task-content-hold-banner">
        <div className="task-detail-content-hold-summary">
          <ShieldAlert size={16} aria-hidden="true" />
          <div className="task-detail-content-hold-text">
            <strong>{bannerLead}</strong>
            <ul className="task-detail-content-hold-list">
              {roles.map(role => (
                <li key={`${role.role}:${role.serviceId}`}>{summarizeRoleChanges(role)}</li>
              ))}
            </ul>
          </div>
        </div>
        <Button
          variant="secondary"
          size="compact"
          dataTestId="task-content-review-btn"
          onClick={() => setDiffOpen(open => !open)}
        >
          {diffOpen ? 'Hide changes' : 'Review changes & confirm'}
        </Button>
      </div>

      {diffOpen ? (
        <section
          className="task-detail-content-diff-panel"
          aria-label="Content confirmation diff"
          data-testid="task-content-diff-panel"
        >
          {consentQuery.isLoading ? (
            <p className="task-detail-content-diff-status">Loading unconfirmed changes…</p>
          ) : null}
          {consentQuery.error instanceof Error ? (
            <p className="task-detail-inline-error" role="alert">{consentQuery.error.message}</p>
          ) : null}
          {actionError ? (
            <p className="task-detail-inline-error" role="alert">{actionError}</p>
          ) : null}
          {!consentQuery.isLoading && !consentQuery.error && reviewableRecords.length === 0 ? (
            <p className="task-detail-content-diff-status">All sealed fields match their confirmed fingerprints.</p>
          ) : null}
          {reviewableRecords.map(record => {
            const fieldViews = Object.values(record.fields);
            const hasInitialBaselineOnly = fieldViews.length > 0 && fieldViews.every(
              view => view.consentedValue === null && !view.keptTextCleared,
            );
            const allDigests = Object.fromEntries(
              record.differingFields.map(fieldName => [fieldName, record.fields[fieldName]?.currentSha256 ?? '']),
            );
            if (hasInitialBaselineOnly) {
              return (
                <div
                  key={`${record.role}:${record.serviceId}`}
                  className="task-detail-content-diff-record"
                  data-testid={`task-content-initial-approval-${record.role}`}
                >
                  <div className="task-detail-content-diff-record-header">
                    <div>
                      <strong>{ROLE_LABELS[record.role]} · {record.serviceName || record.serviceId}</strong>
                      <span className="task-detail-content-diff-meta">
                        {`Selectability: ${record.selectability}`}
                        {record.since ? ` · Since ${formatDateTime(record.since)}` : ''}
                      </span>
                    </div>
                    <Button
                      variant="primary"
                      size="compact"
                      disabled={busy}
                      dataTestId={`task-content-confirm-all-${record.role}`}
                      onClick={() => confirmMutation.mutate({ role: record.role, consentDigests: allDigests })}
                    >
                      Approve current content for connector
                    </Button>
                  </div>
                  <p className="task-detail-content-initial-note">
                    Initial approval needed — no fields were changed; confirming approves current task content for this connector (nothing is edited or cleared)
                  </p>
                </div>
              );
            }

            const visibleFields = Array.from(
              new Set([
                ...record.differingFields,
                ...Object.entries(record.fields)
                  .filter(([, view]) => view.keptTextCleared)
                  .map(([fieldName]) => fieldName),
              ]),
            ).filter(fieldName => {
              const view = record.fields[fieldName];
              if (!view) return false;
              if (view.keptTextCleared) return true;
              return !(isEmptyFieldValue(view.consentedValue) && isEmptyFieldValue(view.currentValue));
            });

            return (
              <div key={`${record.role}:${record.serviceId}`} className="task-detail-content-diff-record">
                <div className="task-detail-content-diff-record-header">
                  <div>
                    <strong>{ROLE_LABELS[record.role]} · {record.serviceName || record.serviceId}</strong>
                    <span className="task-detail-content-diff-meta">
                      {`Selectability: ${record.selectability}`}
                      {record.since ? ` · Since ${formatDateTime(record.since)}` : ''}
                    </span>
                  </div>
                  {record.differingFields.length > 0 ? (
                    <Button
                      variant="primary"
                      size="compact"
                      disabled={busy}
                      dataTestId={`task-content-confirm-all-${record.role}`}
                      onClick={() => confirmMutation.mutate({ role: record.role, consentDigests: allDigests })}
                    >
                      Approve current content for connector
                    </Button>
                  ) : null}
                </div>
                {visibleFields.map(fieldName => {
                  const view = record.fields[fieldName];
                  if (!view) return null;
                  const editor = view.changedByHandle || view.changedByPrincipalId;
                  const changeMeta = view.differs
                    ? `${editor ? `Changed by ${editor}` : 'Changed'}${view.since ? ` · ${formatDateTime(view.since)}` : ''}`
                    : 'Confirmed';
                  return (
                    <div key={fieldName} className="task-detail-content-diff-field" data-testid={`task-content-diff-field-${fieldName}`}>
                      <div className="task-detail-content-diff-field-header">
                        <div>
                          <strong>{FIELD_LABELS[fieldName] || fieldName}</strong>
                          <span className="task-detail-content-diff-meta">{changeMeta}</span>
                        </div>
                        <div className="task-detail-content-diff-actions">
                          {view.differs && !view.keptTextCleared && view.consentedValue !== null ? (
                            <Button
                              variant="secondary"
                              size="compact"
                              disabled={busy}
                              dataTestId={`task-content-discard-${record.role}-${fieldName}`}
                              onClick={() => discardMutation.mutate({ role: record.role, field: fieldName })}
                            >
                              Discard old text
                            </Button>
                          ) : null}
                          {view.differs ? (
                            <Button
                              variant="secondary"
                              size="compact"
                              disabled={busy}
                              dataTestId={`task-content-confirm-${record.role}-${fieldName}`}
                              onClick={() =>
                                confirmMutation.mutate({
                                  role: record.role,
                                  fields: [fieldName],
                                  consentDigests: { [fieldName]: view.currentSha256 },
                                })
                              }
                            >
                              Confirm
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <div className="task-detail-content-diff-grid">
                        <div className="task-detail-content-diff-pane">
                          <span className="task-detail-content-diff-label">Previously approved</span>
                          {view.keptTextCleared ? (
                            <p className="task-detail-content-diff-cleared">
                              {`Old kept text discarded (${view.keptTextClearedReason || 'discard'}).`}
                            </p>
                          ) : (
                            <pre className="task-detail-content-diff-value">{formatFieldValue(view.consentedValue)}</pre>
                          )}
                        </div>
                        <div className="task-detail-content-diff-pane">
                          <span className="task-detail-content-diff-label">Current task content</span>
                          <pre className="task-detail-content-diff-value">{formatFieldValue(view.currentValue)}</pre>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </section>
      ) : null}
    </>
  );
}
