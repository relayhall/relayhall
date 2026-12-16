// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeDigestionAdminPage } from './KnowledgeDigestionAdminPage';
import { honestBadgesFromDescriptor } from '../components/knowledge/knowledgeDigestion';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

const SOURCES_FIXTURE = [
  {
    id: SOURCE_ID,
    slug: 'relaybrain',
    name: 'RelayBrain',
    description: 'Primary knowledge service',
    builtInDefault: true,
    revision: 'rev-1',
    descriptorVersion: 1,
    layout: 'docling',
    allowedNetworks: [],
    settings: {
      embeddings: {
        mode: 'text',
        provider: 'local',
        providerName: 'embeddinggemma-2',
        endpoint: null,
        egressRule: null,
        secretRef: null,
      },
      ocr: {
        enabled: true,
        languages: ['eng', 'pol'],
      },
      transcription: {
        enabled: false,
        provider: 'off',
        providerName: null,
        model: null,
        endpoint: null,
        egressRule: null,
        secretRef: null,
        maxMinutesPerFile: 60,
        maxMinutesPerDay: 240,
      },
    },
    badges: ['text search (local)', 'not transcribed (off)'],
    warnings: ['Transcription is off: uploaded audio and video files are not transcribed.'],
    lastUpdatedAt: null,
    lastUpdatedBy: null,
  },
];

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('honestBadgesFromDescriptor', () => {
  it('emits word search only, not transcribed (off), and sent to <provider>', () => {
    expect(
      honestBadgesFromDescriptor({
        ocr: true,
        ocrLanguages: ['eng', 'pol'],
        captions: false,
        layout: 'docling',
        embeddings: 'off',
        transcription: 'off',
      }).map((b) => b.label),
    ).toEqual(['word search only', 'not transcribed (off)', 'OCR (eng, pol)']);

    expect(
      honestBadgesFromDescriptor({
        ocr: false,
        captions: false,
        layout: 'docling',
        embeddings: 'multimodal',
        embeddingsExternal: true,
        embeddingsProvider: 'gemini-embedding-2',
        transcription: 'external',
        transcriptionExternal: true,
        transcriptionProvider: 'openai',
      }).map((b) => b.label),
    ).toEqual(['sent to gemini-embedding-2', 'sent to openai', 'OCR off']);

    expect(
      honestBadgesFromDescriptor({
        ocr: true,
        ocrProvider: 'mistral-ocr',
        ocrLanguages: ['eng', 'pol'],
        captions: true,
        visionProvider: 'openai',
        visionModel: 'gpt-4o-mini',
        layout: 'docling',
        embeddings: 'text',
        transcription: 'off',
      }).map((b) => b.label),
    ).toEqual([
      'text search (local)',
      'not transcribed (off)',
      'OCR (mistral-ocr: eng, pol)',
      'captions (openai: gpt-4o-mini)',
    ]);
  });
});

describe('KnowledgeDigestionAdminPage', () => {
  it('renders defaults, runs E1259 preview warning flow, and triggers single-use step-up on commit', async () => {
    let saved = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/knowledge-digestion-settings') && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          sources: saved
            ? [
                {
                  ...SOURCES_FIXTURE[0],
                  revision: 'rev-2',
                  descriptorVersion: 2,
                  settings: {
                    ...SOURCES_FIXTURE[0].settings,
                    embeddings: {
                      mode: 'multimodal',
                      provider: 'external',
                      providerName: 'gemini-embedding-2',
                      endpoint: 'https://generativelanguage.googleapis.com/',
                      egressRule: 'relaybrain-prod-kf-egress',
                      secretRef: 'secret-ref:prod/gemini',
                    },
                  },
                },
              ]
            : SOURCES_FIXTURE,
        });
      }
      if (url.endsWith(`/knowledge-digestion-settings/${SOURCE_ID}/preview`) && method === 'POST') {
        return jsonResponse(200, {
          success: true,
          serviceId: SOURCE_ID,
          slug: 'relaybrain',
          name: 'RelayBrain',
          revision: 'rev-1',
          before: SOURCES_FIXTURE[0].settings,
          after: SOURCES_FIXTURE[0].settings,
          badges: ['sent to gemini-embedding-2', 'not transcribed (off)'],
          warnings: [
            'Text chunks, images, and audio and search queries will be sent to gemini-embedding-2 for embedding. RelayBrain cannot erase provider copies.',
            'Transcription is off: uploaded audio and video files are not transcribed.',
          ],
          externalProviders: { embeddings: true, transcription: false },
          requiresStepUp: true,
        });
      }
      if (url.endsWith(`/knowledge-digestion-settings/${SOURCE_ID}`) && method === 'PUT') {
        const payload = JSON.parse(String(init?.body ?? '{}'));
        if (!payload.stepUpToken) {
          return jsonResponse(403, {
            success: false,
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up required',
            stepUp: {
              error: 'insufficient_user_authentication',
              action: 'knowledge.source.digestion_settings',
              targetId: SOURCE_ID,
              max_age: 0,
              methods: ['password'],
            },
          });
        }
        saved = true;
        return jsonResponse(200, { success: true, auditId: 'audit-1' });
      }
      if (url.endsWith('/auth/step-up/methods')) {
        return jsonResponse(200, { methods: ['password'] });
      }
      if (url.endsWith('/auth/step-up') && method === 'POST') {
        return jsonResponse(200, { success: true, stepUpToken: 'rhsu_test_token', expiresAt: '2026-12-03T00:00:00Z' });
      }
      return jsonResponse(404, { error: 'Not Found' });
    });

    render(
      <MemoryRouter initialEntries={[`/admin/digestion?source=${SOURCE_ID}`]}>
        <KnowledgeDigestionAdminPage />
      </MemoryRouter>,
    );

    const badges = await screen.findByTestId('digestion-admin-badges');
    expect(badges).toHaveTextContent('text search (local)');
    expect(badges).toHaveTextContent('not transcribed (off)');
    expect(badges).toHaveTextContent('OCR (eng, pol)');

    fireEvent.change(screen.getByLabelText('Embeddings mode'), { target: { value: 'multimodal' } });
    fireEvent.change(screen.getByLabelText('Embeddings provider'), { target: { value: 'external' } });
    fireEvent.change(screen.getByLabelText('Embeddings provider name'), { target: { value: 'gemini-embedding-2' } });
    fireEvent.change(screen.getByLabelText('HTTPS endpoint'), { target: { value: 'https://generativelanguage.googleapis.com/' } });
    fireEvent.change(screen.getByLabelText('Egress allow rule'), { target: { value: 'relaybrain-prod-kf-egress' } });
    fireEvent.change(screen.getByLabelText('Secret reference (never a key)'), { target: { value: 'secret-ref:prod/gemini' } });

    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    const previewPanel = await screen.findByTestId('digestion-preview-panel');
    expect(previewPanel).toHaveTextContent('sent to gemini-embedding-2');
    expect(previewPanel).toHaveTextContent('RelayBrain cannot erase provider copies.');

    fireEvent.click(screen.getByRole('button', { name: /Confirm & save with step-up/i }));

    const passwordInput = await screen.findByLabelText(/password/i);
    fireEvent.change(passwordInput, { target: { value: 'correct-horse' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Saved digestion settings for RelayBrain.');
    });
    expect(await screen.findByTestId('digestion-admin-badges')).toHaveTextContent('sent to gemini-embedding-2');
  });

  it('configures local OCR endpoint/mode/maxPages and external Vision with preview warnings and commit', async () => {
    const captured: { previewBody: Record<string, any> | null; putBody: Record<string, any> | null } = {
      previewBody: null,
      putBody: null,
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/knowledge-digestion-settings') && method === 'GET') {
        return jsonResponse(200, { success: true, sources: SOURCES_FIXTURE });
      }
      if (url.endsWith(`/knowledge-digestion-settings/${SOURCE_ID}/preview`) && method === 'POST') {
        captured.previewBody = JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse(200, {
          success: true,
          serviceId: SOURCE_ID,
          slug: 'relaybrain',
          name: 'RelayBrain',
          revision: 'rev-1',
          before: SOURCES_FIXTURE[0].settings,
          after: captured.previewBody,
          badges: ['text search (local)', 'not transcribed (off)', 'OCR (local-ocr)', 'captions sent to openai'],
          warnings: [
            'Images will be sent to openai (gpt-4o-mini) for image captioning. RelayBrain cannot erase provider copies.',
          ],
          externalProviders: { embeddings: false, ocr: false, vision: true, transcription: false },
          requiresStepUp: true,
        });
      }
      if (url.endsWith(`/knowledge-digestion-settings/${SOURCE_ID}`) && method === 'PUT') {
        const payload = JSON.parse(String(init?.body ?? '{}'));
        if (!payload.stepUpToken) {
          return jsonResponse(403, {
            success: false,
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up required',
            stepUp: {
              error: 'insufficient_user_authentication',
              action: 'knowledge.source.digestion_settings',
              targetId: SOURCE_ID,
              max_age: 0,
              methods: ['password'],
            },
          });
        }
        captured.putBody = payload;
        return jsonResponse(200, { success: true, auditId: 'audit-ocr-vis' });
      }
      if (url.endsWith('/auth/step-up/methods')) {
        return jsonResponse(200, { methods: ['password'] });
      }
      if (url.endsWith('/auth/step-up') && method === 'POST') {
        return jsonResponse(200, { success: true, stepUpToken: 'rhsu_vis_tok', expiresAt: '2026-12-13T23:00:00Z' });
      }
      return jsonResponse(404, { error: 'Not Found' });
    });

    render(
      <MemoryRouter initialEntries={[`/admin/digestion?source=${SOURCE_ID}`]}>
        <KnowledgeDigestionAdminPage />
      </MemoryRouter>,
    );

    await screen.findByTestId('digestion-admin-badges');

    fireEvent.change(screen.getByLabelText('OCR provider'), { target: { value: 'local' } });
    fireEvent.change(screen.getByLabelText('OCR protocol mode'), { target: { value: 'ocr-json' } });
    fireEvent.change(screen.getByLabelText('Max OCR pages per PDF (1–32)'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('OCR provider label (optional)'), { target: { value: 'local-ocr' } });
    fireEvent.change(screen.getByLabelText('OCR model'), { target: { value: 'qwen2.5-vl-7b' } });
    fireEvent.change(screen.getByLabelText('OCR local HTTP(S) endpoint'), { target: { value: 'http://127.0.0.1:8080/v1' } });
    fireEvent.change(screen.getByLabelText('OCR secret reference (optional)'), { target: { value: 'secret-ref:local/ocr' } });

    fireEvent.click(screen.getByLabelText('Enable image analytics & captioning (off by default)'));
    fireEvent.change(screen.getByLabelText('Vision provider'), { target: { value: 'external' } });
    fireEvent.change(screen.getByLabelText('Max caption tokens (64–2048)'), { target: { value: '1024' } });
    fireEvent.change(screen.getByLabelText('Vision provider name'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('Vision model'), { target: { value: 'gpt-4o-mini' } });
    fireEvent.change(screen.getByLabelText('Vision HTTPS endpoint'), { target: { value: 'https://api.openai.com/v1' } });
    fireEvent.change(screen.getByLabelText('Vision egress allow rule'), { target: { value: 'relaybrain-prod-vision-egress' } });
    fireEvent.change(screen.getByLabelText('Vision secret reference (never a key)'), { target: { value: 'secret-ref:prod/openai-vision' } });

    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    const previewPanel = await screen.findByTestId('digestion-preview-panel');
    expect(previewPanel).toHaveTextContent('for image captioning');
    expect(captured.previewBody?.ocr).toEqual({
      enabled: true,
      languages: ['eng', 'pol'],
      provider: 'local',
      mode: 'ocr-json',
      providerName: 'local-ocr',
      model: 'qwen2.5-vl-7b',
      endpoint: 'http://127.0.0.1:8080/v1',
      secretRef: 'secret-ref:local/ocr',
      maxPages: 12,
    });
    expect(captured.previewBody?.vision).toEqual({
      enabled: true,
      provider: 'external',
      providerName: 'openai',
      model: 'gpt-4o-mini',
      endpoint: 'https://api.openai.com/v1',
      egressRule: 'relaybrain-prod-vision-egress',
      secretRef: 'secret-ref:prod/openai-vision',
      maxTokens: 1024,
    });

    fireEvent.click(screen.getByRole('button', { name: /Confirm & save with step-up/i }));
    const passwordInput = await screen.findByLabelText(/password/i);
    fireEvent.change(passwordInput, { target: { value: 'correct-horse' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Saved digestion settings for RelayBrain.');
    });
    expect(captured.putBody?.vision?.provider).toBe('external');
    expect(captured.putBody?.ocr?.provider).toBe('local');
  });
});
