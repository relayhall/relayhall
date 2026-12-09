import { validateDescriptor } from '../utils/serviceDescriptor';
import {
  KnowledgeDigestionError,
  defaultDigestionSettings,
  descriptorDigestionFromSettings,
  honestDigestionBadges,
  previewDigestionWarnings,
  validateDigestionInput,
} from '../services/KnowledgeDigestionSettingsService';

const BASE_DESCRIPTOR = {
  options: [],
  units: [],
  knowledgeSource: {
    protocol_version: 2,
    compartment_mode: 'dynamic-opaque',
    classes: [{ key: 'documents', content: 'mixed' }],
    compartments: [],
    categories: ['kb:public'],
    write: {
      protocol_version: 1,
      kinds: ['note', 'document'],
      door_revision: 2,
      document: {
        maxBytes: 16 * 1024 * 1024,
        mediaTypes: ['application/pdf', 'text/plain'],
        digestion: {
          ocr: true,
          captions: false,
          layout: 'docling',
        },
      },
    },
  },
};

describe('ATT-B5 serviceDescriptor digestion validation', () => {
  it('accepts legacy 3-field digestion block as well as section 6.1 fields', () => {
    const legacy = validateDescriptor(BASE_DESCRIPTOR);
    expect(legacy.knowledgeSource?.write?.document?.digestion).toEqual({
      ocr: true,
      captions: false,
      layout: 'docling',
    });

    const widened = validateDescriptor({
      ...BASE_DESCRIPTOR,
      knowledgeSource: {
        ...BASE_DESCRIPTOR.knowledgeSource,
        write: {
          ...BASE_DESCRIPTOR.knowledgeSource.write,
          document: {
            ...BASE_DESCRIPTOR.knowledgeSource.write.document,
            digestion: {
              ocr: true,
              ocrProvider: 'mistral-ocr',
              ocrLanguages: ['eng', 'pol'],
              captions: true,
              visionProvider: 'openai',
              visionModel: 'gpt-4o-mini',
              layout: 'docling',
              embeddings: 'multimodal',
              embeddingsExternal: true,
              embeddingsProvider: 'gemini-embedding-2',
              transcription: 'external',
              transcriptionExternal: true,
              transcriptionProvider: 'openai',
              transcriptionModel: 'whisper-1',
              transcriptionMaxMinutesPerFile: 45,
              transcriptionMaxMinutesPerDay: 180,
            },
          },
        },
      },
    });
    expect(widened.knowledgeSource?.write?.document?.digestion.ocrProvider).toBe('mistral-ocr');
    expect(widened.knowledgeSource?.write?.document?.digestion.visionProvider).toBe('openai');
    expect(widened.knowledgeSource?.write?.document?.digestion.visionModel).toBe('gpt-4o-mini');
    expect(widened.knowledgeSource?.write?.document?.digestion.embeddingsProvider).toBe('gemini-embedding-2');
    expect(widened.knowledgeSource?.write?.document?.digestion.transcription).toBe('external');
  });

  it('rejects external flag without provider or with URL/secret-ref leakage in public descriptor', () => {
    const withBadProvider = (digestion: Record<string, unknown>) =>
      validateDescriptor({
        ...BASE_DESCRIPTOR,
        knowledgeSource: {
          ...BASE_DESCRIPTOR.knowledgeSource,
          write: {
            ...BASE_DESCRIPTOR.knowledgeSource.write,
            document: {
              ...BASE_DESCRIPTOR.knowledgeSource.write.document,
              digestion,
            },
          },
        },
      });

    expect(() =>
      withBadProvider({ ocr: true, captions: false, layout: 'docling', embeddings: 'text', embeddingsExternal: true }),
    ).toThrow(/embeddingsProvider/);

    expect(() =>
      withBadProvider({
        ocr: true,
        captions: false,
        layout: 'docling',
        embeddings: 'text',
        embeddingsExternal: true,
        embeddingsProvider: 'https://secret.example.com/',
      }),
    ).toThrow(/never a URL/);

    expect(() =>
      withBadProvider({
        ocr: true,
        captions: false,
        layout: 'docling',
        transcription: 'local',
        transcriptionProvider: 'secret-ref:prod/asr',
      }),
    ).toThrow(/never a URL/);

    expect(() =>
      withBadProvider({
        ocr: false,
        captions: false,
        layout: 'docling',
        ocrProvider: 'mistral-ocr',
      }),
    ).toThrow(/ocrProvider/);

    expect(() =>
      withBadProvider({
        ocr: true,
        captions: false,
        layout: 'docling',
        visionProvider: 'openai',
      }),
    ).toThrow(/visionProvider/);

    expect(() =>
      withBadProvider({
        ocr: true,
        captions: true,
        layout: 'docling',
        visionModel: 'https://models.example.com/vl',
      }),
    ).toThrow(/never a URL/);

    expect(() =>
      withBadProvider({
        ocr: true,
        captions: false,
        layout: 'docling',
        ocrEndpoint: 'https://ocr.example.com/v1',
      }),
    ).toThrow(/Unknown field 'ocrEndpoint'/);
  });
});

describe('ATT-B5 KnowledgeDigestionSettingsService validation, badges, and E1259 checks', () => {
  it('defaults to local embeddings (text), OCR enabled (eng/pol), and transcription off', () => {
    const defaults = defaultDigestionSettings();
    expect(defaults.embeddings.mode).toBe('text');
    expect(defaults.embeddings.provider).toBe('local');
    expect(defaults.ocr.enabled).toBe(true);
    expect(defaults.ocr.languages).toEqual(['eng', 'pol']);
    expect(defaults.transcription.enabled).toBe(false);
    expect(defaults.transcription.provider).toBe('off');
    expect(honestDigestionBadges(defaults)).toEqual(['text search (local)', 'not transcribed (off)']);
  });

  it('produces honest badges for word-search-only, external embeddings, and transcription off', () => {
    const wordOnly = validateDigestionInput({ embeddings: { mode: 'off', provider: 'local' } });
    expect(honestDigestionBadges(wordOnly)).toContain('word search only');
    expect(honestDigestionBadges(wordOnly)).toContain('not transcribed (off)');
    expect(previewDigestionWarnings(wordOnly)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('word search only'),
        expect.stringContaining('not transcribed'),
      ]),
    );

    const ext = validateDigestionInput({
      embeddings: {
        mode: 'multimodal',
        provider: 'external',
        providerName: 'gemini-embedding-2',
        endpoint: 'https://generativelanguage.googleapis.com/',
        egressRule: 'relaybrain-prod-kf-egress',
        secretRef: 'secret-ref:prod/gemini',
      },
      transcription: {
        enabled: true,
        provider: 'external',
        providerName: 'openai',
        model: 'whisper-1',
        endpoint: 'https://api.openai.com/',
        egressRule: 'relaybrain-prod-edge-firewall',
        secretRef: 'secret-ref:prod/openai',
      },
    });
    expect(honestDigestionBadges(ext)).toEqual(['sent to gemini-embedding-2', 'sent to openai']);
    const warnings = previewDigestionWarnings(ext);
    expect(warnings.some((w) => w.includes('sent to gemini-embedding-2') && w.includes('cannot erase'))).toBe(true);
    expect(warnings.some((w) => w.includes('sent to openai (whisper-1)'))).toBe(true);
    const desc = descriptorDigestionFromSettings(ext, 'docling');
    expect(desc.embeddingsExternal).toBe(true);
    expect(desc.embeddingsProvider).toBe('gemini-embedding-2');
    expect(JSON.stringify(desc)).not.toContain('secret-ref:');
    expect(JSON.stringify(desc)).not.toContain('relaybrain-prod-kf-egress');
  });

  it('enforces E1259: forbids inline secrets and requires egressRule + secretRef + https endpoint for external providers', () => {
    expect(() =>
      validateDigestionInput({
        embeddings: {
          mode: 'text',
          provider: 'external',
          providerName: 'gemini-embedding-2',
          endpoint: 'https://generativelanguage.googleapis.com/',
          egressRule: 'relaybrain-prod-kf-egress',
          secretRef: 'secret-ref:prod/gemini',
          apiKey: 'AIza-inline-forbidden',
        },
      }),
    ).toThrow(KnowledgeDigestionError);

    expect(() =>
      validateDigestionInput({
        embeddings: {
          mode: 'text',
          provider: 'external',
          providerName: 'gemini-embedding-2',
          endpoint: 'https://generativelanguage.googleapis.com/',
          secretRef: 'secret-ref:prod/gemini',
        },
      }),
    ).toThrow(/egress allow rule/);

    expect(() =>
      validateDigestionInput({
        embeddings: {
          mode: 'text',
          provider: 'external',
          providerName: 'gemini-embedding-2',
          endpoint: 'https://generativelanguage.googleapis.com/',
          egressRule: 'relaybrain-prod-kf-egress',
        },
      }),
    ).toThrow(/secret reference/);

    expect(() =>
      validateDigestionInput({
        embeddings: {
          mode: 'text',
          provider: 'external',
          providerName: 'gemini-embedding-2',
          endpoint: 'http://insecure.example.com/',
          egressRule: 'relaybrain-prod-kf-egress',
          secretRef: 'secret-ref:prod/gemini',
        },
      }),
    ).toThrow(/https/);
  });
});
