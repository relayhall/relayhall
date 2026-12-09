// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { KnowledgeNoteEditor } from './KnowledgeNoteEditor';
import { KnowledgePage } from '../../pages/KnowledgePage';
import type { KnowledgeSource } from './knowledgeModel';
import { authenticatedFetch } from '../../utils/auth';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const EXT_SOURCE: KnowledgeSource = {
  id: 'a1111111-1111-4111-8111-111111111111',
  name: 'RelayBrain Vault',
  slug: 'relaybrain',
  claimsMode: 'asserted',
  protocol_version: 2,
  compartment_mode: 'dynamic-opaque',
  categories: ['relaybrain:note-note', 'relaybrain:note-decision'],
};

const BOARD_SOURCE: KnowledgeSource = {
  id: 'b2222222-2222-4222-8222-222222222222',
  name: 'Board',
  slug: 'board',
  inProcess: true,
  claimsMode: 'none',
};

const PROJECT_ID = 'e1111111-1111-4111-8111-111111111111';
const PROPOSAL_ID = 'f1111111-1111-4111-8111-111111111111';
const DIGEST_1 = 'a'.repeat(64);
const DIGEST_2 = 'b'.repeat(64);
const CONTENT_SHA = 'c'.repeat(64);
const COMMIT_SHA = 'd'.repeat(64);

function b64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('KnowledgeNoteEditor (ATT-B2)', () => {
  test('composes a Private save note, previews rendered bytes and audience, refreshes preview, and commits with Idempotency-Key', async () => {
    const rendered1 = '---\ntitle: Design choice\n---\n\nBody text.';
    const rendered2 = '---\ntitle: Design choice\n---\n\nBody text refreshed.';
    const onOpenCommitted = vi.fn();
    const onClose = vi.fn();

    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/knowledge-writes/propose')) {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          title: 'Design choice',
          content: 'Body text.',
          noteType: 'decision',
          tags: ['architecture', 'e1321'],
          target: 'default',
          expectedRevision: 'absent',
          source: EXT_SOURCE.id,
        });
        return jsonResponse(200, {
          success: true,
          source: EXT_SOURCE.id,
          auditRef: 'aud-propose-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T00:00:00.000Z',
            content_base64: b64Utf8(rendered1),
            content_sha256: CONTENT_SHA,
            byte_length: rendered1.length,
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this private note.' },
            },
            expected_revision: 'absent',
          },
        });
      }
      if (url.endsWith('/knowledge-writes/preview')) {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ proposalId: PROPOSAL_ID, source: EXT_SOURCE.id });
        return jsonResponse(200, {
          success: true,
          source: EXT_SOURCE.id,
          auditRef: 'aud-preview-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_2,
            expires_at: '2026-12-02T00:05:00.000Z',
            content_base64: b64Utf8(rendered2),
            content_sha256: CONTENT_SHA,
            byte_length: rendered2.length,
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this private note.' },
            },
            expected_revision: 'absent',
          },
        });
      }
      if (url.endsWith('/knowledge-writes/commit')) {
        const headers = init?.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toMatch(/^note-commit-/);
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          proposalId: PROPOSAL_ID,
          previewDigest: DIGEST_2,
          expectedRevision: 'absent',
          source: EXT_SOURCE.id,
        });
        return jsonResponse(200, {
          success: true,
          source: EXT_SOURCE.id,
          auditRef: 'aud-commit-1',
          result: {
            protocol_version: 1,
            status: 'committed',
            handle: 'sealed-handle-1',
            compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' },
            sha256: COMMIT_SHA,
            committed_at: '2026-12-02T00:01:00.000Z',
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<KnowledgeNoteEditor sources={[BOARD_SOURCE, EXT_SOURCE]} onClose={onClose} onOpenCommitted={onOpenCommitted} />);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Design choice' } });
    fireEvent.change(screen.getByLabelText('Note type'), { target: { value: 'decision' } });
    fireEvent.change(screen.getByLabelText('Tags (optional)'), { target: { value: 'architecture, e1321' } });
    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: 'Body text.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));

    expect(await screen.findByText('Only your Account can read this private note.')).toBeInTheDocument();
    expect(screen.getByText(/Body text\./)).toBeInTheDocument();
    expect(screen.getByText('Private save (Personal (comp-personal))')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    expect(await screen.findByText(/Body text refreshed\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Commit note' }));
    expect(await screen.findByText('Note saved to the knowledge source')).toBeInTheDocument();
    expect(screen.getByText(COMMIT_SHA)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open note' }));
    expect(onOpenCommitted).toHaveBeenCalledWith({
      handle: 'sealed-handle-1',
      title: 'Design choice',
      sourceLabel: 'RelayBrain Vault',
      sourceId: EXT_SOURCE.id,
    });
    expect(onClose).toHaveBeenCalled();
  });

  test('Documentation and Project destinations send shared and { projectId } targets', async () => {
    const sentTargets: unknown[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/projects')) {
        return jsonResponse(200, { projects: [{ id: PROJECT_ID, name: 'Alpha Project' }] });
      }
      if (url.endsWith('/knowledge-writes/propose')) {
        const body = JSON.parse(String(init?.body));
        sentTargets.push(body.target);
        return jsonResponse(200, {
          success: true,
          source: EXT_SOURCE.id,
          auditRef: 'aud-p',
          result: {
            protocol_version: 1,
            status: 'proposed',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T00:00:00.000Z',
            content_base64: b64Utf8('rendered'),
            content_sha256: CONTENT_SHA,
            byte_length: 8,
            target: { compartment: { id: 'comp-target', label: 'Alpha Project', kind: body.target === 'shared' ? 'base' : 'project' } },
            audience: { rule: 'intersection', knowledge_fabric: { sentence: 'Project readers.' } },
            expected_revision: 'absent',
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<KnowledgeNoteEditor sources={[EXT_SOURCE]} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('radio', { name: 'Documentation' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Shared doc' } });
    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: 'Shared body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));
    await screen.findByText('Documentation (Alpha Project (comp-target))');

    fireEvent.click(screen.getByRole('button', { name: 'Back to edit' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Project' }));
    expect(await screen.findByRole('option', { name: 'Alpha Project' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));
    await screen.findByText('Project (Alpha Project (comp-target))');

    expect(sentTargets).toEqual(['shared', { projectId: PROJECT_ID }]);
  });

  test('refuses leading --- frontmatter before calling the door and surfaces source refusals cleanly', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      jsonResponse(403, {
        success: false,
        code: 'content_secret_suspect',
        message: 'Refused',
        auditRef: 'aud-secret',
      }),
    );

    render(<KnowledgeNoteEditor sources={[EXT_SOURCE]} onClose={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Frontmatter check' } });
    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: '---\nsecret: true\n---' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('frontmatter');
    expect(vi.mocked(authenticatedFetch)).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: 'Clean body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('secret');
    expect(screen.getByRole('alert')).toHaveTextContent('aud-secret');
  });

  test('KnowledgePage shows New note button for write-capable sessions and hides it when scopes lack write access', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return jsonResponse(200, {
          principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'paulina', status: 'active', role: 'user' },
          scopes: ['knowledge-contents:read', 'knowledge-contents:write'],
        });
      }
      if (url.endsWith('/knowledge-sources')) {
        return jsonResponse(200, { sources: [EXT_SOURCE] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const first = render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
    const newBtn = await screen.findByRole('button', { name: 'New note' });
    fireEvent.click(newBtn);
    expect(await screen.findByRole('dialog', { name: 'New note' })).toBeInTheDocument();
    first.unmount();

    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return jsonResponse(200, {
          principal: { id: 'd2222222-2222-4222-8222-222222222222', kind: 'human', handle: 'reader', status: 'active', role: 'viewer' },
          scopes: ['knowledge-contents:read'],
        });
      }
      if (url.endsWith('/knowledge-sources')) {
        return jsonResponse(200, { sources: [EXT_SOURCE] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
    await screen.findByText(/^Searching /);
    expect(screen.queryByRole('button', { name: 'New note' })).toBeNull();
  });

  test('passes axe-core checks on compose and preview steps', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/knowledge-writes/propose')) {
        return jsonResponse(200, {
          success: true,
          source: EXT_SOURCE.id,
          auditRef: 'aud-axe-1',
          result: {
            protocol_version: 1,
            status: 'proposed',
            proposal_id: PROPOSAL_ID,
            preview_digest: DIGEST_1,
            expires_at: '2026-12-02T00:00:00.000Z',
            content_base64: b64Utf8('Accessible markdown body.'),
            content_sha256: CONTENT_SHA,
            byte_length: 25,
            target: { compartment: { id: 'comp-personal', label: 'Personal', kind: 'personal' } },
            audience: {
              rule: 'intersection',
              relayhall: { owner_only: true },
              knowledge_fabric: { sentence: 'Only your Account can read this private note.' },
            },
            expected_revision: 'absent',
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeNoteEditor
          sources={[BOARD_SOURCE, EXT_SOURCE]}
          onClose={vi.fn()}
          onOpenCommitted={vi.fn()}
        />
      </MemoryRouter>,
    );
    const axeCfg = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    expect((await axe.run(container, axeCfg)).violations).toEqual([]);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'A11y checked note' } });
    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: 'Accessible markdown body.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview note' }));
    await screen.findByText('Only your Account can read this private note.');
    expect((await axe.run(container, axeCfg)).violations).toEqual([]);
  });
});
