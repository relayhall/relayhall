import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '../components/Button';
import { RequestStatus } from '../components/RequestStatus';
import { Select } from '../components/ui/Select';
import { useStepUpRetry } from '../components/access/useStepUpRetry';
import { sendWithStepUpRetry } from '../utils/stepUpChallenge';
import {
  honestBadgesFromDescriptor,
  loadDigestionSources,
  previewDigestionSettings,
  sendDigestionSettingsUpdate,
  type DigestionEmbeddingsMode,
  type DigestionOcrMode,
  type DigestionOcrProvider,
  type DigestionPreviewResult,
  type DigestionSourceView,
  type DigestionTranscriptionMode,
  type DigestionVisionProvider,
} from '../components/knowledge/knowledgeDigestion';
import './KnowledgeDigestionAdminPage.css';

const DIGESTION_STEP_UP_ACTION = 'knowledge.source.digestion_settings';

interface FormDraft {
  embeddingsMode: DigestionEmbeddingsMode;
  embeddingsProvider: 'local' | 'external';
  embeddingsProviderName: string;
  embeddingsEndpoint: string;
  embeddingsEgressRule: string;
  embeddingsSecretRef: string;
  ocrEnabled: boolean;
  ocrLanguagesText: string;
  ocrProvider: DigestionOcrProvider;
  ocrMode: DigestionOcrMode;
  ocrProviderName: string;
  ocrModel: string;
  ocrEndpoint: string;
  ocrEgressRule: string;
  ocrSecretRef: string;
  ocrMaxPages: string;
  visionEnabled: boolean;
  visionProvider: DigestionVisionProvider;
  visionProviderName: string;
  visionModel: string;
  visionEndpoint: string;
  visionEgressRule: string;
  visionSecretRef: string;
  visionMaxTokens: string;
  transcriptionEnabled: boolean;
  transcriptionProvider: DigestionTranscriptionMode;
  transcriptionProviderName: string;
  transcriptionModel: string;
  transcriptionEndpoint: string;
  transcriptionEgressRule: string;
  transcriptionSecretRef: string;
  transcriptionMaxMinutesPerFile: string;
  transcriptionMaxMinutesPerDay: string;
}

function draftFromSource(source: DigestionSourceView): FormDraft {
  const s = source.settings;
  const ocrProvider: DigestionOcrProvider = !s.ocr.enabled
    ? 'tesseract'
    : (s.ocr.provider ?? 'tesseract');
  const visionEnabled = s.vision?.enabled === true;
  const visionProvider: DigestionVisionProvider = visionEnabled
    ? (s.vision?.provider === 'external' ? 'external' : 'local')
    : 'off';
  return {
    embeddingsMode: s.embeddings.mode,
    embeddingsProvider: s.embeddings.provider,
    embeddingsProviderName: s.embeddings.providerName || 'embeddinggemma-2',
    embeddingsEndpoint: s.embeddings.endpoint ?? '',
    embeddingsEgressRule: s.embeddings.egressRule ?? '',
    embeddingsSecretRef: s.embeddings.secretRef ?? '',
    ocrEnabled: s.ocr.enabled,
    ocrLanguagesText: s.ocr.languages.join(', '),
    ocrProvider,
    ocrMode: s.ocr.mode ?? 'openai-vision',
    ocrProviderName: s.ocr.providerName ?? '',
    ocrModel: s.ocr.model ?? '',
    ocrEndpoint: s.ocr.endpoint ?? '',
    ocrEgressRule: s.ocr.egressRule ?? '',
    ocrSecretRef: s.ocr.secretRef ?? '',
    ocrMaxPages: String(s.ocr.maxPages ?? 8),
    visionEnabled,
    visionProvider,
    visionProviderName: s.vision?.providerName ?? '',
    visionModel: s.vision?.model ?? '',
    visionEndpoint: s.vision?.endpoint ?? '',
    visionEgressRule: s.vision?.egressRule ?? '',
    visionSecretRef: s.vision?.secretRef ?? '',
    visionMaxTokens: String(s.vision?.maxTokens ?? 512),
    transcriptionEnabled: s.transcription.enabled,
    transcriptionProvider: s.transcription.provider,
    transcriptionProviderName: s.transcription.providerName ?? '',
    transcriptionModel: s.transcription.model ?? '',
    transcriptionEndpoint: s.transcription.endpoint ?? '',
    transcriptionEgressRule: s.transcription.egressRule ?? '',
    transcriptionSecretRef: s.transcription.secretRef ?? '',
    transcriptionMaxMinutesPerFile: String(s.transcription.maxMinutesPerFile),
    transcriptionMaxMinutesPerDay: String(s.transcription.maxMinutesPerDay),
  };
}

function payloadFromDraft(draft: FormDraft): Record<string, unknown> {
  const langs = draft.ocrLanguagesText
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const ocrLanguages = langs.length > 0 ? langs : ['eng', 'pol'];
  const ocrMaxPages = Number(draft.ocrMaxPages) || 8;
  const ocrPayload: Record<string, unknown> = !draft.ocrEnabled || draft.ocrProvider === 'tesseract'
    ? {
        enabled: draft.ocrEnabled,
        languages: ocrLanguages,
        provider: 'tesseract',
        mode: draft.ocrMode,
        maxPages: ocrMaxPages,
      }
    : draft.ocrProvider === 'external'
      ? {
          enabled: true,
          languages: ocrLanguages,
          provider: 'external',
          mode: draft.ocrMode,
          providerName: draft.ocrProviderName.trim(),
          model: draft.ocrModel.trim(),
          endpoint: draft.ocrEndpoint.trim(),
          egressRule: draft.ocrEgressRule.trim(),
          secretRef: draft.ocrSecretRef.trim(),
          maxPages: ocrMaxPages,
        }
      : {
          enabled: true,
          languages: ocrLanguages,
          provider: 'local',
          mode: draft.ocrMode,
          ...(draft.ocrProviderName.trim() ? { providerName: draft.ocrProviderName.trim() } : {}),
          model: draft.ocrModel.trim(),
          endpoint: draft.ocrEndpoint.trim(),
          ...(draft.ocrSecretRef.trim() ? { secretRef: draft.ocrSecretRef.trim() } : {}),
          maxPages: ocrMaxPages,
        };

  const visionMaxTokens = Number(draft.visionMaxTokens) || 512;
  const visionProvider: DigestionVisionProvider = draft.visionEnabled
    ? (draft.visionProvider === 'external' ? 'external' : 'local')
    : 'off';
  const visionPayload: Record<string, unknown> = visionProvider === 'off'
    ? {
        enabled: false,
        provider: 'off',
        maxTokens: visionMaxTokens,
      }
    : visionProvider === 'external'
      ? {
          enabled: true,
          provider: 'external',
          providerName: draft.visionProviderName.trim(),
          model: draft.visionModel.trim(),
          endpoint: draft.visionEndpoint.trim(),
          egressRule: draft.visionEgressRule.trim(),
          secretRef: draft.visionSecretRef.trim(),
          maxTokens: visionMaxTokens,
        }
      : {
          enabled: true,
          provider: 'local',
          ...(draft.visionProviderName.trim() ? { providerName: draft.visionProviderName.trim() } : {}),
          model: draft.visionModel.trim(),
          endpoint: draft.visionEndpoint.trim(),
          ...(draft.visionSecretRef.trim() ? { secretRef: draft.visionSecretRef.trim() } : {}),
          maxTokens: visionMaxTokens,
        };

  const trProvider: DigestionTranscriptionMode = draft.transcriptionEnabled
    ? (draft.transcriptionProvider === 'external' ? 'external' : 'local')
    : 'off';

  return {
    embeddings: draft.embeddingsProvider === 'external'
      ? {
          mode: draft.embeddingsMode,
          provider: 'external',
          providerName: draft.embeddingsProviderName.trim(),
          endpoint: draft.embeddingsEndpoint.trim(),
          egressRule: draft.embeddingsEgressRule.trim(),
          secretRef: draft.embeddingsSecretRef.trim(),
        }
      : {
          mode: draft.embeddingsMode,
          provider: 'local',
        },
    ocr: ocrPayload,
    vision: visionPayload,
    transcription: trProvider === 'external'
      ? {
          enabled: true,
          provider: 'external',
          providerName: draft.transcriptionProviderName.trim(),
          model: draft.transcriptionModel.trim(),
          endpoint: draft.transcriptionEndpoint.trim(),
          egressRule: draft.transcriptionEgressRule.trim(),
          secretRef: draft.transcriptionSecretRef.trim(),
          maxMinutesPerFile: Number(draft.transcriptionMaxMinutesPerFile) || 60,
          maxMinutesPerDay: Number(draft.transcriptionMaxMinutesPerDay) || 240,
        }
      : trProvider === 'local'
        ? {
            enabled: true,
            provider: 'local',
            ...(draft.transcriptionEndpoint.trim() ? { endpoint: draft.transcriptionEndpoint.trim() } : {}),
            ...(draft.transcriptionSecretRef.trim() ? { secretRef: draft.transcriptionSecretRef.trim() } : {}),
            maxMinutesPerFile: Number(draft.transcriptionMaxMinutesPerFile) || 60,
            maxMinutesPerDay: Number(draft.transcriptionMaxMinutesPerDay) || 240,
          }
        : {
            enabled: false,
            provider: 'off',
            maxMinutesPerFile: Number(draft.transcriptionMaxMinutesPerFile) || 60,
            maxMinutesPerDay: Number(draft.transcriptionMaxMinutesPerDay) || 240,
          },
  };
}

/**
 * Administration -> Digestion page (ATT-B5, design §6.1 / §8 / §10; E1259).
 *
 * Lets administrators inspect and change deployment-wide embeddings, OCR, and
 * transcription configuration with explicit content-leaving preview warnings and
 * single-use step-up confirmation. Secret values are never entered or stored.
 */
export function KnowledgeDigestionAdminPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [sources, setSources] = useState<DigestionSourceView[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [draft, setDraft] = useState<FormDraft | null>(null);
  const [preview, setPreview] = useState<DigestionPreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const { askForToken, retryDialog } = useStepUpRetry(
    'Confirm your identity to commit these deployment digestion settings.',
  );

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const list = await loadDigestionSources(signal);
      setSources(list);
      const requested = searchParams.get('source');
      const chosen = (requested && list.find((s) => s.id === requested)) || list[0] || null;
      if (chosen) {
        setSelectedId(chosen.id);
        setDraft(draftFromSource(chosen));
      } else {
        setSelectedId('');
        setDraft(null);
      }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      setError(e instanceof Error ? e.message : 'Failed to load digestion settings');
    } finally {
      setLoading(false);
    }
  }, [searchParams]);

  useEffect(() => {
    const ctrl = new AbortController();
    void refresh(ctrl.signal);
    return () => ctrl.abort();
  }, [refresh]);

  const currentSource = useMemo(
    () => sources.find((s) => s.id === selectedId) ?? null,
    [sources, selectedId],
  );

  const currentBadges = useMemo(() => {
    if (!currentSource) return [];
    const ocr = currentSource.settings.ocr;
    const vis = currentSource.settings.vision;
    return honestBadgesFromDescriptor({
      ocr: ocr.enabled,
      ...(ocr.enabled && ocr.provider && ocr.provider !== 'tesseract'
        ? { ocrProvider: ocr.providerName ?? ocr.provider }
        : {}),
      ocrLanguages: ocr.languages,
      captions: vis?.enabled === true,
      ...(vis?.enabled ? { visionProvider: vis.providerName ?? vis.provider } : {}),
      ...(vis?.enabled && vis.model ? { visionModel: vis.model } : {}),
      layout: currentSource.layout,
      embeddings: currentSource.settings.embeddings.mode,
      embeddingsExternal: currentSource.settings.embeddings.provider === 'external',
      embeddingsProvider: currentSource.settings.embeddings.providerName,
      transcription: currentSource.settings.transcription.provider,
      transcriptionExternal:
        currentSource.settings.transcription.enabled
        && currentSource.settings.transcription.provider === 'external',
      transcriptionProvider: currentSource.settings.transcription.providerName ?? undefined,
    });
  }, [currentSource]);

  const onSelectSource = (id: string) => {
    setSelectedId(id);
    setPreview(null);
    setError(null);
    setNotice(null);
    setSearchParams({ source: id }, { replace: true });
    const next = sources.find((s) => s.id === id);
    if (next) setDraft(draftFromSource(next));
  };

  const handlePreview = async () => {
    if (!currentSource || !draft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await previewDigestionSettings(currentSource.id, payloadFromDraft(draft));
      setPreview(result);
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : 'Failed to preview changes');
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!currentSource || !draft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const bodyPayload = payloadFromDraft(draft);
      const attempt = await sendWithStepUpRetry(
        (token) => sendDigestionSettingsUpdate(currentSource.id, bodyPayload, currentSource.revision, token),
        '',
        { action: DIGESTION_STEP_UP_ACTION, targetId: currentSource.id.toLowerCase() },
        askForToken,
      );
      if (!attempt.response.ok) {
        const msg = (attempt.body as { message?: string } | null)?.message || 'Failed to save digestion settings';
        setError(msg);
        return;
      }
      setPreview(null);
      setNotice(`Saved digestion settings for ${currentSource.name}.`);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save digestion settings');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="digestion-admin-page">
      <header className="digestion-admin-header">
        <h1>Digestion Settings</h1>
        <p className="digestion-admin-subtitle">
          Configure deployment embeddings, OCR, image captioning (Vision), and transcription policies (E1259 / E1516). External providers stay off by default and always require preview, an egress allow rule, a named secret reference, and step-up confirmation.
        </p>
      </header>

      <RequestStatus loading={loading} label="Loading deployment digestion settings..." />
      {error && <div role="alert" className="digestion-admin-error">{error}</div>}
      {notice && <div role="status" className="digestion-admin-notice">{notice}</div>}

      {!loading && sources.length === 0 && (
        <div className="digestion-admin-card">
          <p className="digestion-admin-hint">
            No document-capable knowledge sources are currently registered.
          </p>
        </div>
      )}

      {currentSource && draft && (
        <section className="digestion-admin-card" aria-labelledby="digestion-source-heading">
          <h2 id="digestion-source-heading">{currentSource.name}</h2>
          {sources.length > 1 && (
            <div className="digestion-admin-field">
              <label htmlFor="digestion-source-select">Knowledge source</label>
              <Select
                id="digestion-source-select"
                value={currentSource.id}
                onChange={(e) => onSelectSource(e.target.value)}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} ({s.slug})</option>
                ))}
              </Select>
            </div>
          )}

          <div className="digestion-admin-badges" data-testid="digestion-admin-badges">
            {currentBadges.map((badge) => (
              <span key={badge.label} className={`digestion-admin-badge digestion-admin-badge--${badge.tone}`}>
                {badge.label}
              </span>
            ))}
          </div>

          <h3>Semantic Embeddings</h3>
          <div className="digestion-admin-grid">
            <div className="digestion-admin-field">
              <label htmlFor="digestion-embeddings-mode">Embeddings mode</label>
              <Select
                id="digestion-embeddings-mode"
                value={draft.embeddingsMode}
                onChange={(e) => {
                  setPreview(null);
                  setDraft({ ...draft, embeddingsMode: e.target.value as DigestionEmbeddingsMode });
                }}
              >
                <option value="off">Off (word search only)</option>
                <option value="text">Text embeddings (default)</option>
                <option value="multimodal">Multimodal (text, image, audio)</option>
              </Select>
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-embeddings-provider">Embeddings provider</label>
              <Select
                id="digestion-embeddings-provider"
                value={draft.embeddingsProvider}
                onChange={(e) => {
                  setPreview(null);
                  setDraft({ ...draft, embeddingsProvider: e.target.value as 'local' | 'external' });
                }}
              >
                <option value="local">Local (EmbeddingGemma 2 — nothing leaves)</option>
                <option value="external">External API (requires E1259 three acts)</option>
              </Select>
            </div>
          </div>

          {draft.embeddingsProvider === 'external' && (
            <div className="digestion-admin-grid" data-testid="embeddings-external-fields">
              <div className="digestion-admin-field">
                <label htmlFor="digestion-emb-provider-name">Embeddings provider name</label>
                <input
                  id="digestion-emb-provider-name"
                  type="text"
                  value={draft.embeddingsProviderName === 'embeddinggemma-2' ? '' : draft.embeddingsProviderName}
                  placeholder="gemini-embedding-2"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, embeddingsProviderName: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-emb-endpoint">HTTPS endpoint</label>
                <input
                  id="digestion-emb-endpoint"
                  type="url"
                  value={draft.embeddingsEndpoint}
                  placeholder="https://generativelanguage.googleapis.com/"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, embeddingsEndpoint: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-emb-egress">Egress allow rule</label>
                <input
                  id="digestion-emb-egress"
                  type="text"
                  value={draft.embeddingsEgressRule}
                  placeholder="relaybrain-prod-egress"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, embeddingsEgressRule: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-emb-secret-ref">Secret reference (never a key)</label>
                <input
                  id="digestion-emb-secret-ref"
                  type="text"
                  value={draft.embeddingsSecretRef}
                  placeholder="secret-ref:prod/gemini-embeddings"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, embeddingsSecretRef: e.target.value }); }}
                />
              </div>
            </div>
          )}

          <h3>OCR Extraction</h3>
          <div className="digestion-admin-grid">
            <label className="digestion-admin-checkbox" htmlFor="digestion-ocr-enabled">
              <input
                id="digestion-ocr-enabled"
                type="checkbox"
                checked={draft.ocrEnabled}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrEnabled: e.target.checked }); }}
              />
              Enable OCR for scanned PDFs and images
            </label>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-ocr-provider">OCR provider</label>
              <Select
                id="digestion-ocr-provider"
                value={draft.ocrEnabled ? draft.ocrProvider : 'tesseract'}
                disabled={!draft.ocrEnabled}
                onChange={(e) => {
                  setPreview(null);
                  setDraft({ ...draft, ocrProvider: e.target.value as DigestionOcrProvider });
                }}
              >
                <option value="tesseract">Local Tesseract (default)</option>
                <option value="local">Local OpenAI-compatible / OCR endpoint</option>
                <option value="external">External HTTPS API (requires E1259 three acts)</option>
              </Select>
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-ocr-languages">OCR languages (comma-separated)</label>
              <input
                id="digestion-ocr-languages"
                type="text"
                value={draft.ocrLanguagesText}
                placeholder="eng, pol"
                onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrLanguagesText: e.target.value }); }}
              />
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-ocr-mode">OCR protocol mode</label>
              <Select
                id="digestion-ocr-mode"
                value={draft.ocrMode}
                disabled={!draft.ocrEnabled || draft.ocrProvider === 'tesseract'}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrMode: e.target.value as DigestionOcrMode }); }}
              >
                <option value="openai-vision">OpenAI Vision (`chat/completions`)</option>
                <option value="ocr-json">Structured OCR JSON (`/ocr`)</option>
              </Select>
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-ocr-max-pages">Max OCR pages per PDF (1–32)</label>
              <input
                id="digestion-ocr-max-pages"
                type="number"
                min={1}
                max={32}
                value={draft.ocrMaxPages}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrMaxPages: e.target.value }); }}
              />
            </div>
          </div>

          {draft.ocrEnabled && draft.ocrProvider !== 'tesseract' && (
            <div
              className="digestion-admin-grid"
              data-testid={draft.ocrProvider === 'external' ? 'ocr-external-fields' : 'ocr-local-fields'}
            >
              <div className="digestion-admin-field">
                <label htmlFor="digestion-ocr-provider-name">
                  {draft.ocrProvider === 'external' ? 'OCR provider name' : 'OCR provider label (optional)'}
                </label>
                <input
                  id="digestion-ocr-provider-name"
                  type="text"
                  value={draft.ocrProviderName}
                  placeholder={draft.ocrProvider === 'external' ? 'mistral-ocr' : 'local-vlm-ocr'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrProviderName: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-ocr-model">OCR model</label>
                <input
                  id="digestion-ocr-model"
                  type="text"
                  value={draft.ocrModel}
                  placeholder={draft.ocrProvider === 'external' ? 'mistral-ocr-latest' : 'qwen2.5-vl-7b'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrModel: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-ocr-endpoint">
                  {draft.ocrProvider === 'external' ? 'OCR HTTPS endpoint' : 'OCR local HTTP(S) endpoint'}
                </label>
                <input
                  id="digestion-ocr-endpoint"
                  type="url"
                  value={draft.ocrEndpoint}
                  placeholder={draft.ocrProvider === 'external' ? 'https://api.mistral.ai/v1' : 'http://127.0.0.1:8080/v1'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrEndpoint: e.target.value }); }}
                />
              </div>
              {draft.ocrProvider === 'external' && (
                <div className="digestion-admin-field">
                  <label htmlFor="digestion-ocr-egress">OCR egress allow rule</label>
                  <input
                    id="digestion-ocr-egress"
                    type="text"
                    value={draft.ocrEgressRule}
                    placeholder="relaybrain-prod-ocr-egress"
                    onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrEgressRule: e.target.value }); }}
                  />
                </div>
              )}
              <div className="digestion-admin-field">
                <label htmlFor="digestion-ocr-secret-ref">
                  {draft.ocrProvider === 'external' ? 'OCR secret reference (never a key)' : 'OCR secret reference (optional)'}
                </label>
                <input
                  id="digestion-ocr-secret-ref"
                  type="text"
                  value={draft.ocrSecretRef}
                  placeholder={draft.ocrProvider === 'external' ? 'secret-ref:prod/mistral-ocr' : 'secret-ref:local/ocr'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, ocrSecretRef: e.target.value }); }}
                />
              </div>
            </div>
          )}

          <h3>Image Analytics &amp; Vision Captioning</h3>
          <div className="digestion-admin-grid" data-testid="vision-settings-section">
            <label className="digestion-admin-checkbox" htmlFor="digestion-vision-enabled">
              <input
                id="digestion-vision-enabled"
                type="checkbox"
                checked={draft.visionEnabled}
                onChange={(e) => {
                  setPreview(null);
                  const checked = e.target.checked;
                  setDraft({
                    ...draft,
                    visionEnabled: checked,
                    visionProvider: checked ? (draft.visionProvider === 'off' ? 'local' : draft.visionProvider) : 'off',
                  });
                }}
              />
              Enable image analytics &amp; captioning (off by default)
            </label>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-vision-provider">Vision provider</label>
              <Select
                id="digestion-vision-provider"
                value={draft.visionEnabled ? (draft.visionProvider === 'off' ? 'local' : draft.visionProvider) : 'off'}
                disabled={!draft.visionEnabled}
                onChange={(e) => {
                  setPreview(null);
                  const val = e.target.value as DigestionVisionProvider;
                  setDraft({
                    ...draft,
                    visionEnabled: val !== 'off',
                    visionProvider: val,
                  });
                }}
              >
                <option value="off">Off — images not captioned</option>
                <option value="local">Local VLM endpoint (HTTP/HTTPS)</option>
                <option value="external">External HTTPS API (requires E1259 three acts)</option>
              </Select>
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-vision-max-tokens">Max caption tokens (64–2048)</label>
              <input
                id="digestion-vision-max-tokens"
                type="number"
                min={64}
                max={2048}
                value={draft.visionMaxTokens}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, visionMaxTokens: e.target.value }); }}
              />
            </div>
          </div>

          {draft.visionEnabled && draft.visionProvider !== 'off' && (
            <div
              className="digestion-admin-grid"
              data-testid={draft.visionProvider === 'external' ? 'vision-external-fields' : 'vision-local-fields'}
            >
              <div className="digestion-admin-field">
                <label htmlFor="digestion-vision-provider-name">
                  {draft.visionProvider === 'external' ? 'Vision provider name' : 'Vision provider label (optional)'}
                </label>
                <input
                  id="digestion-vision-provider-name"
                  type="text"
                  value={draft.visionProviderName}
                  placeholder={draft.visionProvider === 'external' ? 'openai' : 'local-vlm'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, visionProviderName: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-vision-model">Vision model</label>
                <input
                  id="digestion-vision-model"
                  type="text"
                  value={draft.visionModel}
                  placeholder={draft.visionProvider === 'external' ? 'gpt-4o-mini' : 'qwen2.5-vl-7b'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, visionModel: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-vision-endpoint">
                  {draft.visionProvider === 'external' ? 'Vision HTTPS endpoint' : 'Vision local HTTP(S) endpoint'}
                </label>
                <input
                  id="digestion-vision-endpoint"
                  type="url"
                  value={draft.visionEndpoint}
                  placeholder={draft.visionProvider === 'external' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8080/v1'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, visionEndpoint: e.target.value }); }}
                />
              </div>
              {draft.visionProvider === 'external' && (
                <div className="digestion-admin-field">
                  <label htmlFor="digestion-vision-egress">Vision egress allow rule</label>
                  <input
                    id="digestion-vision-egress"
                    type="text"
                    value={draft.visionEgressRule}
                    placeholder="relaybrain-prod-vision-egress"
                    onChange={(e) => { setPreview(null); setDraft({ ...draft, visionEgressRule: e.target.value }); }}
                  />
                </div>
              )}
              <div className="digestion-admin-field">
                <label htmlFor="digestion-vision-secret-ref">
                  {draft.visionProvider === 'external' ? 'Vision secret reference (never a key)' : 'Vision secret reference (optional)'}
                </label>
                <input
                  id="digestion-vision-secret-ref"
                  type="text"
                  value={draft.visionSecretRef}
                  placeholder={draft.visionProvider === 'external' ? 'secret-ref:prod/openai-vision' : 'secret-ref:local/vlm'}
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, visionSecretRef: e.target.value }); }}
                />
              </div>
            </div>
          )}

          <h3>Audio &amp; Video Transcription</h3>
          <div className="digestion-admin-grid">
            <label className="digestion-admin-checkbox" htmlFor="digestion-tr-enabled">
              <input
                id="digestion-tr-enabled"
                type="checkbox"
                checked={draft.transcriptionEnabled}
                onChange={(e) => {
                  setPreview(null);
                  const checked = e.target.checked;
                  setDraft({
                    ...draft,
                    transcriptionEnabled: checked,
                    transcriptionProvider: checked ? (draft.transcriptionProvider === 'off' ? 'local' : draft.transcriptionProvider) : 'off',
                  });
                }}
              />
              Enable audio &amp; video soundtrack transcription (off by default)
            </label>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-tr-provider">Transcription provider</label>
              <Select
                id="digestion-tr-provider"
                value={draft.transcriptionEnabled ? (draft.transcriptionProvider === 'off' ? 'local' : draft.transcriptionProvider) : 'off'}
                disabled={!draft.transcriptionEnabled}
                onChange={(e) => {
                  setPreview(null);
                  const val = e.target.value as DigestionTranscriptionMode;
                  setDraft({
                    ...draft,
                    transcriptionEnabled: val !== 'off',
                    transcriptionProvider: val,
                  });
                }}
              >
                <option value="off">Off — not transcribed</option>
                <option value="local">Local (speaches faster-whisper-small)</option>
                <option value="external">External API (requires E1259 three acts)</option>
              </Select>
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-tr-max-file">Max minutes per file</label>
              <input
                id="digestion-tr-max-file"
                type="number"
                min={1}
                max={1440}
                value={draft.transcriptionMaxMinutesPerFile}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionMaxMinutesPerFile: e.target.value }); }}
              />
            </div>
            <div className="digestion-admin-field">
              <label htmlFor="digestion-tr-max-day">Max minutes per day</label>
              <input
                id="digestion-tr-max-day"
                type="number"
                min={1}
                max={10080}
                value={draft.transcriptionMaxMinutesPerDay}
                onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionMaxMinutesPerDay: e.target.value }); }}
              />
            </div>
          </div>

          {draft.transcriptionEnabled && draft.transcriptionProvider === 'local' && (
            <div className="digestion-admin-grid" data-testid="transcription-local-fields">
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-local-endpoint">Transcription local HTTP(S) endpoint (optional)</label>
                <input
                  id="digestion-tr-local-endpoint"
                  type="url"
                  value={draft.transcriptionEndpoint}
                  placeholder="http://speaches:8000/v1"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionEndpoint: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-local-secret-ref">Transcription secret reference (optional)</label>
                <input
                  id="digestion-tr-local-secret-ref"
                  type="text"
                  value={draft.transcriptionSecretRef}
                  placeholder="secret-ref:local/speaches"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionSecretRef: e.target.value }); }}
                />
              </div>
            </div>
          )}

          {draft.transcriptionEnabled && draft.transcriptionProvider === 'external' && (
            <div className="digestion-admin-grid" data-testid="transcription-external-fields">
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-provider-name">Transcription provider name</label>
                <input
                  id="digestion-tr-provider-name"
                  type="text"
                  value={draft.transcriptionProviderName}
                  placeholder="openai"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionProviderName: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-model">Transcription model</label>
                <input
                  id="digestion-tr-model"
                  type="text"
                  value={draft.transcriptionModel}
                  placeholder="whisper-1"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionModel: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-endpoint">Transcription HTTPS endpoint</label>
                <input
                  id="digestion-tr-endpoint"
                  type="url"
                  value={draft.transcriptionEndpoint}
                  placeholder="https://api.openai.com/"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionEndpoint: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-egress">Transcription egress allow rule</label>
                <input
                  id="digestion-tr-egress"
                  type="text"
                  value={draft.transcriptionEgressRule}
                  placeholder="relaybrain-prod-edge-firewall"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionEgressRule: e.target.value }); }}
                />
              </div>
              <div className="digestion-admin-field">
                <label htmlFor="digestion-tr-secret-ref">Transcription secret reference</label>
                <input
                  id="digestion-tr-secret-ref"
                  type="text"
                  value={draft.transcriptionSecretRef}
                  placeholder="secret-ref:prod/openai-asr"
                  onChange={(e) => { setPreview(null); setDraft({ ...draft, transcriptionSecretRef: e.target.value }); }}
                />
              </div>
            </div>
          )}

          {preview && (
            <div className="digestion-preview-panel" role="region" aria-label="Digestion settings preview" data-testid="digestion-preview-panel">
              <h3>Preview before saving</h3>
              <div className="digestion-admin-badges">
                {preview.badges.map((b) => (
                  <span key={b} className="digestion-admin-badge">{b}</span>
                ))}
              </div>
              <ul className="digestion-preview-warnings">
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
              <div className="digestion-admin-actions">
                <Button variant="primary" disabled={busy} onClick={() => void handleCommit()}>
                  Confirm &amp; save with step-up
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => setPreview(null)}>
                  Cancel preview
                </Button>
              </div>
            </div>
          )}

          {!preview && (
            <div className="digestion-admin-actions">
              <Button variant="primary" disabled={busy} onClick={() => void handlePreview()}>
                Preview changes
              </Button>
            </div>
          )}
        </section>
      )}

      {retryDialog}
    </div>
  );
}
