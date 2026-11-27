import { useEffect, useMemo, useRef, useState } from 'react';
import type { BlueprintDocument } from '../../types/blueprint';
import { Button } from '../Button';
import { FieldMarkAdornment } from './FieldMarkAdornment';
import { isPlaceholderString } from './blueprintMarks';
import {
  addReportToDocument,
  deleteReportFromDocument,
  existingDocumentKeys,
  isValidBlueprintSlug,
} from './blueprintToMapGraph';
import './BlueprintReportsEditor.css';

export interface BlueprintReportsEditorProps {
  document: BlueprintDocument;
  onChangeDocument: (next: BlueprintDocument) => void;
  readOnly?: boolean;
}

interface BlueprintReportCardProps {
  document: BlueprintDocument;
  report: Record<string, unknown>;
  index: number;
  linkableNodes: ReadonlyArray<{ key: string; label: string }>;
  readOnly: boolean;
  onChangeDocument: (next: BlueprintDocument) => void;
  onUpdateReport: (index: number, patch: Record<string, unknown>) => void;
}

function BlueprintReportCard({
  document,
  report,
  index,
  linkableNodes,
  readOnly,
  onChangeDocument,
  onUpdateReport,
}: BlueprintReportCardProps) {
  const reportKey = String(report.key ?? '');
  const title = String(report.title ?? '');
  const summary = typeof report.summary === 'string' ? report.summary : '';
  const content = String(report.content ?? '');
  const linkedTasks = Array.isArray(report.tasks) ? report.tasks.map(String) : [];
  const tags = Array.isArray(report.tags) ? report.tags.map(String).join(', ') : '';

  const lastCommittedKeyRef = useRef(reportKey);
  const [keyDraft, setKeyDraft] = useState(reportKey);
  const [keyError, setKeyError] = useState<string | null>(null);

  useEffect(() => {
    if (reportKey !== lastCommittedKeyRef.current) {
      lastCommittedKeyRef.current = reportKey;
      setKeyDraft(reportKey);
      setKeyError(null);
    }
  }, [reportKey]);

  const handleKeyChange = (rawNextKey: string) => {
    setKeyDraft(rawNextKey);
    const nextKey = rawNextKey.trim();
    if (!isValidBlueprintSlug(nextKey)) {
      setKeyError('Report key must be a lowercase kebab-case slug (1-64 chars).');
      return;
    }
    const used = existingDocumentKeys(document);
    if (nextKey !== reportKey && used.has(nextKey)) {
      setKeyError(`Key "${nextKey}" is already used in this Blueprint.`);
      return;
    }
    lastCommittedKeyRef.current = nextKey;
    setKeyError(null);
    onUpdateReport(index, { key: nextKey });
  };

  return (
    <article className="blueprint-report-card">
      <div className="blueprint-report-card-head">
        <strong>{title || reportKey || `Report ${index + 1}`}</strong>
        {!readOnly && (
          <Button
            variant="danger"
            size="compact"
            ariaLabel={`Remove report ${title || reportKey}`}
            onClick={() => onChangeDocument(deleteReportFromDocument(document, index))}
          >
            Remove report
          </Button>
        )}
      </div>

      <div className="blueprint-report-field">
        <label>
          Report key
          <input
            aria-label={`Report ${index + 1} key`}
            value={keyDraft}
            disabled={readOnly}
            onChange={event => handleKeyChange(event.target.value)}
          />
        </label>
        {keyError ? (
          <p className="blueprint-report-error" role="alert">{keyError}</p>
        ) : null}
      </div>

      <div className="blueprint-report-field">
        <label>
          Report title
          <input
            aria-label={`Report ${index + 1} title`}
            value={title}
            disabled={readOnly || isPlaceholderString(title)}
            onChange={event => onUpdateReport(index, { title: event.target.value })}
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['reports', index, 'title']}
          fieldLabel={`Report ${index + 1} title`}
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      <div className="blueprint-report-field">
        <label>
          Report summary
          <textarea
            aria-label={`Report ${index + 1} summary`}
            rows={2}
            value={summary}
            disabled={readOnly || isPlaceholderString(summary)}
            onChange={event => onUpdateReport(index, { summary: event.target.value })}
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['reports', index, 'summary']}
          fieldLabel={`Report ${index + 1} summary`}
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      <div className="blueprint-report-field">
        <label>
          Report content
          <textarea
            aria-label={`Report ${index + 1} content`}
            rows={3}
            value={content}
            disabled={readOnly || isPlaceholderString(content)}
            onChange={event => onUpdateReport(index, { content: event.target.value })}
          />
        </label>
        <FieldMarkAdornment
          document={document}
          path={['reports', index, 'content']}
          fieldLabel={`Report ${index + 1} content`}
          onChangeDocument={onChangeDocument}
          readOnly={readOnly}
        />
      </div>

      <div className="blueprint-report-field">
        <label>
          Report tags
          <input
            aria-label={`Report ${index + 1} tags`}
            value={tags}
            disabled={readOnly}
            placeholder="comma-separated tags"
            onChange={event =>
              onUpdateReport(index, {
                tags: event.target.value
                  .split(',')
                  .map(tag => tag.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
      </div>

      <fieldset className="blueprint-report-tasks">
        <legend>Linked tasks & gates</legend>
        {linkableNodes.length === 0 ? (
          <p className="blueprint-reports-empty">Add Tasks or Gates to link them to this Report.</p>
        ) : (
          <ul className="blueprint-builder-deps-list">
            {linkableNodes.map(node => {
              const checked = linkedTasks.includes(node.key);
              return (
                <li key={node.key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={readOnly}
                      onChange={event => {
                        const nextTasks = event.target.checked
                          ? [...new Set([...linkedTasks, node.key])]
                          : linkedTasks.filter(k => k !== node.key);
                        onUpdateReport(index, { tasks: nextTasks });
                      }}
                    />
                    <span>{node.label}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
    </article>
  );
}

export function BlueprintReportsEditor({
  document,
  onChangeDocument,
  readOnly = false,
}: BlueprintReportsEditorProps) {
  const reports = document.reports ?? [];

  const linkableNodes = useMemo(
    () => [
      ...(document.tasks ?? []).map(t => ({
        key: String(t.key ?? ''),
        label: `${String(t.title || t.key)} (${String(t.key)}) — Task`,
      })),
      ...(document.humanGates ?? []).map(g => ({
        key: String(g.key ?? ''),
        label: `${String(g.title || g.key)} (${String(g.key)}) — Gate`,
      })),
    ].filter(item => item.key),
    [document.tasks, document.humanGates],
  );

  const updateReport = (index: number, patch: Record<string, unknown>) => {
    const nextReports = reports.map((report, idx) =>
      idx === index ? { ...report, ...patch } : report,
    );
    onChangeDocument({ ...document, reports: nextReports });
  };

  return (
    <section className="blueprint-reports-editor" aria-label="Blueprint reports">
      <div className="blueprint-reports-head">
        <h3>Reports</h3>
        {!readOnly && (
          <Button
            variant="secondary"
            size="compact"
            disabled={reports.length >= 20}
            onClick={() => onChangeDocument(addReportToDocument(document).document)}
          >
            + Add report
          </Button>
        )}
      </div>

      {reports.length === 0 ? (
        <p className="blueprint-reports-empty">
          No Blueprint Reports yet. Add a Report to define structured outputs created at instantiation.
        </p>
      ) : (
        <div className="blueprint-reports-list">
          {reports.map((report, idx) => (
            <BlueprintReportCard
              key={idx}
              document={document}
              report={report}
              index={idx}
              linkableNodes={linkableNodes}
              readOnly={readOnly}
              onChangeDocument={onChangeDocument}
              onUpdateReport={updateReport}
            />
          ))}
        </div>
      )}
    </section>
  );
}
