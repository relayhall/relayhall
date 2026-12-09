// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: fetchMock,
  auth: { getToken: () => 't', clearToken: () => {} },
}));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-1', role: 'user' }, scopes: ['root'], loading: false }),
  usePrincipalDirectory: () => ({ directory: new Map(), loading: false }),
}));
vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({ resolvedTheme: 'relay-dark' }),
}));

import { createHash } from 'node:crypto';
import KnowledgeMarkdownView from './markdown/KnowledgeMarkdownView';
import KnowledgeReadPage from '../../pages/KnowledgeReadPage';
import { ProjectResources } from '../projects/ProjectResources';
import { UNAVAILABLE_DOCUMENT_MESSAGE } from './KnowledgeDocumentLinkDialog';

const SHA_A = 'a'.repeat(64);

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('ATT-B3 Frontend Document Attach, Link & sha256 Resolve UI', () => {
  test('KnowledgeMarkdownView invokes onResolveDocument when clicking a sha256: document button', () => {
    const onResolveDocument = vi.fn();
    render(
      <KnowledgeMarkdownView
        text={`See [Architecture PDF](sha256:${SHA_A}) for details.`}
        onResolveDocument={onResolveDocument}
      />,
    );
    const btn = screen.getByRole('button', { name: 'Architecture PDF' });
    expect(btn).toHaveAttribute('data-kn-doc-sha', SHA_A);
    fireEvent.click(btn);
    expect(onResolveDocument).toHaveBeenCalledWith(SHA_A);
  });

  test('KnowledgeReadPage resolves sha256: links via POST /documents/resolve and shows "a file you cannot open" on 404', async () => {
    const noteBody = `# Spec\n\nDownload [Roadmap](sha256:${SHA_A}).\n`;
    const resolvedBytes = 'pdf-payload';
    const resolvedSha = createHash('sha256').update(resolvedBytes).digest('hex');
    const noteSha = createHash('sha256').update(noteBody).digest('hex');
    let resolveFail = false;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/knowledge-contents') && url.includes('kh2.resolved.doc')) {
        return jsonRes({
          success: true,
          protocol_version: 2,
          status: 'content',
          content_base64: btoa(resolvedBytes),
          sha256: resolvedSha,
          offset: 0,
          totalBytes: resolvedBytes.length,
          byteLength: resolvedBytes.length,
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.includes('/knowledge-contents')) {
        return jsonRes({
          success: true,
          protocol_version: 2,
          status: 'content',
          content_base64: btoa(noteBody),
          sha256: noteSha,
          offset: 0,
          totalBytes: noteBody.length,
          byteLength: noteBody.length,
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.includes('/documents/resolve')) {
        if (resolveFail) {
          return jsonRes({ success: false, status: 'refused', code: 'not_found' }, 404);
        }
        return jsonRes({
          success: true,
          protocol_version: 2,
          status: 'resolved',
          handle: 'kh2.resolved.doc',
          sha256: SHA_A,
          byte_length: 128,
          media_type: 'application/pdf',
          original_filename: 'roadmap.pdf',
        });
      }
      if (url.includes('/knowledge-sources')) {
        return jsonRes({ sources: [] });
      }
      return jsonRes({ success: true });
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/knowledge/read?s=11111111-1111-4111-8111-111111111111&h=kh2.note']}>
          <Routes>
            <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const resolveBtn = await screen.findByRole('button', { name: 'Roadmap' });
    fireEvent.click(resolveBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/knowledge-sources/11111111-1111-4111-8111-111111111111/documents/resolve'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ sha256: SHA_A }) }),
      );
    });
    expect(await screen.findByText(/roadmap\.pdf/)).toBeInTheDocument();

    resolveFail = true;
    fireEvent.click(resolveBtn);
    expect(await screen.findByText(UNAVAILABLE_DOCUMENT_MESSAGE)).toBeInTheDocument();
  });

  test('ProjectResources renders readable document preview, conceals unavailable document, and links a document via Link file', async () => {
    const projectId = '22222222-2222-4222-8222-222222222222';
    const linkedCalls: Array<{ url: string; body: any }> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/projects/${projectId}/resources`) && (!init?.method || init.method === 'GET')) {
        return jsonRes({
          success: true,
          resources: [
            {
              id: 'res-doc-1',
              projectId,
              kind: 'document',
              name: 'design-spec.pdf',
              description: null,
              state: 'active',
              agentVisibility: 'hidden',
              exportPolicy: 'installation-only',
              details: { status: 'readable', handle: 'kh2.readable', sourceId: 'src-1', name: 'design-spec.pdf', mediaType: 'application/pdf', byteLength: 2048 },
              revision: 'rev-1',
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
              archivedAt: null,
            },
            {
              id: 'res-doc-2',
              projectId,
              kind: 'document',
              name: UNAVAILABLE_DOCUMENT_MESSAGE,
              description: null,
              state: 'active',
              agentVisibility: 'hidden',
              exportPolicy: 'installation-only',
              details: { status: 'unavailable', message: UNAVAILABLE_DOCUMENT_MESSAGE },
              revision: 'rev-2',
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
              archivedAt: null,
            },
          ],
        });
      }
      if (url.endsWith('/knowledge-sources')) {
        return jsonRes({
          sources: [{ id: 'src-1', slug: 'vault', name: 'Vault', documents: { maxBytes: 4194304, mediaTypes: ['application/pdf'] } }],
        });
      }
      if (url.endsWith('/knowledge-queries')) {
        return jsonRes({
          groups: [{ sourceId: 'src-1', sourceSlug: 'vault', results: [{ handle: 'kh2.picked', title: 'picked.pdf', snippet: 'Matched snippet', contentKind: 'docs' }] }],
        });
      }
      if (url.endsWith(`/projects/${projectId}/resources`) && init?.method === 'POST') {
        const parsedBody = JSON.parse(String(init.body));
        linkedCalls.push({ url, body: parsedBody });
        return jsonRes({ success: true, resource: { id: 'res-doc-3', kind: 'document', name: 'picked.pdf', details: { status: 'readable', handle: 'kh2.picked' } } }, 201);
      }
      return jsonRes({ success: true });
    });

    render(<ProjectResources projectId={projectId} projectName="Alpha" projectArchived={false} />);

    expect(await screen.findByText('design-spec.pdf')).toBeInTheDocument();
    expect(screen.getByText(UNAVAILABLE_DOCUMENT_MESSAGE)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Preview' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Attach file' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Link file' }));
    const searchInput = await screen.findByLabelText('Search readable documents');
    fireEvent.change(searchInput, { target: { value: 'picked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const linkBtn = await screen.findByRole('button', { name: 'Link document' });
    fireEvent.click(linkBtn);

    await waitFor(() => {
      expect(linkedCalls).toHaveLength(1);
      expect(linkedCalls[0].body).toEqual({ kind: 'document', details: { handle: 'kh2.picked' } });
    });
  });
});
