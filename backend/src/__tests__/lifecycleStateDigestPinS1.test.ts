import { execFileSync, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../db/connection', () => ({
  pool: {
    connect: jest.fn(),
    query: jest.fn(),
  },
}));

import { pool } from '../db/connection';
import { KNOWLEDGE_OWNER_PLANE_FIELDS } from '../services/ServiceRegistry';
import { validateDescriptor } from '../utils/serviceDescriptor';
import { ERROR_CLASS_NAMES, identifyCaughtFailure } from '../utils/failureClassification';
import {
  LIFECYCLE_MAX_ACCEPTED_STATES,
  LifecycleExportRefusedError,
  LIFECYCLE_STATE_OWNER_PLANE_FIELDS,
  atomicLifecycleWrite,
  buildCanonicalLifecycleStateJson,
  computeDescriptorContentHash,
  computeLifecycleStateDigest,
  computeServiceRowStateDigest,
  createLifecyclePayload,
  exportKnowledgeLifecycle,
  lifecycleExporterPinStatus,
  lifecyclePinStatusFor,
  normalizeLifecycleOwnerPlane,
  parseLifecycleJson,
  prepareLifecycleGeneration,
  resetLifecyclePinStatusForTests,
  validateLifecycleConfig,
  type LifecycleExportConfig,
  type LifecycleRows,
} from '../services/KnowledgeLifecycleExporter';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'docs/contracts/knowledge-v2/lifecycle-state-digest-v1.json');
const DIGEST_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/lifecycle-state-digest.py');

interface ValidVector {
  name: string;
  serviceId: string;
  descriptor: Record<string, unknown>;
  ownerPlane: Record<string, unknown>;
  expectedDescriptorContentHash: string;
  expectedCanonicalStateJson: string;
  expectedDigest: string;
}

interface SensitivityVector {
  name: string;
  base: string;
  serviceId?: string;
  descriptor?: Record<string, unknown>;
  ownerPlane?: Record<string, unknown>;
  ownerPlanePatch?: Record<string, unknown>;
  expectedDigest: string;
}

interface InvalidVector {
  name: string;
  serviceId: string;
  descriptor?: unknown;
  rawDescriptorJson?: string;
  ownerPlane?: unknown;
  rawOwnerPlaneJson?: string;
}

interface DigestContractFixture {
  contract: string;
  digestPattern: string;
  minAcceptedStates: number;
  maxAcceptedStates: number;
  ownerPlaneFields: string[];
  canonicalStateKeys: string[];
  valid: ValidVector[];
  sensitivity: SensitivityVector[];
  invalid: InvalidVector[];
}

const contractFixture: DigestContractFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const GROUP_A = '33333333-3333-4333-8333-333333333333';
const GROUP_B = '44444444-4444-4444-8444-444444444444';
const REV_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REV_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function shuffleObjectKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(shuffleObjectKeys) as unknown as T;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    const reversed: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      reversed[k] = shuffleObjectKeys(v);
    }
    return reversed as T;
  }
  return value;
}

function baseDescriptor() {
  return {
    options: [],
    knowledgeSource: {
      protocol_version: 2,
      compartment_mode: 'dynamic-opaque',
      classes: [
        { key: 'notes', label: 'Shared notes', content: 'docs' },
      ],
      categories: ['knowledge:note', 'knowledge:document'],
      write: {
        protocol_version: 1,
        kinds: ['note'],
      },
    },
  };
}

function baseSourceRow(): LifecycleRows['source'] {
  const descriptor = baseDescriptor();
  const descriptorContentHash = computeDescriptorContentHash(descriptor);
  return {
    id: SERVICE_ID,
    slug: 'relaybrain',
    status: 'published',
    retired_at: null,
    descriptor_retired_at: null,
    descriptor_content_hash: descriptorContentHash,
    revision: REV_1,
    knowledge_query_endpoint: 'https://source.example.org/knowledge/search',
    knowledge_get_endpoint: 'https://source.example.org/knowledge/get',
    knowledge_write_endpoint: 'https://source.example.org/knowledge/write',
    knowledge_core_credential_ref: 'knowledge-source/relaybrain',
    knowledge_claims_mode: 'asserted',
    knowledge_subject_mode: 'direct',
    knowledge_relevant_groups: [GROUP_A],
    knowledge_allowed_networks: ['198.51.100.0/24'],
    descriptor,
  };
}

function baseRows(): LifecycleRows {
  return {
    source: baseSourceRow(),
    accounts: [
      { id: ACCOUNT_ID, display_name: 'Alice Example', handle: 'alice', status: 'active', kind: 'human' },
    ],
    projects: [],
    groups: [{ id: GROUP_A }],
  };
}

function baseStateConfig(acceptedServiceStates: string[]): LifecycleExportConfig {
  return validateLifecycleConfig({
    enabled: true,
    sourceId: SERVICE_ID,
    sourceConfigVersion: 'cfg-v1',
    acceptedServiceStates,
    issuer: 'https://board.example.org/api',
    actorRef: 'relayhall-knowledge-exporter',
    accountIds: [ACCOUNT_ID],
    projectIds: [],
    projectGrants: [],
    personalConsents: [],
    keyRef: 'file:/etc/relayhall/lifecycle-key.pem',
    kid: 'lifecycle-20261114',
    outputPath: '/var/lib/relayhall-lifecycle/snapshot.jwt',
    generationPath: '/var/lib/relayhall-lifecycle/generation.json',
  });
}

describe('PIN S1 (card 4ab89a3c): lifecycle state digest, offline helper parity, and status record', () => {
  beforeEach(() => {
    resetLifecyclePinStatusForTests();
    jest.restoreAllMocks();
  });

  describe('shared contract fixture and owner-plane field list parity', () => {
    test('owner-plane field list matches ServiceRegistry.KNOWLEDGE_OWNER_PLANE_FIELDS and contract fixture', () => {
      expect(contractFixture.contract).toBe('lifecycle-state-digest-v1');
      expect([...LIFECYCLE_STATE_OWNER_PLANE_FIELDS]).toEqual([...KNOWLEDGE_OWNER_PLANE_FIELDS]);
      expect([...LIFECYCLE_STATE_OWNER_PLANE_FIELDS]).toEqual(contractFixture.ownerPlaneFields);
      expect(contractFixture.minAcceptedStates).toBe(1);
      expect(contractFixture.maxAcceptedStates).toBe(LIFECYCLE_MAX_ACCEPTED_STATES);
      expect(LIFECYCLE_MAX_ACCEPTED_STATES).toBe(2);
    });

    test('TypeScript and scripts/lifecycle-state-digest.py produce identical bytes and digests across all valid vectors', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-parity-'));
      try {
        expect(contractFixture.valid.length).toBeGreaterThanOrEqual(5);
        for (const [idx, vector] of contractFixture.valid.entries()) {
          const descHash = computeDescriptorContentHash(vector.descriptor);
          expect(descHash).toBe(vector.expectedDescriptorContentHash);

          const built = buildCanonicalLifecycleStateJson({
            serviceId: vector.serviceId,
            descriptor: vector.descriptor,
            ownerPlane: vector.ownerPlane,
          });
          expect(built.descriptorContentHash).toBe(vector.expectedDescriptorContentHash);
          expect(built.canonicalStateJson).toBe(vector.expectedCanonicalStateJson);
          expect(Object.keys(JSON.parse(built.canonicalStateJson))).toEqual(contractFixture.canonicalStateKeys);

          const tsDigestFromDescriptor = computeLifecycleStateDigest({
            serviceId: vector.serviceId,
            descriptor: vector.descriptor,
            ownerPlane: vector.ownerPlane,
          });
          const tsDigestFromHash = computeLifecycleStateDigest({
            serviceId: vector.serviceId,
            descriptorContentHash: vector.expectedDescriptorContentHash,
            ownerPlane: vector.ownerPlane,
          });
          expect(tsDigestFromDescriptor).toBe(vector.expectedDigest);
          expect(tsDigestFromHash).toBe(vector.expectedDigest);

          // Shuffled key order and upper-case UUID produce the exact same digest.
          const shuffledDesc = shuffleObjectKeys(vector.descriptor);
          const shuffledOwner = shuffleObjectKeys(vector.ownerPlane);
          expect(
            computeLifecycleStateDigest({
              serviceId: vector.serviceId.toUpperCase(),
              descriptor: shuffledDesc,
              ownerPlane: shuffledOwner,
            }),
          ).toBe(vector.expectedDigest);

          const descFile = path.join(tmpDir, `valid-${idx}-desc.json`);
          const ownerFile = path.join(tmpDir, `valid-${idx}-owner.json`);
          fs.writeFileSync(descFile, JSON.stringify(shuffledDesc, null, 2), 'utf8');
          fs.writeFileSync(ownerFile, JSON.stringify(shuffledOwner, null, 2), 'utf8');
          const pyOut = execFileSync(
            'python3',
            [DIGEST_SCRIPT_PATH, '--service-id', vector.serviceId.toUpperCase(), '--descriptor', descFile, '--owner-plane', ownerFile],
            { encoding: 'utf8' },
          );
          expect(pyOut).toBe(`${vector.expectedDigest}\n`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('every sensitivity vector changes the digest identically in TypeScript and Python', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-sens-'));
      try {
        const byName = new Map(contractFixture.valid.map((v) => [v.name, v]));
        expect(contractFixture.sensitivity.length).toBeGreaterThanOrEqual(10);
        for (const [idx, vector] of contractFixture.sensitivity.entries()) {
          const base = byName.get(vector.base);
          expect(base).toBeDefined();
          const effServiceId = vector.serviceId ?? base!.serviceId;
          const effDescriptor = vector.descriptor ?? base!.descriptor;
          const effOwnerPlane = vector.ownerPlane ?? {
            ...base!.ownerPlane,
            ...(vector.ownerPlanePatch ?? {}),
          };
          const tsDigest = computeLifecycleStateDigest({
            serviceId: effServiceId,
            descriptor: effDescriptor,
            ownerPlane: effOwnerPlane,
          });
          expect(tsDigest).toBe(vector.expectedDigest);
          expect(tsDigest).not.toBe(base!.expectedDigest);

          const descFile = path.join(tmpDir, `sens-${idx}-desc.json`);
          const ownerFile = path.join(tmpDir, `sens-${idx}-owner.json`);
          fs.writeFileSync(descFile, JSON.stringify(effDescriptor), 'utf8');
          fs.writeFileSync(ownerFile, JSON.stringify(effOwnerPlane), 'utf8');
          const pyOut = execFileSync(
            'python3',
            [DIGEST_SCRIPT_PATH, '--service-id', effServiceId, '--descriptor', descFile, '--owner-plane', ownerFile],
            { encoding: 'utf8' },
          );
          expect(pyOut).toBe(`${vector.expectedDigest}\n`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('every invalid vector fails closed in both TypeScript and scripts/lifecycle-state-digest.py', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-inv-'));
      try {
        expect(contractFixture.invalid.length).toBeGreaterThanOrEqual(20);
        for (const [idx, vector] of contractFixture.invalid.entries()) {
          const descText = vector.rawDescriptorJson !== undefined
            ? vector.rawDescriptorJson
            : JSON.stringify(vector.descriptor);
          const ownerText = vector.rawOwnerPlaneJson !== undefined
            ? vector.rawOwnerPlaneJson
            : JSON.stringify(vector.ownerPlane);

          expect(() => {
            const parsedDesc = parseLifecycleJson(descText);
            const parsedOwner = parseLifecycleJson(ownerText);
            computeLifecycleStateDigest({
              serviceId: vector.serviceId,
              descriptor: parsedDesc,
              ownerPlane: parsedOwner,
            });
          }).toThrow('LIFECYCLE_EXPORT_REFUSED');

          const descFile = path.join(tmpDir, `inv-${idx}-desc.json`);
          const ownerFile = path.join(tmpDir, `inv-${idx}-owner.json`);
          fs.writeFileSync(descFile, descText, 'utf8');
          fs.writeFileSync(ownerFile, ownerText, 'utf8');
          const proc = spawnSync(
            'python3',
            [DIGEST_SCRIPT_PATH, '--service-id', vector.serviceId, '--descriptor', descFile, '--owner-plane', ownerFile],
            { encoding: 'utf8' },
          );
          expect(proc.status).not.toBe(0);
          expect(proc.stdout).toBe('');
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('digestion v10 fields parity (ocrLanguages, embeddings*, transcription*)', () => {
    const baseV10Descriptor = () => ({
      options: [],
      knowledgeSource: {
        notes: {
          list: true,
          edges: true,
          links: true,
          backlinks: true,
          neighbourhood: true,
          protocol_version: 1,
        },
        write: {
          protocol_version: 1,
          kinds: ['note', 'document'],
          document: {
            maxBytes: 16_777_216,
            mediaTypes: [
              'application/pdf',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'image/png',
              'image/jpeg',
              'image/webp',
              'image/gif',
              'text/markdown',
              'text/plain',
            ],
            digestion: {
              ocr: true,
              ocrLanguages: ['eng', 'pol'],
              captions: false,
              layout: 'text',
              embeddings: 'text',
              embeddingsExternal: false,
              embeddingsProvider: 'local',
              transcription: 'local',
              transcriptionExternal: false,
              transcriptionProvider: 'speaches',
              transcriptionModel: 'Systran/faster-whisper-small',
              transcriptionMaxMinutesPerFile: 60,
              transcriptionMaxMinutesPerDay: 240,
            },
          },
          media: {
            maxBytes: 268_435_456,
            mediaTypes: [
              'audio/mpeg',
              'audio/mp3',
              'audio/mp4',
              'audio/x-m4a',
              'audio/ogg',
              'audio/opus',
              'audio/wav',
              'audio/x-wav',
              'audio/wave',
              'audio/webm',
              'audio/flac',
              'audio/x-flac',
            ],
          },
        },
        classes: [{ key: 'documents', content: 'mixed' }],
        categories: [
          'relaybrain:note',
          'relaybrain:note-note',
          'relaybrain:note-moc',
          'relaybrain:note-architecture',
          'relaybrain:note-decision',
          'relaybrain:note-session',
          'relaybrain:note-howto',
          'relaybrain:note-canonical',
          'relaybrain:note-hub',
          'relaybrain:note-source',
          'relaybrain:note-wrap-up',
          'relaybrain:document',
          'relaybrain:document-text',
          'relaybrain:note-career-opportunity',
          'relaybrain:note-clawboard-journal-snapshot',
          'relaybrain:note-clawboard-report-deletion',
          'relaybrain:note-clawboard-report-snapshot',
          'relaybrain:note-content-engine-report-snapshot',
          'relaybrain:note-document-import',
          'relaybrain:note-handover',
          'relaybrain:note-index',
          'relaybrain:note-nim-archive-import',
          'relaybrain:note-project',
          'relaybrain:note-reference',
          'relaybrain:note-relayhall-report-snapshot',
          'relaybrain:note-relayhall-report-tombstone',
          'relaybrain:note-release',
          'relaybrain:note-research',
          'relaybrain:note-side-note',
          'relaybrain:note-sn-note',
          'topic:general',
        ],
        compartments: [],
        compartment_mode: 'dynamic-opaque',
        protocol_version: 2,
      },
    });

    test('validates descriptor-v10 payload without DigestInputError and matches TypeScript digest identically', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-v10-'));
      try {
        const desc = baseV10Descriptor();
        const ownerPlane = {
          knowledgeQueryEndpoint: 'https://relaybrain.internal/knowledge/query',
          knowledgeGetEndpoint: 'https://relaybrain.internal/knowledge/get',
          knowledgeWriteEndpoint: 'https://relaybrain.internal/knowledge/write',
          knowledgeCoreCredentialRef: 'vault:relaybrain-prod',
          knowledgeClaimsMode: 'asserted',
          knowledgeSubjectMode: 'pairwise',
          knowledgeRelevantGroups: null,
          knowledgeAllowedNetworks: ['198.51.100.0/24'],
        };
        const serviceId = '9540495c-426d-4864-8d1c-fe54efa922aa';

        const validated = validateDescriptor(desc);
        expect(validated.knowledgeSource?.protocol_version).toBe(2);
        const contentHash = computeDescriptorContentHash(validated);
        expect(contentHash).toBe('186585ec77e0363c235b6186ac68a51fcaea2bcf0ec7ea281c0c21faa4e7d65c');
        const tsDigest = computeLifecycleStateDigest({
          serviceId,
          descriptor: validated,
          ownerPlane,
        });

        const descFile = path.join(tmpDir, 'descriptor-v10.json');
        const ownerFile = path.join(tmpDir, 'owner-plane.json');
        fs.writeFileSync(descFile, JSON.stringify(desc, null, 2), 'utf8');
        fs.writeFileSync(ownerFile, JSON.stringify(ownerPlane, null, 2), 'utf8');

        const pyOut = execFileSync(
          'python3',
          [DIGEST_SCRIPT_PATH, '--service-id', serviceId, '--descriptor', descFile, '--owner-plane', ownerFile],
          { encoding: 'utf8' },
        );
        expect(pyOut).toBe(`${tsDigest}\n`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('validates E1544 optional ocrProvider, visionProvider, and visionModel fields identically in TS and Python', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-e1544-'));
      try {
        const desc = baseV10Descriptor();
        Object.assign(desc.knowledgeSource.write.document.digestion, {
          ocrProvider: ' mistral-ocr ',
          captions: true,
          visionProvider: ' openai ',
          visionModel: ' gpt-4o-mini ',
        });
        const ownerPlane = {
          knowledgeQueryEndpoint: 'https://relaybrain.internal/knowledge/query',
          knowledgeGetEndpoint: 'https://relaybrain.internal/knowledge/get',
          knowledgeWriteEndpoint: 'https://relaybrain.internal/knowledge/write',
          knowledgeCoreCredentialRef: 'vault:relaybrain-prod',
          knowledgeClaimsMode: 'asserted',
          knowledgeSubjectMode: 'pairwise',
          knowledgeRelevantGroups: null,
          knowledgeAllowedNetworks: ['198.51.100.0/24'],
        };
        const serviceId = '9540495c-426d-4864-8d1c-fe54efa922aa';

        const validated = validateDescriptor(desc);
        const normDig = validated.knowledgeSource?.write?.document?.digestion;
        expect(normDig?.ocrProvider).toBe('mistral-ocr');
        expect(normDig?.visionProvider).toBe('openai');
        expect(normDig?.visionModel).toBe('gpt-4o-mini');

        const tsDigest = computeLifecycleStateDigest({
          serviceId,
          descriptor: validated,
          ownerPlane,
        });

        const descFile = path.join(tmpDir, 'descriptor-e1544.json');
        const ownerFile = path.join(tmpDir, 'owner-plane.json');
        fs.writeFileSync(descFile, JSON.stringify(desc, null, 2), 'utf8');
        fs.writeFileSync(ownerFile, JSON.stringify(ownerPlane, null, 2), 'utf8');

        const pyOut = execFileSync(
          'python3',
          [DIGEST_SCRIPT_PATH, '--service-id', serviceId, '--descriptor', descFile, '--owner-plane', ownerFile],
          { encoding: 'utf8' },
        );
        expect(pyOut).toBe(`${tsDigest}\n`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    test('rejects invalid digestion subfields identically in TypeScript and Python', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-v10-inv-'));
      try {
        const ownerPlane = { knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'pairwise' };
        const ownerFile = path.join(tmpDir, 'owner.json');
        fs.writeFileSync(ownerFile, JSON.stringify(ownerPlane), 'utf8');
        const serviceId = '9540495c-426d-4864-8d1c-fe54efa922aa';

        const badPatches: Array<Record<string, unknown>> = [
          { ocrLanguages: ['ENG'] },
          { ocrLanguages: [] },
          { ocr: false, ocrProvider: 'mistral-ocr' },
          { ocrProvider: 'https://ocr.example.com/v1' },
          { ocrProvider: 'secret-ref:ocr' },
          { ocrProvider: 'rh_ocr_secret' },
          { captions: false, visionProvider: 'openai' },
          { captions: false, visionModel: 'gpt-4o-mini' },
          { captions: true, visionProvider: 'http://127.0.0.1:8080/v1' },
          { captions: true, visionModel: 'secret-ref:vision' },
          { ocrEndpoint: 'https://ocr.example.com/v1' },
          { embeddings: 'invalid' },
          { embeddings: 'off', embeddingsExternal: true, embeddingsProvider: 'openai' },
          { embeddings: 'text', embeddingsExternal: true, embeddingsProvider: undefined },
          { embeddingsProvider: 'https://api.example.com' },
          { embeddingsProvider: 'rh_leak' },
          { transcription: 'remote' },
          { transcription: 'local', transcriptionExternal: true, transcriptionProvider: 'deepgram' },
          { transcription: 'external', transcriptionExternal: true, transcriptionProvider: undefined },
          { transcriptionProvider: 'secret-ref:dg' },
          { transcriptionMaxMinutesPerFile: 1441 },
          { transcriptionMaxMinutesPerDay: 0 },
        ];

        for (const [idx, patch] of badPatches.entries()) {
          const desc = baseV10Descriptor();
          Object.assign(desc.knowledgeSource.write.document.digestion, patch);
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) delete (desc.knowledgeSource.write.document.digestion as Record<string, unknown>)[k];
          }
          expect(() => validateDescriptor(desc)).toThrow();

          const descFile = path.join(tmpDir, `bad-${idx}.json`);
          fs.writeFileSync(descFile, JSON.stringify(desc), 'utf8');
          const pyRes = spawnSync(
            'python3',
            [DIGEST_SCRIPT_PATH, '--service-id', serviceId, '--descriptor', descFile, '--owner-plane', ownerFile],
            { encoding: 'utf8' },
          );
          expect(pyRes.status).not.toBe(0);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('acceptedServiceStates configuration bounds and mutual exclusivity', () => {
    const d1 = `sha256:${'a'.repeat(64)}`;
    const d2 = `sha256:${'b'.repeat(64)}`;
    const d3 = `sha256:${'c'.repeat(64)}`;

    test('accepts 1 or 2 distinct lowercase sha256 digests and rejects 0, 3+, duplicates, malformed digests, neither, or both', () => {
      expect(baseStateConfig([d1]).acceptedServiceStates).toEqual([d1]);
      expect(baseStateConfig([d1, d2]).acceptedServiceStates).toEqual([d1, d2]);

      const rawBase = {
        enabled: true,
        sourceId: SERVICE_ID,
        sourceConfigVersion: 'cfg-v1',
        issuer: 'https://board.example.org/api',
        actorRef: 'relayhall-knowledge-exporter',
        accountIds: [ACCOUNT_ID],
        projectIds: [],
        projectGrants: [],
        personalConsents: [],
        keyRef: 'file:/etc/relayhall/lifecycle-key.pem',
        kid: 'lifecycle-20261114',
        outputPath: '/var/lib/relayhall-lifecycle/snapshot.jwt',
        generationPath: '/var/lib/relayhall-lifecycle/generation.json',
      };

      const badConfigs: unknown[] = [
        { ...rawBase }, // neither acceptedServiceStates nor expectedServiceRevision
        { ...rawBase, acceptedServiceStates: [d1], expectedServiceRevision: REV_1 }, // both present
        { ...rawBase, acceptedServiceStates: [] }, // empty array (0 states)
        { ...rawBase, acceptedServiceStates: [d1, d2, d3] }, // 3rd state rejected (Q7 A)
        { ...rawBase, acceptedServiceStates: [d1, d1] }, // duplicate states
        { ...rawBase, acceptedServiceStates: ['a'.repeat(64)] }, // missing sha256: prefix
        { ...rawBase, acceptedServiceStates: [`SHA256:${'a'.repeat(64)}`] }, // uppercase prefix
        { ...rawBase, acceptedServiceStates: [`sha256:${'A'.repeat(64)}`] }, // uppercase hex
        { ...rawBase, acceptedServiceStates: [`sha256:${'a'.repeat(63)}`] }, // 63 hex chars
        { ...rawBase, acceptedServiceStates: [`sha256:${'a'.repeat(65)}`] }, // 65 hex chars
        { ...rawBase, acceptedServiceStates: [`sha256:${'g'.repeat(64)}`] }, // non-hex
        { ...rawBase, acceptedServiceStates: d1 }, // string instead of array
        { ...rawBase, acceptedServiceStates: null }, // null
        { ...rawBase, acceptedServiceStates: [null] }, // non-string element
        { ...rawBase, expectedServiceRevision: 'not-a-uuid' }, // malformed legacy revision
      ];

      for (const candidate of badConfigs) {
        expect(() => validateLifecycleConfig(candidate)).toThrow('LIFECYCLE_EXPORT_REFUSED');
        expect(() => createLifecyclePayload(candidate as LifecycleExportConfig, baseRows(), 1, 1000)).toThrow('LIFECYCLE_EXPORT_REFUSED');
      }
    });

    test('legacy expectedServiceRevision remains functional alone during the transition release and still refuses revision rotation', () => {
      const legacyConfig = validateLifecycleConfig({
        enabled: true,
        sourceId: SERVICE_ID,
        sourceConfigVersion: 'cfg-v1',
        expectedServiceRevision: REV_1,
        issuer: 'https://board.example.org/api',
        actorRef: 'relayhall-knowledge-exporter',
        accountIds: [ACCOUNT_ID],
        projectIds: [],
        projectGrants: [],
        personalConsents: [],
        keyRef: 'file:/etc/relayhall/lifecycle-key.pem',
        kid: 'lifecycle-20261114',
        outputPath: '/var/lib/relayhall-lifecycle/snapshot.jwt',
        generationPath: '/var/lib/relayhall-lifecycle/generation.json',
      });
      const r = baseRows();
      expect(createLifecyclePayload(legacyConfig, r, 1, 1000).aud).toBe(SERVICE_ID);
      r.source.revision = REV_2;
      expect(() => createLifecyclePayload(legacyConfig, r, 2, 1015)).toThrow('LIFECYCLE_EXPORT_REFUSED');
    });
  });

  describe('exporter pin behaviour: revision rotation vs descriptor and owner-plane mutations', () => {
    test('a revision rotation (and non-pinned metadata/certificate edits) with unchanged descriptor and owner-plane fields STILL EXPORTS', () => {
      const r = baseRows();
      const stateA = computeServiceRowStateDigest(r.source);
      const cfg = baseStateConfig([stateA]);

      const gen1 = createLifecyclePayload(cfg, r, 1, 1000);
      expect(gen1.generation).toBe(1);

      // Rotate revision and alter non-pinned Service columns (name, description, telemetry_tier, endpoint cert).
      const rotated: LifecycleRows = {
        ...r,
        source: {
          ...r.source,
          revision: REV_2,
          ...({
            name: 'Renamed Knowledge Service',
            description: 'Updated description text',
            telemetry_tier: 'minimal',
            knowledge_endpoint_certificate_sha256: 'f'.repeat(64),
          } as Record<string, unknown>),
        },
      };
      const gen2 = createLifecyclePayload(cfg, rotated, 2, 1015);
      expect(gen2.generation).toBe(2);
      expect(gen2.accounts).toEqual(gen1.accounts);
      expect(gen2.groups).toEqual(gen1.groups);
    });

    test('two accepted states [current, next] admit both states across a publish and refuse any unapproved third state', () => {
      const rowsA = baseRows();
      const stateA = computeServiceRowStateDigest(rowsA.source);

      const descB = {
        ...baseDescriptor(),
        knowledgeSource: {
          ...baseDescriptor().knowledgeSource,
          categories: ['knowledge:note', 'knowledge:document', 'knowledge:playbook'],
        },
      };
      const rowsB: LifecycleRows = {
        ...rowsA,
        source: {
          ...rowsA.source,
          revision: REV_2,
          descriptor: descB,
          descriptor_content_hash: computeDescriptorContentHash(descB),
        },
      };
      const stateB = computeServiceRowStateDigest(rowsB.source);
      expect(stateB).not.toBe(stateA);

      const overlapCfg = baseStateConfig([stateA, stateB]);
      expect(createLifecyclePayload(overlapCfg, rowsA, 1, 1000).generation).toBe(1);
      expect(createLifecyclePayload(overlapCfg, rowsB, 2, 1015).generation).toBe(2);

      // Unapproved third descriptor state refuses closed.
      const descC = {
        ...baseDescriptor(),
        knowledgeSource: {
          ...baseDescriptor().knowledgeSource,
          categories: ['knowledge:note'],
        },
      };
      const rowsC: LifecycleRows = {
        ...rowsA,
        source: {
          ...rowsA.source,
          revision: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          descriptor: descC,
          descriptor_content_hash: computeDescriptorContentHash(descC),
        },
      };
      expect(() => createLifecyclePayload(overlapCfg, rowsC, 3, 1030)).toThrow('LIFECYCLE_EXPORT_REFUSED');
    });

    test('changing the descriptor OR any of the 8 knowledge owner-plane fields without host approval refuses export', () => {
      const baseline = baseRows();
      const pinnedState = computeServiceRowStateDigest(baseline.source);
      const cfg = baseStateConfig([pinnedState]);

      // 1. Changed descriptor (content_hash updated to match new descriptor, as publishDescriptor writes).
      const nextDesc = {
        ...baseDescriptor(),
        knowledgeSource: {
          ...baseDescriptor().knowledgeSource,
          write: { protocol_version: 1, kinds: ['note', 'document'] },
        },
      };
      expect(() =>
        createLifecyclePayload(
          cfg,
          {
            ...baseline,
            source: {
              ...baseline.source,
              descriptor: nextDesc,
              descriptor_content_hash: computeDescriptorContentHash(nextDesc),
            },
          },
          2,
          1015,
        ),
      ).toThrow('LIFECYCLE_EXPORT_REFUSED');

      // 2. Each of the 8 owner-plane fields mutated individually.
      const ownerPlaneMutations: Array<[string, Partial<LifecycleRows['source']>]> = [
        ['knowledge_query_endpoint', { knowledge_query_endpoint: 'https://other.example.org/knowledge/search' }],
        ['knowledge_get_endpoint', { knowledge_get_endpoint: null }],
        ['knowledge_write_endpoint', { knowledge_write_endpoint: 'https://other.example.org/knowledge/write' }],
        ['knowledge_core_credential_ref', { knowledge_core_credential_ref: 'knowledge-source/other' }],
        ['knowledge_claims_mode', { knowledge_claims_mode: 'none' }],
        ['knowledge_subject_mode', { knowledge_subject_mode: 'pairwise' }],
        ['knowledge_relevant_groups', { knowledge_relevant_groups: [GROUP_A, GROUP_B] }],
        ['knowledge_allowed_networks', { knowledge_allowed_networks: ['198.51.100.0/24', '203.0.113.0/24'] }],
      ];
      expect(ownerPlaneMutations).toHaveLength(LIFECYCLE_STATE_OWNER_PLANE_FIELDS.length);

      for (const [, patch] of ownerPlaneMutations) {
        const mutated: LifecycleRows = {
          ...baseline,
          source: { ...baseline.source, ...patch },
        };
        expect(() => createLifecyclePayload(cfg, mutated, 2, 1015)).toThrow('LIFECYCLE_EXPORT_REFUSED');
      }

      // 3. Stored content_hash disagreeing with descriptor body (including when content_hash still matches the
      //    pinned state while descriptor body was tampered) or missing hash+descriptor refuses fail-closed.
      expect(() =>
        createLifecyclePayload(
          cfg,
          {
            ...baseline,
            source: {
              ...baseline.source,
              descriptor: nextDesc,
              descriptor_content_hash: baseline.source.descriptor_content_hash,
            },
          },
          2,
          1015,
        ),
      ).toThrow('LIFECYCLE_EXPORT_REFUSED');

      expect(() =>
        createLifecyclePayload(
          cfg,
          {
            ...baseline,
            source: { ...baseline.source, descriptor_content_hash: '0'.repeat(64) },
          },
          2,
          1015,
        ),
      ).toThrow('LIFECYCLE_EXPORT_REFUSED');

      expect(() =>
        createLifecyclePayload(
          cfg,
          {
            ...baseline,
            source: { ...baseline.source, descriptor_content_hash: null, descriptor: null },
          },
          2,
          1015,
        ),
      ).toThrow('LIFECYCLE_EXPORT_REFUSED');

      expect(() => normalizeLifecycleOwnerPlane({ unknownExtraKey: 'x' })).toThrow('LIFECYCLE_EXPORT_REFUSED');
    });
  });

  describe('in-process pin status record and non-secret refusal reasons (L3)', () => {
    function createProtectedFixtureRoot() {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-s1-exporter-'));
      const cfgDir = path.join(root, 'etc-exporter');
      const stateDir = path.join(root, 'var-lifecycle');
      fs.mkdirSync(cfgDir, { mode: 0o755 });
      fs.mkdirSync(stateDir, { mode: 0o700 });
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const keyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      const keyPath = path.join(cfgDir, 'lifecycle-key.pem');
      const configPath = path.join(cfgDir, 'config.json');
      const generationPath = path.join(stateDir, 'generation.json');
      const outputPath = path.join(stateDir, 'snapshot.jwt');
      fs.writeFileSync(keyPath, keyPem, { mode: 0o640 });
      fs.chmodSync(keyPath, 0o640);
      atomicLifecycleWrite(generationPath, JSON.stringify({ generation: 0, lastIat: 0 }));

      // Mock lstatSync uid/gid on temp ancestors and authority files while preserving real file mode checks.
      const realLstat = fs.lstatSync.bind(fs);
      const runtimeGid = process.getgid?.() ?? 0;
      const ancestorDirs = new Set<string>();
      for (let d = path.dirname(root); ; d = path.dirname(d)) {
        ancestorDirs.add(d);
        if (d === path.dirname(d)) break;
      }
      jest.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        const resolved = path.resolve(String(target));
        const st = realLstat(target, options as never);
        if (ancestorDirs.has(resolved)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            uid: 0,
            gid: 0,
            mode: st.mode & ~0o077,
          });
        }
        if (resolved === root || resolved.startsWith(root + path.sep)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            uid: 0,
            gid: runtimeGid,
          });
        }
        return st;
      }) as typeof fs.lstatSync);

      const writeConfig = (raw: Record<string, unknown> | string) => {
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
        fs.writeFileSync(configPath, text, { mode: 0o640 });
        fs.chmodSync(configPath, 0o640);
      };

      return {
        root,
        configPath,
        keyPath,
        keyPem,
        publicKey,
        generationPath,
        outputPath,
        writeConfig,
        cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
      };
    }

    function mockDbClient(options: {
      lockAcquired?: boolean;
      sourceRows?: unknown[];
    }) {
      const release = jest.fn();
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) {
          return { rows: [{ acquired: options.lockAcquired ?? true }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
          return { rows: [{ released: true }] };
        }
        if (sql.includes('FROM audit_events')) {
          return { rows: [{ '?column?': 1 }] }; // already imported
        }
        if (sql.includes('FROM services s LEFT JOIN service_descriptor_versions')) {
          return { rows: options.sourceRows ?? [baseSourceRow()] };
        }
        if (sql.includes('FROM principals')) {
          return { rows: baseRows().accounts };
        }
        if (sql.includes('FROM projects')) {
          return { rows: [] };
        }
        if (sql.includes('FROM groups')) {
          return { rows: [{ id: GROUP_A }] };
        }
        return { rows: [] };
      });
      (pool.connect as jest.Mock).mockResolvedValue({ query, release });
      return { query, release };
    }

    test('records accepted digests at config validation even when renewals are refused, tracks good renewals, updates refusal reasons across consecutive failures, and leaks zero secrets', async () => {
      const envBackup = process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
      const fx = createProtectedFixtureRoot();
      try {
        delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
        expect(lifecyclePinStatusFor(SERVICE_ID)).toBeNull();
        expect(lifecycleExporterPinStatus()).toEqual({
          configured: false,
          lastValidatedSourceId: null,
          configValid: false,
          validatedAt: null,
          lastGoodRenewalAt: null,
          lastRefusalAt: null,
          lastRefusalReason: null,
        });

        process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = fx.configPath;
        expect(lifecycleExporterPinStatus().configured).toBe(true);

        const liveSource = baseSourceRow();
        const stateA = computeServiceRowStateDigest(liveSource);
        const stateB = `sha256:${'9'.repeat(64)}`;

        const makeRawConfig = (overrides: Record<string, unknown> = {}) => ({
          enabled: true,
          sourceId: SERVICE_ID.toUpperCase(),
          sourceConfigVersion: 'cfg-v1',
          acceptedServiceStates: [stateA, stateB],
          issuer: 'https://board.example.org/api',
          actorRef: 'relayhall-knowledge-exporter',
          accountIds: [ACCOUNT_ID],
          projectIds: [],
          projectGrants: [],
          personalConsents: [],
          keyRef: `file:${fx.keyPath}`,
          kid: 'lifecycle-20261114',
          outputPath: fx.outputPath,
          generationPath: fx.generationPath,
          ...overrides,
        });

        // 1. Disabled exporter: validation still records acceptedServiceStates + count + sourceId!
        fx.writeConfig(makeRawConfig({ enabled: false }));
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        let status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status).not.toBeNull();
        expect(status!.sourceId).toBe(SERVICE_ID);
        expect(status!.pinMode).toBe('state-digest');
        expect(status!.acceptedServiceStates).toEqual([stateA, stateB]);
        expect(status!.acceptedStateCount).toBe(2);
        expect(status!.configValid).toBe(true);
        expect(status!.lastGoodRenewalAt).toBeNull();
        expect(status!.lastRefusalReason).toBe('exporter_disabled');
        expect(status!.lastRefusalAt).not.toBeNull();

        // 2. State mismatch refusal: records service_state_not_accepted and currentServiceState.
        mockDbClient({ sourceRows: [liveSource] });
        fx.writeConfig(makeRawConfig({ acceptedServiceStates: [stateB] }));
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status!.acceptedServiceStates).toEqual([stateB]);
        expect(status!.acceptedStateCount).toBe(1);
        expect(status!.currentServiceState).toBe(stateA);
        expect(status!.lastRefusalReason).toBe('service_state_not_accepted');

        // 3. Good renewal under [stateA, stateB]: writes signed JWT, records lastGoodRenewalAt, clears refusal.
        mockDbClient({ sourceRows: [liveSource] });
        fx.writeConfig(makeRawConfig({ acceptedServiceStates: [stateA, stateB] }));
        const exported = await exportKnowledgeLifecycle(fx.configPath);
        expect(exported).toEqual({ generation: 1, accounts: 1, projects: 0, groups: 1 });
        const jwt = fs.readFileSync(fx.outputPath, 'utf8');
        const [hdr, body, sig] = jwt.split('.');
        expect(crypto.verify(null, Buffer.from(`${hdr}.${body}`), fx.publicKey, Buffer.from(sig, 'base64url'))).toBe(true);

        status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status!.acceptedStateCount).toBe(2);
        expect(status!.currentServiceState).toBe(stateA);
        expect(status!.lastGoodRenewalAt).not.toBeNull();
        expect(status!.lastRefusalReason).toBeNull();
        expect(status!.lastRefusalAt).toBeNull();
        const savedGoodRenewalAt = status!.lastGoodRenewalAt;

        // 4. Subsequent refused tick #1 (advisory_lock_busy) preserves lastGoodRenewalAt and records reason.
        mockDbClient({ lockAcquired: false });
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status!.lastGoodRenewalAt).toBe(savedGoodRenewalAt);
        expect(status!.lastRefusalReason).toBe('advisory_lock_busy');

        // 5. Subsequent refused tick #2 (service_retired) overwrites lastRefusalReason cleanly!
        mockDbClient({ sourceRows: [{ ...liveSource, retired_at: '2026-11-14T20:00:00Z' }] });
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status!.lastGoodRenewalAt).toBe(savedGoodRenewalAt);
        expect(status!.lastRefusalReason).toBe('service_retired');

        // 5b. Subsequent refused tick #3 via outer-catch guard (enabled=false -> exporter_disabled) also overwrites!
        fx.writeConfig(makeRawConfig({ enabled: false }));
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        status = lifecyclePinStatusFor(SERVICE_ID);
        expect(status!.lastGoodRenewalAt).toBe(savedGoodRenewalAt);
        expect(status!.lastRefusalReason).toBe('exporter_disabled');

        // 6. Malformed/invalid config (3 states + canary secret string) marks configValid=false and leaks no secrets.
        const canarySecret = 'SUPER-SECRET-CANARY-VALUE-DO-NOT-LEAK';
        fx.writeConfig(
          makeRawConfig({
            acceptedServiceStates: [stateA, stateB, `sha256:${'d'.repeat(64)}`],
            actorRef: canarySecret,
          }),
        );
        await expect(exportKnowledgeLifecycle(fx.configPath)).rejects.toThrow('LIFECYCLE_EXPORT_REFUSED');
        status = lifecyclePinStatusFor(SERVICE_ID);
        const procStatus = lifecycleExporterPinStatus();
        expect(status!.configValid).toBe(false);
        expect(status!.lastGoodRenewalAt).toBe(savedGoodRenewalAt);
        expect(status!.lastRefusalReason).toBe('config_invalid');
        expect(procStatus.configValid).toBe(false);
        expect(procStatus.lastRefusalReason).toBe('config_invalid');

        const serialized = JSON.stringify({ status, procStatus });
        expect(serialized).not.toContain(canarySecret);
        expect(serialized).not.toContain('PRIVATE KEY');
        expect(serialized).not.toContain(fx.keyPath);
        expect(serialized).not.toContain(fx.configPath);
      } finally {
        if (envBackup === undefined) delete process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
        else process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG = envBackup;
        fx.cleanup();
      }
    });

    test('prepareLifecycleGeneration carries currentServiceState when pinned by acceptedServiceStates', async () => {
      const liveSource = baseSourceRow();
      const stateA = computeServiceRowStateDigest(liveSource);
      const cfg = baseStateConfig([stateA]);
      const client = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('FROM audit_events')) return { rows: [{ '?column?': 1 }] };
          if (sql.includes('FROM services s LEFT JOIN service_descriptor_versions')) return { rows: [liveSource] };
          if (sql.includes('FROM principals')) return { rows: baseRows().accounts };
          if (sql.includes('FROM groups')) return { rows: [{ id: GROUP_A }] };
          return { rows: [] };
        }),
      };
      const prepared = await prepareLifecycleGeneration(client, cfg, 4, 2000);
      expect(prepared.currentServiceState).toBe(stateA);
      expect(prepared.payload.generation).toBe(4);
    });

    test('LifecycleExportRefusedError is registered in ERROR_CLASS_NAMES for secret-safe failure classification', () => {
      expect(ERROR_CLASS_NAMES).toContain('LifecycleExportRefusedError');
      const err = new LifecycleExportRefusedError('service_state_not_accepted', 'sha256:' + 'a'.repeat(64));
      expect(identifyCaughtFailure(err)).toEqual({
        category: 'Error',
        errorClass: 'LifecycleExportRefusedError',
        code: 'ERROR_UNCLASSIFIED',
      });
    });
  });
});
