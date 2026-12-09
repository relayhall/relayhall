import React, { useEffect, useId, useRef, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import { installDialogKeyboard } from '../ui/ScrollTable';
import './KnowledgeNoteEditor.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export const UNAVAILABLE_DOCUMENT_MESSAGE = 'a file you cannot open' as const;

export interface KnowledgeDocumentAttachmentData {
  status: 'readable' | 'unavailable';
  handle?: string | null;
  sourceId?: string | null;
  name?: string | null;
  mediaType?: string | null;
  byteLength?: number | null;
  message?: string | null;
}

export interface ResolvedDocumentPreview {
  sha256: string;
  handle: string;
  filename: string;
}

export async function resolveDocumentBySha256(input: {
  sourceId?: string | null;
  sha256: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; doc: ResolvedDocumentPreview } | { ok: false; message: string }> {
  const sourceSegment = input.sourceId && input.sourceId.trim()
    ? encodeURIComponent(input.sourceId.trim())
    : 'by-hash';
  try {
    const res = await authenticatedFetch(`${API}/knowledge-sources/${sourceSegment}/documents/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha256: input.sha256 }),
      signal: input.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success === false || typeof data.handle !== 'string' || !data.handle) {
      return { ok: false, message: UNAVAILABLE_DOCUMENT_MESSAGE };
    }
    return {
      ok: true,
      doc: {
        sha256: typeof data.sha256 === 'string' ? data.sha256 : input.sha256,
        handle: data.handle,
        filename: typeof data.original_filename === 'string' && data.original_filename.trim()
          ? data.original_filename
          : 'document',
      },
    };
  } catch {
    return { ok: false, message: UNAVAILABLE_DOCUMENT_MESSAGE };
  }
}

interface SearchHitRow {
  handle: string;
  title: string;
  snippet: string;
  sourceLabel: string;
  contentKind?: string;
}

export interface KnowledgeDocumentLinkDialogProps {
  title: string;
  subtitle?: string;
  onLinkHandle: (handle: string) => Promise<void>;
  onClose: () => void;
}

export const KnowledgeDocumentLinkDialog: React.FC<KnowledgeDocumentLinkDialogProps> = ({
  title,
  subtitle,
  onLinkHandle,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [manualHandle, setManualHandle] = useState('');
  const [hits, setHits] = useState<SearchHitRow[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const headingId = useId();
  const queryId = useId();
  const handleId = useId();

  useEffect(() => installDialogKeyboard(() => panelRef.current, () => onCloseRef.current()), []);

  const handleSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setError('Enter a search phrase to find a document.');
      return;
    }
    setError('');
    setSearching(true);
    try {
      const res = await authenticatedFetch(`${API}/knowledge-queries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocol_version: 2, q: trimmed, limitPerSource: 10 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.success === false) {
        setError(data?.message || data?.error || 'Could not search knowledge documents.');
        return;
      }
      const rows: SearchHitRow[] = [];
      const groups = Array.isArray(data.groups) ? data.groups : [];
      for (const group of groups) {
        const sourceLabel = String(group.sourceSlug || group.sourceId || 'Knowledge source');
        const results = Array.isArray(group.results) ? group.results : [];
        for (const item of results) {
          if (typeof item.handle === 'string' && item.handle) {
            rows.push({
              handle: item.handle,
              title: typeof item.title === 'string' && item.title ? item.title : 'Untitled document',
              snippet: typeof item.snippet === 'string' ? item.snippet : '',
              sourceLabel,
              contentKind: typeof item.contentKind === 'string' ? item.contentKind : undefined,
            });
          }
        }
      }
      setHits(rows);
      setSearched(true);
    } catch {
      setError('Could not search knowledge documents.');
    } finally {
      setSearching(false);
    }
  };

  const attachHandle = async (handle: string, key: string) => {
    const trimmed = handle.trim();
    if (!trimmed) {
      setError('Provide a sealed document handle.');
      return;
    }
    setError('');
    setLinkingKey(key);
    try {
      await onLinkHandle(trimmed);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : UNAVAILABLE_DOCUMENT_MESSAGE);
    } finally {
      setLinkingKey(null);
    }
  };

  return (
    <div
      className="knowledge-note-editor-scrim"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !linkingKey) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="knowledge-note-editor"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <div className="knowledge-note-editor-head">
          <div className="knowledge-note-editor-heading">
            <p className="knowledge-note-editor-eyebrow">Link knowledge document</p>
            <h2 id={headingId}>{title}</h2>
            {subtitle && <p className="knowledge-note-editor-hint">{subtitle}</p>}
          </div>
          <Button variant="secondary" size="compact" disabled={Boolean(linkingKey)} onClick={onClose}>
            Close
          </Button>
        </div>

        {error && (
          <div className="knowledge-note-editor-alert" role="alert">
            <p>{error}</p>
          </div>
        )}

        <form className="knowledge-note-editor-form" onSubmit={(e) => void handleSearch(e)} noValidate>
          <div className="knowledge-note-editor-field">
            <label htmlFor={queryId}>Search readable documents</label>
            <input
              id={queryId}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filename or content keywords"
              disabled={searching || Boolean(linkingKey)}
            />
          </div>
          <div className="knowledge-note-editor-actions">
            <Button variant="secondary" type="submit" size="compact" disabled={searching || Boolean(linkingKey)}>
              {searching ? 'Searching…' : 'Search'}
            </Button>
          </div>
        </form>

        {searched && (
          <div className="knowledge-note-editor-card" aria-label="Search results">
            {hits.length === 0 ? (
              <p className="knowledge-note-editor-hint">No readable documents matched.</p>
            ) : (
              <ul className="knowledge-note-editor-audience">
                {hits.map((hit, idx) => (
                  <li key={`${hit.handle}-${idx}`}>
                    <div>
                      <strong>{hit.title}</strong>{' '}
                      <span className="knowledge-note-editor-hint">({hit.sourceLabel}{hit.contentKind ? ` · ${hit.contentKind}` : ''})</span>
                      {hit.snippet && <p className="knowledge-note-editor-hint">{hit.snippet}</p>}
                    </div>
                    <Button
                      variant="primary"
                      size="compact"
                      disabled={Boolean(linkingKey)}
                      onClick={() => void attachHandle(hit.handle, `hit-${idx}`)}
                    >
                      {linkingKey === `hit-${idx}` ? 'Linking…' : 'Link document'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <form
          className="knowledge-note-editor-form"
          onSubmit={(e) => {
            e.preventDefault();
            void attachHandle(manualHandle, 'manual');
          }}
          noValidate
        >
          <div className="knowledge-note-editor-field">
            <label htmlFor={handleId}>Or paste a sealed document handle</label>
            <input
              id={handleId}
              type="text"
              value={manualHandle}
              onChange={(e) => setManualHandle(e.target.value)}
              placeholder="kh2...."
              disabled={Boolean(linkingKey)}
            />
          </div>
          <div className="knowledge-note-editor-actions">
            <Button variant="secondary" type="button" disabled={Boolean(linkingKey)} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={Boolean(linkingKey) || !manualHandle.trim()}>
              {linkingKey === 'manual' ? 'Linking…' : 'Attach handle'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};
