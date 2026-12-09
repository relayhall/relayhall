/**
 * KA-2 & KA-4 part C self-proof mutation drill (KnowledgeSourceChangeTargets.ts):
 * loads the shipped module with `loadMutatedModule` (`support/moduleMutation.ts`),
 * switches off one guard per mutant, and proves that the exact control flips RED.
 */
import crypto from 'crypto';
import { loadMutatedModule } from './support/moduleMutation';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';

jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import * as Shipped from '../services/KnowledgeSourceChangeTargets';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { pool } from '../db/connection';

const MODULE_PATH = 'services/KnowledgeSourceChangeTargets.ts';

function sha256Hex(pem: string): string {
  return crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('hex');
}

function makeBundle() {
  const host = 'ka2-drill.example.test';
  const cert = generateSelfSignedCertificate({ commonName: host, dnsNames: [host], serverLeaf: true });
  const sha = sha256Hex(cert.cert);
  const bundle = {
    schema: 'rh.knowledge-source.registration/2',
    name: 'KA-2 Drill Source',
    slug: 'ka2-drill-source',
    endpoint: `https://${host}/knowledge/search`,
    descriptor: {
      options: [],
      knowledgeSource: {
        classes: [{ key: 'notes', content: 'docs' }],
        compartments: [],
        protocol_version: 2,
        compartment_mode: 'dynamic-opaque',
        categories: ['relaybrain:note'],
      },
    },
    certificateSha256: sha,
    certificatePem: cert.cert,
  };
  return { host, cert, sha, bundle };
}

function makeActor() {
  return {
    principalId: '11111111-1111-4111-8111-111111111111',
    handle: 'ka2-filer',
    role: 'user',
    scopes: ['services:read'],
    authenticated: true,
    delegation: null,
  };
}

function mockServiceRow(serviceId: string) {
  jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([serviceId]));
  (pool.query as jest.Mock).mockResolvedValue({
    rows: [{ id: serviceId, slug: 'ka2-drill-source', name: 'KA-2 Drill Source' }],
  });
}

async function captureCode(work: () => unknown | Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (err: any) {
    return String(err?.code ?? err?.message ?? 'UNKNOWN');
  }
}

describe('KA-2 & KA-4 part C self-proof mutation drill (KnowledgeSourceChangeTargets)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('register filing refuses reserved decider fields with FIELD_RESERVED, and the mutant turns RED', async () => {
    const { bundle, sha } = makeBundle();
    const change = { bundle, confirmedFingerprint: sha };

    expect(await captureCode(() => Shipped.resolveRegisterFiling(null, change))).toBe('FIELD_RESERVED');

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: 'const reserved = Object.keys(change).filter((key) => (RESERVED_CHANGE_FIELDS as readonly string[]).includes(key)).sort();',
      replace: 'const reserved: string[] = [];',
    }]);
    expect(await captureCode(() => mutated.resolveRegisterFiling(null, change))).not.toBe('FIELD_RESERVED');
  });

  it('certificate filing refuses PEM/fingerprint mismatch with REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH, and the mutant turns RED', async () => {
    const serviceId = '22222222-2222-4222-8222-222222222222';
    mockServiceRow(serviceId);
    const { host, cert, sha } = makeBundle();
    const otherCert = generateSelfSignedCertificate({ commonName: host, dnsNames: [host], serverLeaf: true });
    const otherSha = sha256Hex(otherCert.cert);
    const change = { certificatePem: cert.cert, certificateSha256: otherSha, expectedCurrentSha256: sha };

    expect(await captureCode(() => Shipped.resolveCertificateFiling(serviceId, change, makeActor())))
      .toBe('REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH');

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: 'if (certificate.sha256 !== sha256) {',
      replace: 'if (false && certificate.sha256 !== sha256) {',
    }], {
      './AuthorizationRepository': { authorizationRepository },
      '../db/connection': { pool },
    });
    expect(await captureCode(() => mutated.resolveCertificateFiling(serviceId, change, makeActor())))
      .not.toBe('REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH');
  });

  it('certificate filing refuses unchanged fingerprint with REGISTRATION_CERTIFICATE_UNCHANGED, and the mutant turns RED', async () => {
    const serviceId = '33333333-3333-4333-8333-333333333333';
    mockServiceRow(serviceId);
    const { cert, sha } = makeBundle();
    const change = { certificatePem: cert.cert, certificateSha256: sha, expectedCurrentSha256: sha };

    expect(await captureCode(() => Shipped.resolveCertificateFiling(serviceId, change, makeActor())))
      .toBe('REGISTRATION_CERTIFICATE_UNCHANGED');

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: 'if (sha256 === expected) {',
      replace: 'if (false && sha256 === expected) {',
    }], {
      './AuthorizationRepository': { authorizationRepository },
      '../db/connection': { pool },
    });
    expect(await captureCode(() => mutated.resolveCertificateFiling(serviceId, change, makeActor())))
      .toBeNull();
  });

  it('narrowKnowledge refuses widening allowedNetworks at decide, and the mutant turns RED', async () => {
    const narrows = (what: string) => Object.assign(new Error(what), { code: 'EDIT_ONLY_NARROWS' });
    const requested = { allowedNetworks: ['198.51.100.0/24'] };
    const edit = { allowedNetworks: ['198.51.100.0/24', '203.0.113.0/24'] };

    expect(await captureCode(() => Shipped.narrowKnowledge('knowledge.source_register', requested, edit, narrows)))
      .toBe('EDIT_ONLY_NARROWS');

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: "if (extra.length > 0) throw narrows(`the allowed network ${extra.join(', ')} was never requested`, { exceeding: extra });",
      replace: "if (false && extra.length > 0) throw narrows(`the allowed network ${extra.join(', ')} was never requested`, { exceeding: extra });",
    }]);
    expect(await captureCode(() => mutated.narrowKnowledge('knowledge.source_register', requested, edit, narrows)))
      .toBeNull();
  });

  it('readFingerprintConfirmation admits only checked|typed modes with non-empty values, and the mutant turns RED', () => {
    const valid = 'a'.repeat(64);
    expect(Shipped.readFingerprintConfirmation({ mode: 'checked', value: valid })).toEqual({ mode: 'checked', value: valid });
    expect(Shipped.readFingerprintConfirmation({ mode: 'typed', value: valid })).toEqual({ mode: 'typed', value: valid });
    expect(Shipped.readFingerprintConfirmation({ mode: 'glanced', value: valid })).toBeNull();

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: "if ((mode !== 'checked' && mode !== 'typed') || typeof value !== 'string' || value.length === 0 || value.length > 200) return null;",
      replace: "if (typeof value !== 'string' || value.length === 0 || value.length > 200) return null;",
    }]);
    expect(mutated.readFingerprintConfirmation({ mode: 'glanced', value: valid })).not.toBeNull();
  });

  it('KA-4 part C: non-bundle register notices normalize NFC/whitespace identically, check fulfils UUID shape, and detect notice vs bundle; mutant turns RED', async () => {
    const filing = Shipped.resolveRegisterFiling(null, {});
    expect(filing).toMatchObject({ notice: true, targetId: null, before: { registered: false }, requested: {} });

    const base = 'Please register the café handbook source for platform docs.';
    const nfdAndSpaces = `  ${base.replace('café', 'cafe\u0301').replace(/ /g, '  \t')} \n `;
    expect(Shipped.normalizedNoticeText(nfdAndSpaces)).toBe(base);
    expect(Shipped.registerNoticeKey(nfdAndSpaces)).toBe(Shipped.registerNoticeKey(base));
    expect(Shipped.registerNoticeKey(base)).toMatch(/^[0-9a-f]{64}$/);

    const noticeId = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    expect(Shipped.checkedFulfils(noticeId, 'requester')).toBe(noticeId.toLowerCase());
    expect(await captureCode(() => Shipped.checkedFulfils('not-a-uuid', 'requester'))).toBe('INVALID_ACCESS_REQUEST');

    expect(Shipped.isRegisterNotice('knowledge.source_register', {})).toBe(true);
    expect(Shipped.isRegisterNotice('knowledge.source_register', { bundle: {} })).toBe(false);

    const mutated = loadMutatedModule<typeof Shipped>(MODULE_PATH, [{
      find: '  return targetType === KNOWLEDGE_REGISTER_TARGET && !!requested && typeof requested === \'object\'\n    && (requested as Record<string, unknown>).bundle === undefined;',
      replace: '  return false && targetType === KNOWLEDGE_REGISTER_TARGET && !!requested && typeof requested === \'object\'\n    && (requested as Record<string, unknown>).bundle === undefined;',
    }]);
    expect(mutated.isRegisterNotice('knowledge.source_register', {})).toBe(false);
  });
});
