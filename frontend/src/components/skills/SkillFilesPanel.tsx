import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileCode,
  FileText,
  Folder,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  SkillAttachedFileSpec,
  SkillVersion,
  SkillVersionFileEntry,
} from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import { Button } from '../Button';
import './SkillFilesPanel.css';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_FILES_PER_VERSION = 32;
const MAX_SKILL_TOTAL_FILE_BYTES = 8 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function isPreviewableTextMime(mime: string): boolean {
  const lower = mime.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower === 'application/javascript' ||
    lower === 'application/json' ||
    lower === 'application/yaml' ||
    lower === 'application/toml'
  );
}

function splitFolderAndName(relPath: string): { folder: string; name: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx < 0) return { folder: '', name: relPath };
  return { folder: relPath.slice(0, idx), name: relPath.slice(idx + 1) };
}

function sanitizeBasename(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  const base = idx < 0 ? relPath : relPath.slice(idx + 1);
  return base.replace(/[^A-Za-z0-9._-]/g, '_') || 'file';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildVerifyCommand(
  skillId: string,
  versionNumber: number,
  entry: SkillVersionFileEntry,
): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://relayhall.example';
  const rawUrl = `${origin}${API_BASE_URL}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(String(versionNumber))}/files/raw?path=${encodeURIComponent(entry.path)}`;
  const target = sanitizeBasename(entry.path);
  if (entry.path.toLowerCase().endsWith('.ps1')) {
    return `Invoke-WebRequest -Headers @{ Authorization = "Bearer $env:RH_TOKEN" } -Uri "${rawUrl}" -OutFile "${target}"; if ((Get-FileHash "${target}" -Algorithm SHA256).Hash.ToLower() -ne "${entry.sha256}") { Remove-Item "${target}"; throw "SHA-256 mismatch" }`;
  }
  const chmodPart = entry.executable ? ` && chmod +x "${target}"` : '';
  return `curl -fsSL -H "Authorization: Bearer $RH_TOKEN" "${rawUrl}" -o "${target}" && printf "%s  %s\\n" "${entry.sha256}" "${target}" | sha256sum -c -${chmodPart}`;
}

export type ManifestDiffKind = 'added' | 'modified' | 'removed' | 'unchanged';

export interface ManifestDiffSummary {
  added: number;
  modified: number;
  removed: number;
  byPath: Map<string, { kind: ManifestDiffKind; execChanged?: boolean }>;
  removedEntries: SkillVersionFileEntry[];
}

export function diffSkillFileManifests(
  current: readonly SkillVersionFileEntry[],
  previous: readonly SkillVersionFileEntry[],
): ManifestDiffSummary {
  const prevByPath = new Map(previous.map((f) => [f.path, f]));
  const currByPath = new Map(current.map((f) => [f.path, f]));
  const byPath = new Map<string, { kind: ManifestDiffKind; execChanged?: boolean }>();
  let added = 0;
  let modified = 0;
  let removed = 0;
  for (const f of current) {
    const prev = prevByPath.get(f.path);
    if (!prev) {
      byPath.set(f.path, { kind: 'added' });
      added += 1;
    } else if (prev.sha256 !== f.sha256 || prev.executable !== f.executable) {
      byPath.set(f.path, { kind: 'modified', execChanged: prev.executable !== f.executable });
      modified += 1;
    } else {
      byPath.set(f.path, { kind: 'unchanged' });
    }
  }
  const removedEntries: SkillVersionFileEntry[] = [];
  for (const prev of previous) {
    if (!currByPath.has(prev.path)) {
      removed += 1;
      removedEntries.push(prev);
    }
  }
  return { added, modified, removed, byPath, removedEntries };
}

export interface SkillFilesPanelProps {
  skillId: string;
  version: SkillVersion;
  compareWith?: SkillVersion | null;
}

/**
 * Folder-grouped bundle explorer for an immutable Skill Version (`E1514`).
 * Hidden cleanly in read views when a Version has zero attached files so
 * single-`SKILL.md` Skills stay unchanged.
 */
export const SkillFilesPanel: React.FC<SkillFilesPanelProps> = ({
  skillId,
  version,
  compareWith = null,
}) => {
  const files = version.files ?? [];
  const fileCount = version.file_count ?? files.length;
  const [previews, setPreviews] = useState<Record<string, { loading?: boolean; text?: string; error?: string }>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const diff = useMemo(() => {
    if (!compareWith || !compareWith.files) return null;
    return diffSkillFileManifests(files, compareWith.files);
  }, [files, compareWith]);

  const groupedFolders = useMemo(() => {
    const map = new Map<string, SkillVersionFileEntry[]>();
    for (const f of files) {
      const { folder } = splitFolderAndName(f.path);
      const list = map.get(folder) ?? [];
      list.push(f);
      map.set(folder, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [files]);

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      setActionError('Clipboard copy failed in this browser.');
    }
  }, []);

  const downloadSums = useCallback(async () => {
    setActionError(null);
    try {
      const res = await authenticatedFetch(
        `${API_BASE_URL}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(String(version.version))}/files/SHA256SUMS`,
      );
      if (!res.ok) throw new Error('Unable to download SHA256SUMS');
      const blob = await res.blob();
      triggerBlobDownload(blob, 'SHA256SUMS.txt');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to download SHA256SUMS');
    }
  }, [skillId, version.version]);

  const downloadFile = useCallback(
    async (entry: SkillVersionFileEntry) => {
      setActionError(null);
      try {
        const res = await authenticatedFetch(
          `${API_BASE_URL}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(String(version.version))}/files/raw?path=${encodeURIComponent(entry.path)}`,
        );
        if (!res.ok) throw new Error(`Unable to download ${entry.path}`);
        const blob = await res.blob();
        triggerBlobDownload(blob, sanitizeBasename(entry.path));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : `Unable to download ${entry.path}`);
      }
    },
    [skillId, version.version],
  );

  const togglePreview = useCallback(
    async (entry: SkillVersionFileEntry) => {
      const current = previews[entry.path];
      if (current && (current.text !== undefined || current.loading)) {
        setPreviews((prev) => {
          const next = { ...prev };
          delete next[entry.path];
          return next;
        });
        return;
      }
      setPreviews((prev) => ({ ...prev, [entry.path]: { loading: true } }));
      try {
        const res = await authenticatedFetch(
          `${API_BASE_URL}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(String(version.version))}/files/raw?path=${encodeURIComponent(entry.path)}`,
        );
        if (!res.ok) throw new Error(`File read failed (${res.status})`);
        const text = await res.text();
        setPreviews((prev) => ({ ...prev, [entry.path]: { text } }));
      } catch (err) {
        setPreviews((prev) => ({
          ...prev,
          [entry.path]: { error: err instanceof Error ? err.message : 'Preview unavailable' },
        }));
      }
    },
    [previews, skillId, version.version],
  );

  const hasDiffChanges = Boolean(diff && (diff.added > 0 || diff.modified > 0 || diff.removed > 0));
  if (fileCount === 0 && !hasDiffChanges) return null;

  const totalBytes = version.total_file_bytes ?? files.reduce((acc, f) => acc + f.byteSize, 0);
  const sameSkillMd = Boolean(compareWith && compareWith.content_sha256 === version.content_sha256 && hasDiffChanges);

  return (
    <section className="skill-files-panel" aria-labelledby="skill-files-heading">
      <div className="skill-files-header">
        <div className="skill-files-title-group">
          <h3 id="skill-files-heading" className="skill-files-title">
            <Folder size={16} aria-hidden="true" /> Files ({fileCount})
          </h3>
          <span className="skill-files-meta-summary">
            {formatBytes(totalBytes)}
            {version.bundle_sha256 ? ` · bundle ${version.bundle_sha256.slice(0, 12)}…` : ''}
          </span>
        </div>
        {fileCount > 0 && (
          <div className="skill-files-header-actions">
            <Button
              variant="secondary"
              size="compact"
              icon={<Download size={16} />}
              onClick={() => { void downloadSums(); }}
            >
              SHA256SUMS
            </Button>
          </div>
        )}
      </div>

      {sameSkillMd && diff && (
        <p className="skill-files-diff-banner" role="status">
          SKILL.md unchanged — file bundle updated ({diff.added} added, {diff.modified} modified, {diff.removed} removed vs v{compareWith?.version})
        </p>
      )}

      {actionError && <p className="skill-files-error" role="alert">{actionError}</p>}

      <ul className="skill-files-tree">
        {groupedFolders.map(([folder, entries]) => (
          <li key={folder || '__root__'}>
            {folder && (
              <div className="skill-files-folder-heading">
                <Folder size={16} aria-hidden="true" /> {folder}/
              </div>
            )}
            <ul className={folder ? 'skill-files-folder-list' : 'skill-files-tree'}>
              {entries.map((entry) => {
                const { name } = splitFolderAndName(entry.path);
                const diffEntry = diff?.byPath.get(entry.path);
                const preview = previews[entry.path];
                const canPreview = isPreviewableTextMime(entry.mime);
                const copyCmdKey = `cmd:${entry.path}`;
                const copyShaKey = `sha:${entry.path}`;
                return (
                  <li key={entry.path} className="skill-files-row">
                    <div className="skill-files-row-main">
                      <div className="skill-files-row-info">
                        {canPreview ? <FileCode size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
                        <span className="skill-files-name">{name}</span>
                        <span className="skill-files-stat">{formatBytes(entry.byteSize)}</span>
                        <span className="skill-files-stat" title={entry.sha256}>
                          {entry.sha256.slice(0, 12)}…
                        </span>
                        {entry.executable && <span className="skill-files-exec-badge">+x</span>}
                        {diffEntry?.kind === 'added' && (
                          <span className="skill-files-diff-badge skill-files-diff-badge--added">Added</span>
                        )}
                        {diffEntry?.kind === 'modified' && (
                          <span className="skill-files-diff-badge skill-files-diff-badge--modified">Modified</span>
                        )}
                      </div>
                      <div className="skill-files-row-actions">
                        {canPreview && (
                          <Button
                            variant="secondary"
                            size="compact"
                            icon={preview?.text !== undefined ? <EyeOff size={16} /> : <Eye size={16} />}
                            onClick={() => { void togglePreview(entry); }}
                          >
                            {preview?.text !== undefined ? 'Hide' : 'Preview'}
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="compact"
                          icon={<Download size={16} />}
                          onClick={() => { void downloadFile(entry); }}
                        >
                          Download
                        </Button>
                        <Button
                          variant="secondary"
                          size="compact"
                          icon={copiedKey === copyShaKey ? <Check size={16} /> : <Copy size={16} />}
                          onClick={() => { void copyText(copyShaKey, entry.sha256); }}
                        >
                          {copiedKey === copyShaKey ? 'Copied hash' : 'SHA-256'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="compact"
                          icon={copiedKey === copyCmdKey ? <Check size={16} /> : <Copy size={16} />}
                          onClick={() => { void copyText(copyCmdKey, buildVerifyCommand(skillId, version.version, entry)); }}
                        >
                          {copiedKey === copyCmdKey ? 'Copied curl' : 'Copy curl'}
                        </Button>
                      </div>
                    </div>
                    {preview?.loading && <p className="skill-files-stat">Loading preview…</p>}
                    {preview?.error && <p className="skill-files-error" role="alert">{preview.error}</p>}
                    {preview?.text !== undefined && (
                      <pre className="skill-files-preview" aria-label={`Preview of ${entry.path}`}>
                        {preview.text}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
        {diff?.removedEntries.map((removedEntry) => (
          <li key={`removed:${removedEntry.path}`} className="skill-files-row">
            <div className="skill-files-row-main">
              <div className="skill-files-row-info">
                <FileText size={16} aria-hidden="true" />
                <span className="skill-files-name">{removedEntry.path}</span>
                <span className="skill-files-diff-badge skill-files-diff-badge--removed">Removed</span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
};

export interface DraftStagedFile extends SkillAttachedFileSpec {
  byteSize: number;
  mime: string;
}

const SKILL_REL_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SKILL_REL_PATH_BYTES = 240;
const MAX_SKILL_REL_PATH_SEGMENTS = 6;

/** Client-side mirror of backend `normalizeSkillRelPath` for immediate field feedback. */
export function validateSkillRelPathClient(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return 'Companion filename is required.';
  }
  // eslint-disable-next-line no-control-regex
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return 'Use forward slashes (/) and avoid backslashes or control characters.';
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) {
    return 'Companion file path cannot start or end with /.';
  }
  if (new TextEncoder().encode(trimmed).length > MAX_SKILL_REL_PATH_BYTES) {
    return `Companion file path cannot exceed ${MAX_SKILL_REL_PATH_BYTES} bytes.`;
  }
  const segments = trimmed.split('/');
  if (segments.some((s) => s.length === 0)) {
    return 'Companion file path cannot contain empty segments.';
  }
  if (segments.length > MAX_SKILL_REL_PATH_SEGMENTS) {
    return `Companion file path cannot exceed ${MAX_SKILL_REL_PATH_SEGMENTS} folders deep.`;
  }
  if (segments.some((s) => s === '.' || s === '..')) {
    return 'Companion file path segments cannot be . or ..';
  }
  if (segments.some((s) => /\s/.test(s))) {
    return 'Companion filename cannot contain spaces; use letters, digits, ., _, or - (e.g. my-file.md).';
  }
  if (segments.some((s) => !SKILL_REL_PATH_SEGMENT_RE.test(s))) {
    return 'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..';
  }
  if (trimmed.toLowerCase() === 'skill.md') {
    return 'SKILL.md is edited in the main instructions field, not as a companion file.';
  }
  return null;
}

export interface SkillDraftFilesSectionProps {
  skillId: string;
  files: DraftStagedFile[];
  onChange: (next: DraftStagedFile[]) => void;
  pathValidationError?: string | null;
}

export const SkillDraftFilesSection: React.FC<SkillDraftFilesSectionProps> = ({
  skillId,
  files,
  onChange,
  pathValidationError = null,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prefixId = useId();
  const [folderPrefix, setFolderPrefix] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const cleanPrefix = folderPrefix.trim().replace(/^\/+|\/+$/g, '');
  const prefixError = cleanPrefix
    ? validateSkillRelPathClient(`${cleanPrefix}/placeholder.txt`)?.replace('Companion filename', 'Subfolder') ?? null
    : null;
  const normalizedPaths = files.map((f) => f.path.trim().toLowerCase());
  const rowErrors = files.map((entry) => {
    const normalized = entry.path.trim().toLowerCase();
    const hasDup = normalized.length > 0 && normalizedPaths.filter((p) => p === normalized).length > 1;
    return validateSkillRelPathClient(entry.path) ?? (hasDup ? 'Duplicate companion file path.' : null);
  });
  const hasAnyRowError = rowErrors.some(Boolean);

  const totalBytes = files.reduce((acc, f) => acc + f.byteSize, 0);

  const uploadSelectedFiles = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      setUploadError(null);
      setUploading(true);
      try {
        const cleanPrefix = folderPrefix.trim().replace(/^\/+|\/+$/g, '');
        let updated = [...files];
        for (const file of Array.from(fileList)) {
          if (file.size === 0 || file.size > MAX_SKILL_FILE_BYTES) {
            throw new Error(`'${file.name}' must be 1 byte..2 MiB.`);
          }
          const relPath = cleanPrefix ? `${cleanPrefix}/${file.name}` : file.name;
          const form = new FormData();
          form.append('path', relPath);
          form.append('file', file, file.name);
          const res = await authenticatedFetch(
            `${API_BASE_URL}/skills/${encodeURIComponent(skillId)}/blobs`,
            { method: 'POST', body: form },
          );
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.success || !data.blob) {
            throw new Error(data?.error || `Failed to upload ${file.name}`);
          }
          const nextEntry: DraftStagedFile = {
            path: relPath,
            sha256: String(data.blob.sha256),
            byteSize: Number(data.blob.byteSize),
            mime: String(data.blob.mime),
            executable: relPath.endsWith('.sh') || relPath.endsWith('.bash'),
          };
          const withoutDup = updated.filter((item) => item.path.toLowerCase() !== relPath.toLowerCase());
          if (withoutDup.length >= MAX_SKILL_FILES_PER_VERSION) {
            throw new Error(`At most ${MAX_SKILL_FILES_PER_VERSION} files may be attached per Version.`);
          }
          updated = [...withoutDup, nextEntry].sort((a, b) => a.path.localeCompare(b.path));
        }
        const nextTotal = updated.reduce((acc, f) => acc + f.byteSize, 0);
        if (nextTotal > MAX_SKILL_TOTAL_FILE_BYTES) {
          throw new Error('Total attached files per Version must be 8 MiB or smaller.');
        }
        onChange(updated);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'File upload failed');
      } finally {
        setUploading(false);
        if (inputRef.current) inputRef.current.value = '';
      }
    },
    [files, folderPrefix, onChange, skillId],
  );

  return (
    <section className="skill-files-panel" aria-labelledby="skill-draft-files-heading">
      <div className="skill-files-header">
        <div className="skill-files-title-group">
          <h3 id="skill-draft-files-heading" className="skill-files-title">
            <Folder size={16} aria-hidden="true" /> Attached files ({files.length} / {MAX_SKILL_FILES_PER_VERSION})
          </h3>
          <span className="skill-files-stat">{formatBytes(totalBytes)} / 8.00 MiB</span>
        </div>
      </div>

      <div className="skill-files-upload-controls">
        <div className="skill-files-upload-prefix">
          <label htmlFor={prefixId}>Optional subfolder (e.g. scripts)</label>
          <input
            id={prefixId}
            className="form-input"
            value={folderPrefix}
            aria-invalid={prefixError ? 'true' : undefined}
            aria-describedby={prefixError ? `${prefixId}-prefix-error` : undefined}
            onChange={(e) => setFolderPrefix(e.target.value)}
            placeholder="scripts"
          />
          {prefixError && (
            <p id={`${prefixId}-prefix-error`} className="skill-files-error">
              {prefixError}
            </p>
          )}
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          className="skill-files-file-input"
          aria-label="Choose files to attach"
          onChange={(e) => { void uploadSelectedFiles(e.target.files); }}
        />
        <Button
          type="button"
          variant="secondary"
          size="compact"
          icon={<Upload size={16} />}
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? 'Uploading…' : 'Upload files'}
        </Button>
      </div>

      {uploadError && <p className="skill-files-error" role="alert">{uploadError}</p>}
      {pathValidationError && !hasAnyRowError && (
        <p className="skill-files-error" data-testid="skill-files-validation-error">
          {pathValidationError}
        </p>
      )}

      {files.length > 0 && (
        <ul className="skill-files-tree">
          {files.map((entry, index) => {
            const pathInputId = `${prefixId}-file-${index}-path`;
            const pathErrorId = `${prefixId}-file-${index}-error`;
            const rowError = rowErrors[index];
            return (
              <li
                key={`${entry.sha256}-${index}`}
                className={`skill-files-row${rowError ? ' skill-files-row-invalid' : ''}`}
              >
                <div className="skill-files-row-main">
                  <div className="skill-files-row-info skill-files-row-info-edit">
                    <FileCode size={16} aria-hidden="true" className="skill-files-row-icon" />
                    <div className="skill-files-path-field">
                      <label className="sr-only" htmlFor={pathInputId}>
                        Companion file path {index + 1}
                      </label>
                      <input
                        id={pathInputId}
                        type="text"
                        className="form-input skill-files-name-input"
                        value={entry.path}
                        aria-invalid={rowError ? 'true' : undefined}
                        aria-describedby={rowError ? pathErrorId : undefined}
                        onChange={(e) => {
                          const nextPath = e.target.value;
                          onChange(
                            files.map((f, idx) =>
                              idx === index ? { ...f, path: nextPath } : f,
                            ),
                          );
                        }}
                      />
                      {rowError && (
                        <p
                          id={pathErrorId}
                          className="skill-files-error"
                          data-testid="skill-file-path-error"
                        >
                          {rowError}
                        </p>
                      )}
                    </div>
                    <span className="skill-files-stat">{formatBytes(entry.byteSize)}</span>
                    <span className="skill-files-stat">{entry.sha256.slice(0, 12)}…</span>
                  </div>
                  <div className="skill-files-row-actions">
                    <label className="skill-files-exec-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(entry.executable)}
                        onChange={(e) =>
                          onChange(
                            files.map((f, idx) =>
                              idx === index ? { ...f, executable: e.target.checked } : f,
                            ),
                          )
                        }
                      />
                      Executable (+x)
                    </label>
                    <Button
                      type="button"
                      variant="secondary"
                      size="compact"
                      icon={<Trash2 size={16} />}
                      onClick={() => onChange(files.filter((_, idx) => idx !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
