// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { KnowledgeDocumentUpload } from './KnowledgeDocumentUpload';
import { formatDigestionStatus } from './knowledgeDocumentUpload';
import { KnowledgePage } from '../../pages/KnowledgePage';
import type { KnowledgeSource } from './knowledgeModel';
import { authenticatedFetch } from '../../utils/auth';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const DOC_SOURCE: KnowledgeSource = {
  id: 'a1111111-1111-4111-8111-111111111111',
  name: 'RelayBrain Documents',
  slug: 'relaybrain',
  claimsMode: 'asserted',
  protocol_version: 2,
  compartment_mode: 'dynamic-opaque',
  categories: ['relaybrain:document'],
  documents: {
    maxBytes: 16 * 1024 * 1024,
    mediaTypes: ['application/pdf', 'text/plain', 'text/markdown', 'image/png'],
  },
};

const PROPOSAL_ID = 'f2222222-2222-4222-8222-222222222222';
const DIGEST_1 = 'a'.repeat(64);
const DIGEST_2 = 'b'.repeat(64);
const DOC_SHA = 'c'.repeat(64);

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('KnowledgeDocumentUpload (ATT-B1)', () => {
  test('locks Documentation for non-shared-writers, previews audience/type/size/scan/sample before commit, commits with Idempotency-Key, and polls honest status', async () => {
    const onOpenCommitted = vi.fn();
    const onClose = vi.fn();
    let sharedWritersAllowed = false;

    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/knowledge-shared-writers')) {
        return jsonResponse(200, { success: true, youCanWrite: sharedWritersAllowed });
      }
      if (url.endsWith('/knowledge-writes/documents/propose')) {
        expect(init?.method).toBe('PUT');
        const headers = init?.headers as Record<string, string>;
        expect(headers['Content-Type']).toBe('application/octet-stream');
        expect(headers['X-RH-Document-Sha256']).toMatch(/^[0-9a-f]{64}$/);
        const meta = JSON.parse(atob(headers['X-RH-Document-Meta'].replace(/-/g, '+').replace(/_/g, '/')));
        expect(meta).toMatchObject({
          media_type: 'text/plain',
          target: 'default',
          original_filename: 'notes.txt',
          source: DOC_SOURCE.id,
        });
        return jsonResponse(200, {
          success: true,
          source: DOC_SOURCE.id,
          auditRef: 'aud-doc-propose-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            kind: 'document',
            action: 'create',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T12:00:00.000Z',
            sha256: DOC_SHA,
            byte_length: 12,
            media_type: 'text/plain',
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this file.' },
            },
            scan: 'malware: not scanned',
            sample: 'hello upload',
            expected_revision: 'absent',
          },
        });
      }
      if (url.endsWith('/knowledge-writes/preview')) {
        expect(JSON.parse(String(init?.body))).toEqual({
          kind: 'document',
          proposalId: PROPOSAL_ID,
          source: DOC_SOURCE.id,
        });
        return jsonResponse(200, {
          success: true,
          source: DOC_SOURCE.id,
          auditRef: 'aud-doc-preview-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            kind: 'document',
            action: 'create',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_2,
            expires_at: '2026-12-02T12:05:00.000Z',
            sha256: DOC_SHA,
            byte_length: 12,
            media_type: 'text/plain',
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this file.' },
            },
            scan: 'clean (signatures of 2026-12-01)',
            sample: 'hello upload refreshed',
            expected_revision: 'absent',
          },
        });
      }
      if (url.endsWith('/knowledge-writes/commit')) {
        const headers = init?.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toMatch(/^doc-commit-/);
        expect(JSON.parse(String(init?.body))).toEqual({
          kind: 'document',
          proposalId: PROPOSAL_ID,
          previewDigest: DIGEST_2,
          expectedRevision: 'absent',
          source: DOC_SOURCE.id,
        });
        return jsonResponse(200, {
          success: true,
          source: DOC_SOURCE.id,
          auditRef: 'aud-doc-commit-1',
          result: {
            protocol_version: 1,
            status: 'committed',
            handle: 'sealed-doc-handle',
            derivedHandle: 'sealed-derived-handle',
            compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' },
            sha256: DOC_SHA,
            byte_length: 12,
            media_type: 'text/plain',
            digestion_state: 'queued',
            committed_at: '2026-12-02T03:00:00.000Z',
          },
        });
      }
      if (url.endsWith(`/knowledge-sources/${DOC_SOURCE.id}/documents/status`)) {
        return jsonResponse(200, {
          success: true,
          sourceId: DOC_SOURCE.id,
          handle: 'sealed-doc-handle',
          derivedHandle: 'sealed-derived-handle',
          digestion_state: 'done',
          media_type: 'text/plain',
          byte_length: 12,
          sha256: DOC_SHA,
          quarantined: false,
          review_paused: false,
        });
      }
      return jsonResponse(404, {});
    });

    const { container } = render(
      <KnowledgeDocumentUpload sources={[DOC_SOURCE]} onClose={onClose} onOpenCommitted={onOpenCommitted} />,
    );

    // Documentation disabled when caller is not a listed shared writer
    const docRadio = await screen.findByRole('radio', { name: 'Documentation' });
    await waitFor(() => expect(docRadio).toBeDisabled());
    expect(screen.queryByRole('button', { name: 'Commit upload' })).not.toBeInTheDocument();

    const fileInput = screen.getByLabelText('File') as HTMLInputElement;
    const file = new File(['hello upload'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const axeResults = await axe.run(container);
    expect(axeResults.violations).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));

    await screen.findByText('Preview upload and audience');
    expect(screen.getByText(/Only your Account can read this file\./)).toBeInTheDocument();
    expect(screen.getByText('malware: not scanned')).toBeInTheDocument();
    expect(screen.getByText('hello upload')).toBeInTheDocument();
    expect(screen.getByText('text/plain')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await screen.findByText('clean (signatures of 2026-12-01)');

    fireEvent.click(screen.getByRole('button', { name: 'Commit upload' }));
    await screen.findByText('Upload committed');
    expect(screen.getByText('Indexed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenCommitted).toHaveBeenCalledWith(expect.objectContaining({
      handle: 'sealed-derived-handle',
      originalHandle: 'sealed-doc-handle',
      title: 'notes.txt',
    }));
  });

  test('from a Task without a Project lands in personal compartment and states so in preview, and surfaces target_mismatch refusals', async () => {
    let returnMismatch = false;
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/knowledge-writes/documents/propose')) {
        const headers = init?.headers as Record<string, string>;
        const meta = JSON.parse(atob(headers['X-RH-Document-Meta'].replace(/-/g, '+').replace(/_/g, '/')));
        expect(meta.taskId).toBe('t1111111-1111-4111-8111-111111111111');
        if (returnMismatch) {
          return jsonResponse(400, {
            success: false,
            code: 'target_mismatch',
            auditRef: 'aud-mismatch',
            refusedBy: 'core',
          });
        }
        return jsonResponse(200, {
          success: true,
          source: DOC_SOURCE.id,
          auditRef: 'aud-task-loose',
          result: {
            protocol_version: 1,
            status: 'proposed',
            kind: 'document',
            action: 'create',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T12:00:00.000Z',
            sha256: DOC_SHA,
            byte_length: 5,
            media_type: 'text/plain',
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: { rule: 'intersection', relayhall: { owner_only: true } },
            expected_revision: 'absent',
          },
        });
      }
      return jsonResponse(404, {});
    });

    render(
      <KnowledgeDocumentUpload
        sources={[DOC_SOURCE]}
        taskContext={{
          taskId: 't1111111-1111-4111-8111-111111111111',
          taskTitle: 'Orphan Task',
          projectId: null,
        }}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/has no Project; this upload will land in your personal compartment\./)).toBeInTheDocument();
    const fileInput = screen.getByLabelText('File') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['hello'], 'loose.txt', { type: 'text/plain' })] } });

    returnMismatch = true;
    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));
    await screen.findByRole('alert');
    expect(screen.getByText(/The upload destination does not match the selected context\..*aud-mismatch/)).toBeInTheDocument();

    returnMismatch = false;
    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));
    await screen.findByText('Preview upload and audience');
    expect(screen.getByText(/This Task has no Project; the file lands in your personal compartment\./)).toBeInTheDocument();
  });

  test('KnowledgePage shows Upload file button only when a document-write source is advertised and principal has scope', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return jsonResponse(200, {
          success: true,
          principal: { id: 'p-1', kind: 'human', handle: 'u', role: 'user' },
          scopes: ['knowledge-contents:read', 'knowledge-documents:write'],
        });
      }
      if (url.endsWith('/knowledge-sources')) {
        return jsonResponse(200, { success: true, sources: [DOC_SOURCE] });
      }
      if (url.includes('/knowledge-shared-writers')) {
        return jsonResponse(200, { success: true, youCanWrite: true });
      }
      return jsonResponse(404, {});
    });

    render(
      <MemoryRouter>
        <KnowledgePage />
      </MemoryRouter>,
    );

    const btn = await screen.findByRole('button', { name: 'Upload file' });
    fireEvent.click(btn);
    await screen.findByRole('dialog', { name: 'Upload document' });
    const docRadio = await screen.findByRole('radio', { name: 'Documentation' });
    await waitFor(() => expect(docRadio).not.toBeDisabled());
  });

  test('routes >16 MiB audio/video to /knowledge-writes/media/propose when source advertises media, while keeping PDFs capped at 16 MiB', async () => {
    const mediaSource = {
      ...DOC_SOURCE,
      media: {
        maxBytes: 268435456,
        mediaTypes: ['audio/wav', 'video/mp4'],
      },
    };
    const requestedUrls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/knowledge-shared-writers')) {
        return jsonResponse(200, { success: true, youCanWrite: false });
      }
      if (url.endsWith('/knowledge-writes/media/propose')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const rawMeta = headers['X-RH-Document-Meta'];
        const metaJson = JSON.parse(atob(rawMeta.replace(/-/g, '+').replace(/_/g, '/')));
        expect(metaJson.media_type).toBe('audio/wav');
        return jsonResponse(200, {
          success: true,
          source: mediaSource.id,
          auditRef: 'aud-media-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            kind: 'document',
            action: 'create',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T12:10:00.000Z',
            sha256: DOC_SHA,
            byte_length: 16 * 1024 * 1024 + 1024,
            media_type: 'audio/wav',
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this file.' },
            },
            scan: 'not scanned: too large',
            sample: '',
            expected_revision: 'absent',
          },
        });
      }
      return jsonResponse(404, {});
    });

    const { unmount } = render(<KnowledgeDocumentUpload sources={[mediaSource]} onClose={vi.fn()} />);
    const fileInput = screen.getByLabelText('File') as HTMLInputElement;

    // 1. Oversized PDF (>16 MiB) is still refused before network I/O
    const bigPdf = new File(['%PDF'], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(bigPdf, 'size', { value: 16 * 1024 * 1024 + 1 });
    fireEvent.change(fileInput, { target: { files: [bigPdf] } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));
    await screen.findByRole('alert');
    expect(requestedUrls.some((u) => u.includes('/propose'))).toBe(false);

    // 2. Large audio (>16 MiB, <=256 MiB) routes to /knowledge-writes/media/propose
    const bigWav = new File(['RIFF'], 'recording.wav', { type: 'audio/wav' });
    Object.defineProperty(bigWav, 'size', { value: 16 * 1024 * 1024 + 1024 });
    fireEvent.change(fileInput, { target: { files: [bigWav] } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));
    await screen.findByText('Preview upload and audience');
    expect(requestedUrls).toContain('/api/knowledge-writes/media/propose');

    // 3. Without source.media advertised, >16 MiB audio is refused before network I/O
    requestedUrls.length = 0;
    unmount();
    render(<KnowledgeDocumentUpload sources={[DOC_SOURCE]} onClose={vi.fn()} />);
    const fileInput2 = screen.getByLabelText('File') as HTMLInputElement;
    fireEvent.change(fileInput2, { target: { files: [bigWav] } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose & preview' }));
    await screen.findByRole('alert');
    expect(requestedUrls.some((u) => u.includes('/propose'))).toBe(false);
  });

  test('formats stored-only digestion states as stored, not searchable', () => {
    expect(formatDigestionStatus('stored-only:transcription-off')).toEqual({
      label: 'Stored, not searchable: transcription-off',
      detail: 'Original file can be downloaded, but its text is not searchable.',
    });
    expect(formatDigestionStatus('stored-only:ocr-daily-cap')).toEqual({
      label: 'Stored, not searchable: ocr-daily-cap',
      detail: 'Original file can be downloaded, but its text is not searchable.',
    });
  });
});
