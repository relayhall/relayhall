import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RequestFaultError } from '../utils/httpErrors';

export const SERVED_SET_SCHEMA = 'rh.connector-served-set/1';
export const MANIFEST_SIG_SCHEMA = 'rh.client-manifest-sig/1';
export const MANIFEST_DOMAIN = 'relayhall-client-manifest/v1\n';
export const SERVED_SET_DOMAIN = 'relayhall-served-set/v1\n';
export const DEFAULT_SERVED_SET_TTL_SECONDS = 900;
export const SUPPORTED_CLIENT_PLATFORMS = [
  'windows-x64',
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
] as const;

export type ClientPlatformKey = (typeof SUPPORTED_CLIENT_PLATFORMS)[number];

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ParsedChecksumSidecar {
  digest: string;
  filename: string;
  canonicalText: string;
}

/**
 * Parse and normalize a single-entry SHA-256 checksum sidecar for `expectedFilename`.
 * Accepts GNU coreutils (`<hex64>  <file>` / `<hex64> *<file>` / single space/tab / `./<file>`)
 * and BSD tag (`SHA256 (<file>) = <hex64>`) formats; rejects NUL/control bytes, extra lines,
 * mismatched filenames or traversal prefixes, and non-64-hex digests.
 */
export function parseChecksumSidecar(rawText: string, expectedFilename: string): ParsedChecksumSidecar | null {
  if (!expectedFilename || rawText.includes('\0')) return null;
  const cleaned = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const nonEmptyLines = cleaned.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length !== 1) return null;

  const line = nonEmptyLines[0];
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(line)) return null;

  const gnuMatch = /^([0-9a-fA-F]{64})(?:[ \t]+\*|[ \t]+)(.+?)[ \t]*$/.exec(line);
  const bsdMatch = !gnuMatch
    ? /^SHA256[ \t]*\([ \t]*([^()]+?)[ \t]*\)[ \t]*=[ \t]*([0-9a-fA-F]{64})[ \t]*$/i.exec(line)
    : null;

  let digest: string;
  let rawTarget: string;
  if (gnuMatch) {
    digest = gnuMatch[1].toLowerCase();
    rawTarget = gnuMatch[2];
  } else if (bsdMatch) {
    rawTarget = bsdMatch[1];
    digest = bsdMatch[2].toLowerCase();
  } else {
    return null;
  }

  const normalizedTarget = rawTarget.startsWith('./') ? rawTarget.slice(2) : rawTarget;
  if (normalizedTarget !== expectedFilename) return null;

  return {
    digest,
    filename: expectedFilename,
    canonicalText: `${digest}  ${expectedFilename}\n`,
  };
}

export class ConnectorClientDistributionError extends RequestFaultError {
  constructor(message: string, status: number, code: string) {
    super(status, code, message);
    this.name = 'ConnectorClientDistributionError';
  }
}

export interface DistributionConfigOverrides {
  signingKeyEnv?: string | undefined;
  bundlesDir?: string;
  clientSignaturesDir?: string;
  publisherKeyPath?: string;
  servedSetTtlSeconds?: number;
  nowMs?: () => number;
}

export interface ServedPlatformEntry {
  platform: ClientPlatformKey;
  version: string;
  sourceDigest: string;
  archiveFilename: string;
  archiveSha256: string;
  archiveSize: number;
  manifestFilename: string;
  manifestSha256: string;
  manifestBytes: Buffer;
  sigFilename: string | null;
  sigBytes: Buffer | null;
  instanceSigFilename: string | null;
  instanceSigBytes: Buffer | null;
  shaFilename: string | null;
  shaBytes: Buffer | null;
  pyzFilename: string;
  pyzSha256: string;
  pyzSize: number;
  pyzPath: string;
  archivePath: string;
  signerKind: 'publisher' | 'instance' | 'unsigned';
  verified: boolean;
  verificationNote: string;
}

/** Deterministic compact sorted ASCII JSON matching Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=True). */
export function canonicalJsonString(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ConnectorClientDistributionError('Non-finite number in canonical JSON', 500, 'CLIENT_DIST_INVALID_JSON');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    const raw = JSON.stringify(value);
    return raw.replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
    return `{${keys.map((k) => `${canonicalJsonString(k)}:${canonicalJsonString(record[k])}`).join(',')}}`;
  }
  throw new ConnectorClientDistributionError('Unsupported value in canonical JSON', 500, 'CLIENT_DIST_INVALID_JSON');
}

export function canonicalManifestBytes(manifest: Record<string, unknown>): Buffer {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (k !== 'signature') body[k] = v;
  }
  return Buffer.concat([Buffer.from(MANIFEST_DOMAIN, 'utf8'), Buffer.from(canonicalJsonString(body), 'utf8')]);
}

export function canonicalServedSetBytes(statement: Record<string, unknown>): Buffer {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(statement)) {
    if (k !== 'signature') body[k] = v;
  }
  return Buffer.concat([Buffer.from(SERVED_SET_DOMAIN, 'utf8'), Buffer.from(canonicalJsonString(body), 'utf8')]);
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256FileHex(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(65536);
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

interface PublicDistributionIdentity {
  configured: boolean;
  invalid: boolean;
  publicKeyObject: crypto.KeyObject | null;
  publicKeySpkiBase64: string | null;
  fingerprint: string | null;
}

function loadEd25519KeyObject(rawInput: string | undefined): crypto.KeyObject | null {
  const trimmed = (rawInput ?? '').trim();
  if (!trimmed) return null;
  const keyObj = trimmed.startsWith('-----')
    ? crypto.createPrivateKey(trimmed)
    : crypto.createPrivateKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'pkcs8' });
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error('non-ed25519 key');
  }
  return keyObj;
}

function readPublicDistributionIdentity(rawInput: string | undefined): PublicDistributionIdentity {
  const trimmed = (rawInput ?? '').trim();
  if (!trimmed) {
    return { configured: false, invalid: false, publicKeyObject: null, publicKeySpkiBase64: null, fingerprint: null };
  }
  try {
    const pubObj = crypto.createPublicKey(loadEd25519KeyObject(trimmed)!);
    const spkiDer = pubObj.export({ type: 'spki', format: 'der' }) as Buffer;
    const rawPub = spkiDer.subarray(spkiDer.length - 32);
    return {
      configured: true,
      invalid: false,
      publicKeyObject: pubObj,
      publicKeySpkiBase64: spkiDer.toString('base64'),
      fingerprint: sha256Hex(rawPub),
    };
  } catch {
    return { configured: false, invalid: true, publicKeyObject: null, publicKeySpkiBase64: null, fingerprint: null };
  }
}

function signDigestWithDistributionKey(rawInput: string | undefined, payload: Buffer): string {
  const keyObj = loadEd25519KeyObject(rawInput);
  if (!keyObj) {
    throw new ConnectorClientDistributionError('No connector signing key is set', 503, 'CONNECTOR_SIGNING_KEY_UNCONFIGURED');
  }
  return crypto.sign(null, payload, keyObj).toString('base64');
}

function parseEd25519PublicKey(rawB64: string): { keyObject: crypto.KeyObject; fingerprint: string; spkiBase64: string } | null {
  try {
    const decoded = Buffer.from(rawB64.trim(), 'base64');
    if (decoded.length === 32) {
      const spki = Buffer.concat([SPKI_ED25519_PREFIX, decoded]);
      return {
        keyObject: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }),
        fingerprint: sha256Hex(decoded),
        spkiBase64: spki.toString('base64'),
      };
    }
    if (decoded.length === 44 && decoded.subarray(0, 12).equals(SPKI_ED25519_PREFIX)) {
      const rawPub = decoded.subarray(12);
      return {
        keyObject: crypto.createPublicKey({ key: decoded, format: 'der', type: 'spki' }),
        fingerprint: sha256Hex(rawPub),
        spkiBase64: decoded.toString('base64'),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function defaultRepoRoot(): string {
  return path.resolve(__dirname, '..', '..', '..');
}

export function normalizePlatformKey(raw: string): ClientPlatformKey {
  const val = raw.trim().toLowerCase();
  if ((SUPPORTED_CLIENT_PLATFORMS as readonly string[]).includes(val)) {
    return val as ClientPlatformKey;
  }
  throw new ConnectorClientDistributionError(`Unsupported client platform: ${raw}`, 400, 'INVALID_CLIENT_PLATFORM');
}

export class ConnectorClientDistributionService {
  private lastSequence = 0;

  constructor(private readonly overrides: DistributionConfigOverrides = {}) {}

  private signingEnv(): string | undefined {
    if ('signingKeyEnv' in this.overrides) return this.overrides.signingKeyEnv;
    return process.env.RELAYHALL_CONNECTOR_SIGNING_KEY;
  }

  private bundlesRoot(): string {
    if (this.overrides.bundlesDir) return this.overrides.bundlesDir;
    const envDir = (process.env.RELAYHALL_CONNECTOR_BUNDLES_DIR ?? '').trim();
    if (envDir) return path.resolve(envDir);
    return path.resolve(defaultRepoRoot(), 'dist', 'connector-client');
  }

  private signaturesRoot(): string {
    if (this.overrides.clientSignaturesDir) return this.overrides.clientSignaturesDir;
    const envDir = (process.env.RELAYHALL_CONNECTOR_SIGNATURES_DIR ?? '').trim();
    if (envDir) return path.resolve(envDir);
    return path.resolve(defaultRepoRoot(), 'client-signatures');
  }

  private publisherKeyFile(): string {
    if (this.overrides.publisherKeyPath) return this.overrides.publisherKeyPath;
    const envFile = (process.env.RELAYHALL_CONNECTOR_PUBLISHER_KEY_FILE ?? '').trim();
    if (envFile) return path.resolve(envFile);
    return path.resolve(defaultRepoRoot(), 'cli', 'connector-publisher-key.json');
  }

  private ttlSeconds(): number {
    if (typeof this.overrides.servedSetTtlSeconds === 'number') {
      return Math.min(86400, Math.max(60, Math.trunc(this.overrides.servedSetTtlSeconds)));
    }
    const raw = Number.parseInt((process.env.RELAYHALL_CONNECTOR_SERVED_SET_TTL_SECONDS ?? '').trim(), 10);
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SERVED_SET_TTL_SECONDS;
    return Math.min(86400, Math.max(60, raw));
  }

  private now(): number {
    return this.overrides.nowMs ? this.overrides.nowMs() : Date.now();
  }

  private readPublisherPublicKey(): {
    configured: boolean;
    keyObject: crypto.KeyObject | null;
    fingerprint: string | null;
    publicKeySpkiBase64: string | null;
  } {
    const file = this.publisherKeyFile();
    if (!fs.existsSync(file)) return { configured: false, keyObject: null, fingerprint: null, publicKeySpkiBase64: null };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { publicKeyBase64?: unknown };
      if (typeof parsed.publicKeyBase64 !== 'string' || !parsed.publicKeyBase64.trim()) {
        return { configured: false, keyObject: null, fingerprint: null, publicKeySpkiBase64: null };
      }
      const loaded = parseEd25519PublicKey(parsed.publicKeyBase64);
      if (!loaded) return { configured: false, keyObject: null, fingerprint: null, publicKeySpkiBase64: null };
      return {
        configured: true,
        keyObject: loaded.keyObject,
        fingerprint: loaded.fingerprint,
        publicKeySpkiBase64: loaded.spkiBase64,
      };
    } catch {
      return { configured: false, keyObject: null, fingerprint: null, publicKeySpkiBase64: null };
    }
  }

  private verifyManifestSignature(
    manifest: Record<string, unknown>,
    sigBytes: Buffer,
    pubInfo: { configured: boolean; keyObject: crypto.KeyObject | null; fingerprint: string | null },
    keyState: PublicDistributionIdentity,
  ): { ok: boolean; signerKind: 'publisher' | 'instance'; note: string } {
    let parsedSig: { schemaVersion?: unknown; algorithm?: unknown; signerKind?: unknown; signatureBase64?: unknown; publicKeyFingerprint?: unknown };
    try {
      parsedSig = JSON.parse(sigBytes.toString('utf8'));
    } catch {
      return { ok: false, signerKind: 'publisher', note: 'manifest signature is not valid JSON' };
    }
    const signerKind = parsedSig.signerKind === 'instance' ? 'instance' : parsedSig.signerKind === 'publisher' ? 'publisher' : null;
    if (parsedSig.schemaVersion !== MANIFEST_SIG_SCHEMA || parsedSig.algorithm !== 'Ed25519' || !signerKind || typeof parsedSig.signatureBase64 !== 'string') {
      return { ok: false, signerKind: 'publisher', note: 'manifest signature envelope is malformed' };
    }
    const sigBuf = Buffer.from(parsedSig.signatureBase64, 'base64');
    if (sigBuf.length !== 64) {
      return { ok: false, signerKind, note: 'manifest signature is not 64 bytes' };
    }
    const verifyKey = signerKind === 'publisher' ? pubInfo.keyObject : keyState.publicKeyObject;
    const expectedFp = signerKind === 'publisher' ? pubInfo.fingerprint : keyState.fingerprint;
    if (!verifyKey || !expectedFp) {
      return { ok: false, signerKind, note: `${signerKind} public key is not configured` };
    }
    if (typeof parsedSig.publicKeyFingerprint === 'string' && parsedSig.publicKeyFingerprint.toLowerCase() !== expectedFp.toLowerCase()) {
      return { ok: false, signerKind, note: 'manifest signature fingerprint does not match key' };
    }
    const valid = crypto.verify(null, canonicalManifestBytes(manifest), verifyKey, sigBuf);
    return { ok: valid, signerKind, note: valid ? `${signerKind} signature verified` : `${signerKind} Ed25519 signature invalid` };
  }

  private discoverPlatform(
    platform: ClientPlatformKey,
    pubInfo: { configured: boolean; keyObject: crypto.KeyObject | null; fingerprint: string | null },
    keyState: PublicDistributionIdentity,
  ): ServedPlatformEntry | null {
    const platDir = path.join(this.bundlesRoot(), platform);
    if (!fs.existsSync(platDir) || !fs.statSync(platDir).isDirectory()) return null;

    const entries = fs.readdirSync(platDir);
    const manifestName = entries.find((f) => f.endsWith('.zip.manifest.json')) ?? entries.find((f) => f === 'manifest.json');
    if (!manifestName) return null;

    const manifestPath = path.join(platDir, manifestName);
    const rawManifestBytes = fs.readFileSync(manifestPath);
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(rawManifestBytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }

    const version = String(manifest.version ?? '');
    const sourceDigest = String(manifest.sourceDigest ?? '');
    if (!version || !sourceDigest) return null;

    const archiveFilename = manifestName.endsWith('.manifest.json')
      ? manifestName.slice(0, -'.manifest.json'.length)
      : entries.find((f) => f.endsWith('.zip')) ?? `relayhall-connector-${platform}.zip`;
    const archivePath = path.join(platDir, archiveFilename);
    const pyzFilename = 'relayhall-connector.pyz';
    const pyzPath = path.join(platDir, pyzFilename);
    if (!fs.existsSync(archivePath) || !fs.existsSync(pyzPath)) return null;

    const archiveStat = fs.statSync(archivePath);
    const pyzStat = fs.statSync(pyzPath);
    const archiveSha256 = sha256FileHex(archivePath);
    const pyzSha256 = sha256FileHex(pyzPath);
    const shaName = `${archiveFilename}.sha256`;
    const shaPath = path.join(platDir, shaName);
    let shaBytes: Buffer | null = null;
    let sidecarFailure: string | null = null;
    if (fs.existsSync(shaPath)) {
      const parsedSidecar = parseChecksumSidecar(fs.readFileSync(shaPath, 'utf8'), archiveFilename);
      if (!parsedSidecar) {
        sidecarFailure = 'checksum sidecar has invalid grammar';
      } else if (parsedSidecar.digest !== archiveSha256.toLowerCase()) {
        sidecarFailure = 'checksum sidecar digest does not match archive';
      } else {
        shaBytes = Buffer.from(parsedSidecar.canonicalText, 'utf8');
      }
    } else {
      shaBytes = Buffer.from(`${archiveSha256}  ${archiveFilename}\n`, 'utf8');
    }

    // Committed publisher signatures (§6.4): if client-signatures/<sourceDigest>/<platform>.manifest.json exists,
    // verify its signature AND prove every file hash in the bundle manifest equals the committed manifest.
    const committedDir = path.join(this.signaturesRoot(), sourceDigest);
    const committedManifestPath = path.join(committedDir, `${platform}.manifest.json`);
    const committedSigPath = path.join(committedDir, `${platform}.manifest.json.sig`);
    const localSigPath = path.join(platDir, `${manifestName}.sig`);

    let effectiveManifest: Record<string, unknown> = manifest;
    let effectiveManifestBytes = rawManifestBytes;
    let sigBytes: Buffer | null = null;
    let sigFilename: string | null = `${manifestName}.sig`;
    let instanceSigFilename: string | null = null;
    let instanceSigBytes: Buffer | null = null;
    let signerKind: 'publisher' | 'instance' | 'unsigned' = 'unsigned';
    let verified = false;
    let verificationNote = 'no signed manifest available';

    if (fs.existsSync(committedManifestPath)) {
      effectiveManifestBytes = fs.readFileSync(committedManifestPath);
      let committedManifest: Record<string, unknown> | null = null;
      try {
        committedManifest = JSON.parse(effectiveManifestBytes.toString('utf8')) as Record<string, unknown>;
      } catch {
        committedManifest = null;
      }
      if (!committedManifest) {
        verified = false;
        signerKind = 'publisher';
        verificationNote = 'committed publisher manifest is not valid JSON';
      } else {
      effectiveManifest = committedManifest;
      const committedFiles = JSON.stringify((committedManifest.files ?? []));
      const localFiles = JSON.stringify((manifest.files ?? []));
      if (committedFiles !== localFiles) {
        verified = false;
        signerKind = 'publisher';
        verificationNote = 'local bundle file hashes do not match committed publisher manifest (possible fork)';
      } else if (!fs.existsSync(committedSigPath)) {
        verified = false;
        signerKind = 'publisher';
        verificationNote = 'missing committed publisher signature file';
      } else {
        sigBytes = fs.readFileSync(committedSigPath);
        const check = this.verifyManifestSignature(committedManifest, sigBytes, pubInfo, keyState);
        verified = check.ok && check.signerKind === 'publisher';
        signerKind = 'publisher';
        verificationNote = check.note;
      }
      }
    } else if (fs.existsSync(localSigPath)) {
      sigBytes = fs.readFileSync(localSigPath);
      const check = this.verifyManifestSignature(manifest, sigBytes, pubInfo, keyState);
      verified = check.ok;
      signerKind = check.signerKind;
      verificationNote = check.note;
    }

    if (sidecarFailure) {
      verified = false;
      verificationNote = sidecarFailure;
    }

    // Companion instance compatibility signature (RH-22) beside the primary publisher signature
    // so pre-publisher instance-trust clients can cryptographically verify and upgrade cleanly.
    if (verified && signerKind === 'publisher' && keyState.configured && keyState.fingerprint) {
      try {
        const compatPayload = canonicalManifestBytes(effectiveManifest);
        const compatSig = signDigestWithDistributionKey(this.signingEnv(), compatPayload);
        instanceSigFilename = `${archiveFilename}.manifest.json.instance.sig`;
        instanceSigBytes = Buffer.from(JSON.stringify({
          schemaVersion: MANIFEST_SIG_SCHEMA,
          signerKind: 'instance',
          keyId: `instance-${keyState.fingerprint.slice(0, 16)}`,
          algorithm: 'Ed25519',
          publicKeyFingerprint: keyState.fingerprint,
          signatureBase64: compatSig,
        }, null, 2) + '\n', 'utf8');
      } catch {
        instanceSigFilename = null;
        instanceSigBytes = null;
      }
    }

    return {
      platform,
      version,
      sourceDigest,
      archiveFilename,
      archiveSha256,
      archiveSize: archiveStat.size,
      manifestFilename: manifestName,
      manifestSha256: sha256Hex(effectiveManifestBytes),
      manifestBytes: effectiveManifestBytes,
      sigFilename: sigBytes ? sigFilename : null,
      sigBytes,
      instanceSigFilename,
      instanceSigBytes,
      shaFilename: shaName,
      shaBytes,
      pyzFilename,
      pyzSha256,
      pyzSize: pyzStat.size,
      pyzPath,
      archivePath,
      signerKind,
      verified,
      verificationNote,
    };
  }

  private requireSigningKeyState(): PublicDistributionIdentity {
    const state = readPublicDistributionIdentity(this.signingEnv());
    if (!state.configured || !state.fingerprint || !state.publicKeySpkiBase64) {
      throw new ConnectorClientDistributionError(
        state.invalid ? 'Connector distribution signing key is invalid' : 'No connector signing key is set',
        503,
        'CONNECTOR_SIGNING_KEY_UNCONFIGURED',
      );
    }
    return state;
  }

  getStatus(platformFilter?: string) {
    const keyState = readPublicDistributionIdentity(this.signingEnv());
    const pubInfo = this.readPublisherPublicKey();
    const filterKey = platformFilter ? normalizePlatformKey(platformFilter) : null;
    const candidates = filterKey ? [filterKey] : [...SUPPORTED_CLIENT_PLATFORMS];
    const platforms = candidates
      .map((p) => this.discoverPlatform(p, pubInfo, keyState))
      .filter((item): item is ServedPlatformEntry => item !== null)
      .map((item) => ({
        platform: item.platform,
        version: item.version,
        sourceDigest: item.sourceDigest,
        archiveFilename: item.archiveFilename,
        archiveSha256: item.archiveSha256,
        archiveSize: item.archiveSize,
        manifestSha256: item.manifestSha256,
        pyzFilename: item.pyzFilename,
        pyzSha256: item.pyzSha256,
        signerKind: item.signerKind,
        verified: item.verified,
        servable: keyState.configured && item.verified,
        verificationNote: item.verificationNote,
      }));

    // A discovered but unverified bundle has its own verificationNote. Missing
    // bundles are scoped to the requested platform(s), independent of signing.
    const missingBundlePlatforms = candidates.filter((p) => !platforms.some((item) => item.platform === p));
    const messages = [
      keyState.configured
        ? 'Instance distribution signing key is configured.'
        : keyState.invalid
          ? 'RELAYHALL_CONNECTOR_SIGNING_KEY is invalid. No clients can be served.'
          : 'No signing key is set (RELAYHALL_CONNECTOR_SIGNING_KEY). No clients can be served.',
    ];
    if (!pubInfo.configured) messages.push('The publisher verification key is missing or invalid.');
    if (missingBundlePlatforms.length > 0) {
      messages.push(`Missing or incomplete client bundles for ${missingBundlePlatforms.join(', ')}.`);
    }

    return {
      success: true,
      configured: keyState.configured,
      reason: keyState.configured
        ? 'signing key configured'
        : keyState.invalid
          ? 'signing key is invalid'
          : 'no signing key is set',
      message: messages.join(' '),
      missingBundlePlatforms,
      trustMode: 'publisher' as const,
      instanceKeyFingerprint: keyState.fingerprint,
      instancePublicKeyBase64: keyState.publicKeySpkiBase64,
      publisherKeyConfigured: pubInfo.configured,
      publisherKeyFingerprint: pubInfo.fingerprint,
      lastSequence: this.lastSequence,
      platforms,
    };
  }

  getServedSet(boardOrigin: string) {
    const keyState = this.requireSigningKeyState();
    const pubInfo = this.readPublisherPublicKey();
    const platforms: Record<string, {
      version: string;
      sourceDigest: string;
      archiveFilename: string;
      archiveSha256: string;
      manifestSha256: string;
      pyzSha256: string;
      signerKind: string;
      instanceSigFilename?: string;
    }> = {};

    for (const plat of SUPPORTED_CLIENT_PLATFORMS) {
      const discovered = this.discoverPlatform(plat, pubInfo, keyState);
      if (discovered && discovered.verified) {
        platforms[plat] = {
          version: discovered.version,
          sourceDigest: discovered.sourceDigest,
          archiveFilename: discovered.archiveFilename,
          archiveSha256: discovered.archiveSha256,
          manifestSha256: discovered.manifestSha256,
          pyzSha256: discovered.pyzSha256,
          signerKind: discovered.signerKind,
          ...(discovered.instanceSigFilename ? { instanceSigFilename: discovered.instanceSigFilename } : {}),
        };
      }
    }

    const nowMs = this.now();
    this.lastSequence = Math.max(this.lastSequence + 1, nowMs);
    const ttlMs = this.ttlSeconds() * 1000;
    const body = {
      schemaVersion: SERVED_SET_SCHEMA,
      board: boardOrigin.replace(/\/+$/, ''),
      instanceKeyFingerprint: keyState.fingerprint!,
      instancePublicKeyBase64: keyState.publicKeySpkiBase64!,
      ...(pubInfo.fingerprint ? { publisherKeyFingerprint: pubInfo.fingerprint } : {}),
      ...(pubInfo.publicKeySpkiBase64 ? { publisherPublicKeyBase64: pubInfo.publicKeySpkiBase64 } : {}),
      sequence: this.lastSequence,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      trustMode: 'publisher',
      pin: null,
      minimum: null,
      withdrawnVersions: [],
      platforms,
    };

    const signatureBase64 = signDigestWithDistributionKey(this.signingEnv(), canonicalServedSetBytes(body));
    return {
      ...body,
      signature: {
        keyId: `instance-${keyState.fingerprint!.slice(0, 16)}`,
        algorithm: 'Ed25519',
        signatureBase64,
      },
    };
  }

  private requireServablePlatform(rawPlatform: string): ServedPlatformEntry {
    const keyState = this.requireSigningKeyState();
    const pubInfo = this.readPublisherPublicKey();
    const platform = normalizePlatformKey(rawPlatform);
    const entry = this.discoverPlatform(platform, pubInfo, keyState);
    if (!entry) {
      throw new ConnectorClientDistributionError(`No client artefact found for ${platform}`, 404, 'CLIENT_ARTEFACT_NOT_FOUND');
    }
    if (!entry.verified) {
      throw new ConnectorClientDistributionError(
        `Client bundle for ${platform} is not verifiable (${entry.verificationNote})`,
        503,
        'CLIENT_MANIFEST_UNVERIFIED',
      );
    }
    return entry;
  }

  getManifest(rawPlatform: string): { contentType: string; bytes: Buffer } {
    const entry = this.requireServablePlatform(rawPlatform);
    return { contentType: 'application/json; charset=utf-8', bytes: entry.manifestBytes };
  }

  resolveAppPyz(rawPlatform: string, rawFilename: string): { filePath: string; downloadName: string; size: number; sha256: string } {
    if (!SAFE_FILENAME_RE.test(rawFilename) || !rawFilename.endsWith('.pyz')) {
      throw new ConnectorClientDistributionError('Invalid application filename', 400, 'INVALID_CLIENT_FILENAME');
    }
    const entry = this.requireServablePlatform(rawPlatform);
    if (rawFilename !== `${entry.sourceDigest}.pyz` && rawFilename !== entry.pyzFilename) {
      throw new ConnectorClientDistributionError('Client application digest not found', 404, 'CLIENT_ARTEFACT_NOT_FOUND');
    }
    return { filePath: entry.pyzPath, downloadName: rawFilename, size: entry.pyzSize, sha256: entry.pyzSha256 };
  }

  resolveArtefact(rawPlatform: string, rawFilename: string):
    | { kind: 'buffer'; contentType: string; bytes: Buffer; downloadName: string; isDownload: boolean }
    | { kind: 'file'; contentType: string; filePath: string; size: number; sha256: string; downloadName: string; isDownload: boolean } {
    if (!SAFE_FILENAME_RE.test(rawFilename)) {
      throw new ConnectorClientDistributionError('Invalid client artefact filename', 400, 'INVALID_CLIENT_FILENAME');
    }
    const entry = this.requireServablePlatform(rawPlatform);
    if (rawFilename === entry.manifestFilename || rawFilename === 'manifest.json') {
      return { kind: 'buffer', contentType: 'application/json; charset=utf-8', bytes: entry.manifestBytes, downloadName: entry.manifestFilename, isDownload: false };
    }
    if (entry.sigBytes && (rawFilename === entry.sigFilename || rawFilename === 'manifest.json.sig')) {
      return { kind: 'buffer', contentType: 'application/json; charset=utf-8', bytes: entry.sigBytes, downloadName: rawFilename, isDownload: false };
    }
    if (entry.instanceSigBytes && entry.instanceSigFilename && rawFilename === entry.instanceSigFilename) {
      return { kind: 'buffer', contentType: 'application/json; charset=utf-8', bytes: entry.instanceSigBytes, downloadName: rawFilename, isDownload: false };
    }
    if (entry.shaBytes && rawFilename === entry.shaFilename) {
      return { kind: 'buffer', contentType: 'text/plain; charset=utf-8', bytes: entry.shaBytes, downloadName: rawFilename, isDownload: false };
    }
    if (rawFilename === entry.archiveFilename) {
      return {
        kind: 'file',
        contentType: 'application/zip',
        filePath: entry.archivePath,
        size: entry.archiveSize,
        sha256: entry.archiveSha256,
        downloadName: entry.archiveFilename,
        isDownload: true,
      };
    }
    if (rawFilename === entry.pyzFilename) {
      return {
        kind: 'file',
        contentType: 'application/octet-stream',
        filePath: entry.pyzPath,
        size: entry.pyzSize,
        sha256: entry.pyzSha256,
        downloadName: entry.pyzFilename,
        isDownload: true,
      };
    }
    throw new ConnectorClientDistributionError('Client artefact not found', 404, 'CLIENT_ARTEFACT_NOT_FOUND');
  }
}

export const connectorClientDistributionService = new ConnectorClientDistributionService();
