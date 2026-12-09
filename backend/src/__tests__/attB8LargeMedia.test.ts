jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  validateDescriptor,
  DescriptorError,
  DESCRIPTOR_DOCUMENT_MAX_BYTES,
  DESCRIPTOR_MEDIA_MAX_BYTES,
  DESCRIPTOR_MEDIA_MIN_BYTES,
  DESCRIPTOR_MEDIA_MEDIA_TYPES,
} from '../utils/serviceDescriptor';
import { requiredScopeFor } from '../utils/scopeMap';
import {
  knowledgeMediaProposeUrl,
  parseKnowledgeDocumentProposeHeaders,
} from '../services/KnowledgeWriteExecutor';
import { validateV2KnowledgeContent } from '../services/KnowledgeGetExecutor';
import { normalizeKnowledgeFilter } from '../services/KnowledgeV2';
import {
  sealKnowledgeHandle,
  unsealKnowledgeHandle,
  resetKnowledgeHandleKeysetCache,
} from '../services/KnowledgeHandleSealer';

const COMP_ID = 'c1111111-1111-4111-8111-111111111111';

function makeValidWriteDescriptor(writePatch: Record<string, unknown> = {}) {
  return {
    options: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      classes: [{ key: 'docs', content: 'docs' }],
      compartments: [],
      categories: ['relaybrain:note', 'relaybrain:document', 'relaybrain:large-media'],
      write: {
        protocol_version: 1,
        kinds: ['note', 'document'],
        document: {
          maxBytes: DESCRIPTOR_DOCUMENT_MAX_BYTES,
          mediaTypes: ['text/plain', 'application/pdf'],
          digestion: { ocr: true, captions: true, layout: 'docling' },
        },
        ...writePatch,
      },
    },
  };
}

beforeEach(() => {
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({
    k: crypto.randomBytes(32).toString('base64'),
  });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'k';
  resetKnowledgeHandleKeysetCache();
});

describe('ATT-B8 Large media up to 256 MiB', () => {
  test('descriptor validates sibling write.media (1 MiB..256 MiB audio/video) while keeping write.document <= 16 MiB', () => {
    const valid = validateDescriptor(
      makeValidWriteDescriptor({
        media: {
          maxBytes: DESCRIPTOR_MEDIA_MAX_BYTES,
          mediaTypes: ['audio/wav', 'video/mp4'],
        },
      }),
    );
    expect(valid.knowledgeSource?.write?.document?.maxBytes).toBe(16_777_216);
    expect(valid.knowledgeSource?.write?.media).toEqual({
      maxBytes: 268_435_456,
      mediaTypes: ['audio/wav', 'video/mp4'],
    });

    // Normal document cap must remain strictly 16 MiB
    expect(() =>
      validateDescriptor(
        makeValidWriteDescriptor({
          document: {
            maxBytes: DESCRIPTOR_DOCUMENT_MAX_BYTES + 1,
            mediaTypes: ['application/pdf'],
            digestion: { ocr: true, captions: true, layout: 'docling' },
          },
        }),
      ),
    ).toThrow(DescriptorError);

    // Media cap bounds and audio/video-only enforcement
    for (const badMedia of [
      { maxBytes: DESCRIPTOR_MEDIA_MIN_BYTES - 1, mediaTypes: ['audio/wav'] },
      { maxBytes: DESCRIPTOR_MEDIA_MAX_BYTES + 1, mediaTypes: ['audio/wav'] },
      { maxBytes: 16_777_216, mediaTypes: ['application/pdf'] },
      { maxBytes: 16_777_216, mediaTypes: ['text/plain'] },
      { maxBytes: 16_777_216, mediaTypes: [] },
      { maxBytes: 16_777_216, mediaTypes: ['audio/wav', 'audio/wav'] },
    ]) {
      expect(() =>
        validateDescriptor(makeValidWriteDescriptor({ media: badMedia })),
      ).toThrow(DescriptorError);
    }
  });

  test('lifecycle-state-digest.py stays in exact parity with serviceDescriptor write.media constants', () => {
    const pyPath = path.resolve(__dirname, '../../../scripts/lifecycle-state-digest.py');
    const pyText = fs.readFileSync(pyPath, 'utf8');
    expect(pyText).toContain('DESCRIPTOR_DOCUMENT_MAX_BYTES = 16_777_216');
    expect(pyText).toContain('DESCRIPTOR_MEDIA_MAX_BYTES = 268_435_456');
    for (const mt of DESCRIPTOR_MEDIA_MEDIA_TYPES) {
      expect(pyText).toContain(`"${mt}"`);
    }
  });

  test('scopeMap, media propose URL, and parseKnowledgeDocumentProposeHeaders enforce 16 MiB doc vs 256 MiB audio/video media split', () => {
    expect(requiredScopeFor('PUT', '/knowledge-writes/media/propose')).toBe('knowledge-documents:write');
    expect(knowledgeMediaProposeUrl('https://brain.internal:8765/knowledge/write')).toBe(
      'https://brain.internal:8765/knowledge/write/media/propose',
    );

    const sha = 'a'.repeat(64);
    const metaHeader = (mediaType: string) =>
      Buffer.from(JSON.stringify({ media_type: mediaType, original_filename: 'clip.bin' })).toString('base64url');
    const makeHeaders = (length: number, mediaType: string) => ({
      'content-type': 'application/octet-stream',
      'content-length': String(length),
      'x-rh-document-sha256': sha,
      'x-rh-document-meta': metaHeader(mediaType),
    });

    // Document class caps at 16 MiB even for audio/wav
    expect(parseKnowledgeDocumentProposeHeaders(makeHeaders(16_777_216, 'application/pdf'), 'document').declaredLength).toBe(16_777_216);
    expect(() => parseKnowledgeDocumentProposeHeaders(makeHeaders(16_777_217, 'application/pdf'), 'document')).toThrow();
    expect(() => parseKnowledgeDocumentProposeHeaders(makeHeaders(16_777_217, 'audio/wav'), 'document')).toThrow();

    // Media class accepts audio/video up to 256 MiB, rejects 0-byte, >256 MiB, and non-audio/video
    const okMedia = parseKnowledgeDocumentProposeHeaders(makeHeaders(268_435_456, 'video/mp4'), 'media');
    expect(okMedia.declaredLength).toBe(268_435_456);
    expect(okMedia.mediaType).toBe('video/mp4');
    expect(() => parseKnowledgeDocumentProposeHeaders(makeHeaders(0, 'audio/wav'), 'media')).toThrow();
    expect(() => parseKnowledgeDocumentProposeHeaders(makeHeaders(268_435_457, 'audio/wav'), 'media')).toThrow();
    expect(() => parseKnowledgeDocumentProposeHeaders(makeHeaders(1_048_576, 'application/pdf'), 'media')).toThrow();
  });

  test('validateV2KnowledgeContent validates fileSha256 when present and keeps continuation bound to manifest sha256', () => {
    const f = normalizeKnowledgeFilter(['docs'], ['relaybrain:large-media']);
    const payload = unsealKnowledgeHandle(sealKnowledgeHandle({ s: COMP_ID, c: COMP_ID, r: 'doc:media', dv: 1, f }));
    const part1 = Buffer.from('MEDIA-PART-1');
    const whole = Buffer.from('MEDIA-PART-1MEDIA-PART-2');
    const wholeSha = crypto.createHash('sha256').update(whole).digest('hex');
    const singleSha = crypto.createHash('sha256').update(part1).digest('hex');
    const manifestSha = 'm'.repeat(64).replace(/m/g, 'b');

    // Single-window large-media answer verifies against fileSha256 and returns wholeSha
    const single = validateV2KnowledgeContent(
      {
        status: 'content',
        content_base64: part1.toString('base64'),
        sha256: manifestSha,
        fileSha256: singleSha,
        offset: 0,
        byteLength: part1.length,
        totalBytes: part1.length,
        truncated: false,
        compartment: { id: COMP_ID },
        contentKind: 'docs',
        category: 'relaybrain:large-media',
        retrieval: { status: 'complete', reasons: [] },
      },
      payload,
      0,
      undefined,
      ['relaybrain:large-media'],
    );
    expect(single).toMatchObject({ ok: true, sha256: singleSha });

    // Mismatched fileSha256 on single window fails closed
    const badSingle = validateV2KnowledgeContent(
      {
        status: 'content',
        content_base64: part1.toString('base64'),
        sha256: manifestSha,
        fileSha256: 'c'.repeat(64),
        offset: 0,
        byteLength: part1.length,
        totalBytes: part1.length,
        truncated: false,
        compartment: { id: COMP_ID },
        contentKind: 'docs',
        category: 'relaybrain:large-media',
        retrieval: { status: 'complete', reasons: [] },
      },
      payload,
      0,
      undefined,
      ['relaybrain:large-media'],
    );
    expect(badSingle).toMatchObject({ ok: false });

    // Multi-window binds continuation.h to manifestSha while returning fileSha256 as sha256
    const multi = validateV2KnowledgeContent(
      {
        status: 'content',
        content_base64: part1.toString('base64'),
        sha256: manifestSha,
        fileSha256: wholeSha,
        offset: 0,
        byteLength: part1.length,
        totalBytes: whole.length,
        truncated: true,
        compartment: { id: COMP_ID },
        contentKind: 'docs',
        category: 'relaybrain:large-media',
        retrieval: { status: 'complete', reasons: [] },
      },
      payload,
      0,
      undefined,
      ['relaybrain:large-media'],
    );
    expect(multi).toMatchObject({ ok: true, truncated: true, sha256: wholeSha });
    if (multi.ok && 'continuation' in multi && multi.continuation) {
      expect(unsealKnowledgeHandle(multi.continuation, 'continuation')).toMatchObject({
        h: manifestSha,
        next: part1.length,
      });
    } else {
      throw new Error('expected continuation token');
    }

    // Non-hex fileSha256 is rejected
    const badFormat = validateV2KnowledgeContent(
      {
        status: 'content',
        content_base64: part1.toString('base64'),
        sha256: manifestSha,
        fileSha256: 'not-a-sha256',
        offset: 0,
        byteLength: part1.length,
        totalBytes: whole.length,
        truncated: true,
        compartment: { id: COMP_ID },
        contentKind: 'docs',
        category: 'relaybrain:large-media',
        retrieval: { status: 'complete', reasons: [] },
      },
      payload,
      0,
      undefined,
      ['relaybrain:large-media'],
    );
    expect(badFormat).toMatchObject({ ok: false });
  });

  test('MCP registry never exposes a large-media upload tool (ATT-B11 boundary)', () => {
    const regText = fs.readFileSync(path.resolve(__dirname, '../mcp/registry.ts'), 'utf8');
    expect(regText).not.toContain('knowledge-writes/media/propose');
    expect(regText).not.toContain('relayhall_knowledge_media_propose');
    expect(regText).not.toContain('relayhall_knowledge_document_propose');
  });
});
