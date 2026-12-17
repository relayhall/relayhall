import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { ApiRateLimiter } from '../middleware/apiRateLimit';
import { toolByName } from '../mcp/registry';
import * as rest from '../mcp/rest';
import { createConnectorsClientPublicRouter } from '../routes/connectorsClient';
import {
  canonicalManifestBytes,
  ConnectorClientDistributionService,
  MANIFEST_SIG_SCHEMA,
  parseChecksumSidecar,
  SUPPORTED_CLIENT_PLATFORMS,
} from '../services/ConnectorClientDistributionService';

function generateEd25519Pkcs8Base64() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  return {
    privateKey,
    publicKey,
    pkcs8Base64: pkcs8Der.toString('base64'),
    spkiBase64: spkiDer.toString('base64'),
    fingerprint: crypto.createHash('sha256').update(rawPub).digest('hex'),
  };
}

async function withApp(router: express.Router, fn: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use('/connectors/client', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeTempFixture(pubSpkiBase64: string | null, privPubKey?: crypto.KeyObject, tamperCommitted = false) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-client-dist-'));
  const bundlesDir = path.join(tmpDir, 'bundles');
  const sigsDir = path.join(tmpDir, 'client-signatures');
  const platDir = path.join(bundlesDir, 'windows-x64');
  fs.mkdirSync(platDir, { recursive: true });
  fs.mkdirSync(sigsDir, { recursive: true });

  const pubKeyFile = path.join(tmpDir, 'connector-publisher-key.json');
  fs.writeFileSync(pubKeyFile, JSON.stringify({
    schemaVersion: 'rh.connector-publisher-key/1',
    keyId: 'pub-test-v1',
    algorithm: 'Ed25519',
    publicKeyBase64: pubSpkiBase64,
  }));

  const sourceDigest = 'a'.repeat(64);
  const archiveFilename = 'relayhall-connector-1.9.0-windows-x64.zip';
  const archiveBytes = Buffer.from('PK-SYNTHETIC-ARCHIVE-PAYLOAD');
  const pyzBytes = Buffer.from('PK-SYNTHETIC-PYZ-PAYLOAD');
  fs.writeFileSync(path.join(platDir, archiveFilename), archiveBytes);
  fs.writeFileSync(path.join(platDir, 'relayhall-connector.pyz'), pyzBytes);
  const archiveSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  fs.writeFileSync(path.join(platDir, `${archiveFilename}.sha256`), `${archiveSha}  ${archiveFilename}\n`);

  const manifest = {
    schemaVersion: 'rh.connector-bundle-manifest/1',
    version: '1.9.0',
    commit: 'b'.repeat(40),
    platform: 'windows',
    architecture: 'x64',
    sourceDigest,
    files: [
      { path: 'relayhall-connector.pyz', sha256: crypto.createHash('sha256').update(pyzBytes).digest('hex'), size: pyzBytes.length },
      { path: 'runtime/python.exe', sha256: 'c'.repeat(64), size: 12 },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(platDir, `${archiveFilename}.manifest.json`), manifestBytes);

  if (privPubKey) {
    const sigDir = path.join(sigsDir, sourceDigest);
    fs.mkdirSync(sigDir, { recursive: true });
    const committedManifest = tamperCommitted
      ? { ...manifest, files: [{ path: 'relayhall-connector.pyz', sha256: 'f'.repeat(64), size: 999 }] }
      : manifest;
    fs.writeFileSync(path.join(sigDir, 'windows-x64.manifest.json'), JSON.stringify(committedManifest, null, 2) + '\n');
    const sigBytes = crypto.sign(null, canonicalManifestBytes(committedManifest), privPubKey);
    const sigEnv = {
      schemaVersion: MANIFEST_SIG_SCHEMA,
      signerKind: 'publisher',
      keyId: 'pub-test-v1',
      algorithm: 'Ed25519',
      publicKeyFingerprint: pubSpkiBase64
        ? crypto.createHash('sha256').update(Buffer.from(pubSpkiBase64, 'base64').subarray(-32)).digest('hex')
        : null,
      signatureBase64: sigBytes.toString('base64'),
    };
    fs.writeFileSync(path.join(sigDir, 'windows-x64.manifest.json.sig'), JSON.stringify(sigEnv, null, 2) + '\n');
  }

  return { tmpDir, bundlesDir, sigsDir, pubKeyFile, archiveFilename, sourceDigest, archiveBytes, pyzBytes };
}

describe('LC-L2a ConnectorClientDistributionService & public routes', () => {
  test('reports all missing prerequisites together and respects a platform filter', () => {
    const fix = makeTempFixture(null);
    try {
      const svc = new ConnectorClientDistributionService({
        signingKeyEnv: '',
        bundlesDir: path.join(fix.tmpDir, 'empty'),
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
      });
      const status = svc.getStatus();
      expect(status.missingBundlePlatforms).toEqual(SUPPORTED_CLIENT_PLATFORMS);
      expect(status.message).toMatch(/no signing key is set/i);
      expect(status.message).toMatch(/publisher verification key/i);
      expect(status.message).toMatch(/missing or incomplete client bundles/i);
      for (const platform of SUPPORTED_CLIENT_PLATFORMS) expect(status.message).toContain(platform);
      expect(status.message).not.toContain(fix.tmpDir);
      const filtered = svc.getStatus('linux-x64');
      expect(filtered.missingBundlePlatforms).toEqual(['linux-x64']);
      expect(filtered.message).toContain('linux-x64');
      expect(filtered.message).not.toContain('windows-x64');
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('keeps invalid signing and missing publisher keys visible for an incomplete target', () => {
    const fix = makeTempFixture(null);
    try {
      fs.unlinkSync(path.join(fix.bundlesDir, 'windows-x64', fix.archiveFilename));
      const signingKeyEnv = 'invalid-test-input';
      const status = new ConnectorClientDistributionService({
        signingKeyEnv,
        bundlesDir: fix.bundlesDir,
        publisherKeyPath: path.join(fix.tmpDir, 'absent'),
      }).getStatus('windows-x64');
      expect(status.reason).toBe('signing key is invalid');
      expect(status.message).toContain('RELAYHALL_CONNECTOR_SIGNING_KEY is invalid');
      expect(status.message).toMatch(/publisher verification key/i);
      expect(status.missingBundlePlatforms).toEqual(['windows-x64']);
      expect(status.platforms).toEqual([]);
      expect(JSON.stringify(status)).not.toContain(signingKeyEnv);
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('distinguishes unverified bundles from missing bundles when signing is configured', () => {
    const fix = makeTempFixture(null);
    try {
      const svc = new ConnectorClientDistributionService({
        signingKeyEnv: generateEd25519Pkcs8Base64().pkcs8Base64,
        bundlesDir: fix.bundlesDir,
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
      });
      const status = svc.getStatus('windows-x64');
      expect(status.configured).toBe(true);
      expect(status.message).toMatch(/publisher verification key/i);
      expect(status.missingBundlePlatforms).toEqual([]);
      expect(status.message).not.toMatch(/missing or incomplete client bundles/i);
      expect(status.platforms[0]).toMatchObject({ platform: 'windows-x64', verified: false, servable: false });
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('when signing key is unset, status reports unconfigured and public routes return 503', async () => {
    const pubKp = generateEd25519Pkcs8Base64();
    const fix = makeTempFixture(pubKp.spkiBase64, pubKp.privateKey);
    try {
      const svc = new ConnectorClientDistributionService({
        signingKeyEnv: '',
        bundlesDir: fix.bundlesDir,
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
      });

      const status = svc.getStatus();
      expect(status.configured).toBe(false);
      expect(status.reason).toBe('no signing key is set');
      expect(status.instanceKeyFingerprint).toBeNull();

      await withApp(createConnectorsClientPublicRouter(svc), async (base) => {
        const ss = await fetch(`${base}/connectors/client/served-set`);
        expect(ss.status).toBe(503);
        const body = await ss.json() as { code: string };
        expect(body.code).toBe('CONNECTOR_SIGNING_KEY_UNCONFIGURED');

        const dl = await fetch(`${base}/connectors/client/windows-x64/${fix.archiveFilename}`);
        expect(dl.status).toBe(503);
      });
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('serves signed served-set (monotonic sequence, expiry), verified manifests, downloads, and enforces rate limit 429', async () => {
    const pubKp = generateEd25519Pkcs8Base64();
    const instKp = generateEd25519Pkcs8Base64();
    const fix = makeTempFixture(pubKp.spkiBase64, pubKp.privateKey);
    let clockMs = 1_764_640_000_000;
    try {
      const svc = new ConnectorClientDistributionService({
        signingKeyEnv: instKp.pkcs8Base64,
        bundlesDir: fix.bundlesDir,
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
        servedSetTtlSeconds: 600,
        nowMs: () => clockMs,
      });

      const status = svc.getStatus();
      expect(status.configured).toBe(true);
      expect(status.instanceKeyFingerprint).toBe(instKp.fingerprint);
      expect(status.platforms).toHaveLength(1);
      expect(status.platforms[0].servable).toBe(true);
      expect(status.message).toContain('linux-x64');
      expect(status.message).not.toContain('windows-x64');
      expect(svc.getStatus('windows-x64').message).not.toMatch(/missing|invalid/i);
      // Never expose private key material anywhere in serialized status
      expect(JSON.stringify(status)).not.toContain(instKp.pkcs8Base64);

      const router = createConnectorsClientPublicRouter(svc, {
        manifest: new ApiRateLimiter(4, 60_000),
        download: new ApiRateLimiter(3, 60_000),
        global: new ApiRateLimiter(20, 60_000),
      });

      await withApp(router, async (base) => {
        const res1 = await fetch(`${base}/connectors/client/served-set`);
        expect(res1.status).toBe(200);
        expect(res1.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res1.headers.get('cache-control')).toBe('no-store');
        const ss1 = await res1.json() as Record<string, any>;
        expect(ss1.sequence).toBe(clockMs);
        expect(ss1.publisherKeyFingerprint).toBe(pubKp.fingerprint);
        expect(ss1.publisherPublicKeyBase64).toBe(pubKp.spkiBase64);
        expect(ss1.platforms['windows-x64'].sourceDigest).toBe(fix.sourceDigest);
        const instSigName = ss1.platforms['windows-x64'].instanceSigFilename as string;
        expect(instSigName).toBe(`${fix.archiveFilename}.manifest.json.instance.sig`);
        const instSigRes = await fetch(`${base}/connectors/client/windows-x64/${instSigName}`);
        expect(instSigRes.status).toBe(200);
        const instSigJson = await instSigRes.json() as Record<string, any>;
        expect(instSigJson.signerKind).toBe('instance');
        expect(instSigJson.publicKeyFingerprint).toBe(instKp.fingerprint);

        // Same millisecond clock still yields strictly increasing monotonic sequence!
        const res2 = await fetch(`${base}/connectors/client/served-set`);
        expect(res2.status).toBe(200);
        const ss2 = await res2.json() as Record<string, any>;
        expect(ss2.sequence).toBeGreaterThan(ss1.sequence);

        // Cross-language proof: Python pure-RFC8032 verifier validates the Node-signed served-set!
        const pyCheck = spawnSync(
          'python3',
          [
            '-c',
            [
              'import json, sys',
              'import relayhall_connector_signing as s',
              'stmt = json.loads(sys.argv[1])',
              'pub = s.parse_ed25519_public_key(stmt["instancePublicKeyBase64"])',
              'import base64',
              'sig = base64.b64decode(stmt["signature"]["signatureBase64"])',
              'assert s.verify_ed25519(pub, s.canonical_served_set_bytes(stmt), sig)',
              'print("PY_NODE_CROSS_VERIFY_OK")',
            ].join('; '),
            JSON.stringify(ss1),
          ],
          { cwd: path.resolve(__dirname, '..', '..', '..', 'cli'), env: { ...process.env, PYTHONPATH: path.resolve(__dirname, '..', '..', '..', 'cli') }, encoding: 'utf8' },
        );
        expect(pyCheck.status).toBe(0);
        expect(pyCheck.stdout).toContain('PY_NODE_CROSS_VERIFY_OK');

        // Manifest & binary download succeed with expected headers
        const manRes = await fetch(`${base}/connectors/client/manifest?platform=windows-x64`);
        expect(manRes.status).toBe(200);
        const zipRes = await fetch(`${base}/connectors/client/windows-x64/${fix.archiveFilename}`);
        expect(zipRes.status).toBe(200);
        expect(zipRes.headers.get('content-disposition')).toContain(fix.archiveFilename);
        expect(Buffer.from(await zipRes.arrayBuffer())).toEqual(fix.archiveBytes);
        const pyzRes = await fetch(`${base}/connectors/client/windows-x64/app/${fix.sourceDigest}.pyz`);
        expect(pyzRes.status).toBe(200);
        expect(Buffer.from(await pyzRes.arrayBuffer())).toEqual(fix.pyzBytes);

        // Rate limiting triggers 429 on burst manifest reads (4 allowed -> 5th blocked)
        const res3 = await fetch(`${base}/connectors/client/served-set`);
        expect(res3.status).toBe(200);
        const res4 = await fetch(`${base}/connectors/client/served-set`);
        expect(res4.status).toBe(429);
      });
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('refuses serving when local bundle hashes differ from committed publisher manifest (§6.4)', async () => {
    const pubKp = generateEd25519Pkcs8Base64();
    const instKp = generateEd25519Pkcs8Base64();
    const fix = makeTempFixture(pubKp.spkiBase64, pubKp.privateKey, true);
    try {
      const svc = new ConnectorClientDistributionService({
        signingKeyEnv: instKp.pkcs8Base64,
        bundlesDir: fix.bundlesDir,
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
      });

      const status = svc.getStatus();
      expect(status.platforms[0].servable).toBe(false);
      expect(status.platforms[0].verificationNote).toContain('possible fork');

      await withApp(createConnectorsClientPublicRouter(svc), async (base) => {
        const manRes = await fetch(`${base}/connectors/client/windows-x64/manifest`);
        expect(manRes.status).toBe(503);
        const err = await manRes.json() as { code: string };
        expect(err.code).toBe('CLIENT_MANIFEST_UNVERIFIED');
      });
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('validates and normalizes checksum sidecar grammar and refuses malformed or mismatched sidecars', async () => {
    const filename = 'relayhall-connector-1.9.0-windows-x64.zip';
    const digest = 'a'.repeat(64);
    const upperDigest = 'A'.repeat(64);
    const canonical = `${digest}  ${filename}\n`;

    // Accepts canonical GNU, binary `*`, single space/tab, optional ./ prefix, BOM, CRLF, uppercase, and BSD tag format.
    expect(parseChecksumSidecar(`${digest}  ${filename}\n`, filename)?.canonicalText).toBe(canonical);
    expect(parseChecksumSidecar(`\uFEFF${upperDigest} *./${filename}\r\n`, filename)?.canonicalText).toBe(canonical);
    expect(parseChecksumSidecar(`${digest}\t${filename}  `, filename)?.canonicalText).toBe(canonical);
    expect(parseChecksumSidecar(`SHA256 (./${filename}) = ${upperDigest}\r\n`, filename)?.canonicalText).toBe(canonical);

    // Rejects malformed digests, multi-line sidecars, NUL/control bytes, traversal prefixes, and wrong filenames.
    expect(parseChecksumSidecar('', filename)).toBeNull();
    expect(parseChecksumSidecar(`${'a'.repeat(63)}  ${filename}\n`, filename)).toBeNull();
    expect(parseChecksumSidecar(`${digest}  ../${filename}\n`, filename)).toBeNull();
    expect(parseChecksumSidecar(`${digest}  other.zip\n`, filename)).toBeNull();
    expect(parseChecksumSidecar(`${digest}  ${filename}\n${digest}  extra.zip\n`, filename)).toBeNull();
    expect(parseChecksumSidecar(`${digest}  ${filename}\0\n`, filename)).toBeNull();

    // Service normalizes valid non-canonical sidecar grammars to GNU lowercase two-space format.
    const pubKp = generateEd25519Pkcs8Base64();
    const instKp = generateEd25519Pkcs8Base64();
    const fix = makeTempFixture(pubKp.spkiBase64, pubKp.privateKey, false);
    try {
      const platDir = path.join(fix.bundlesDir, 'windows-x64');
      const archiveFilename = 'relayhall-connector-1.9.0-windows-x64.zip';
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(platDir, archiveFilename))).digest('hex');
      const shaFile = path.join(platDir, `${archiveFilename}.sha256`);

      fs.writeFileSync(shaFile, `SHA256 (./${archiveFilename}) = ${actualSha.toUpperCase()}\r\n`, 'utf8');
      const svcOk = new ConnectorClientDistributionService({
        signingKeyEnv: instKp.pkcs8Base64,
        bundlesDir: fix.bundlesDir,
        clientSignaturesDir: fix.sigsDir,
        publisherKeyPath: fix.pubKeyFile,
      });
      expect(svcOk.getStatus().platforms[0].servable).toBe(true);
      await withApp(createConnectorsClientPublicRouter(svcOk), async (base) => {
        const res = await fetch(`${base}/connectors/client/windows-x64/${archiveFilename}.sha256`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(`${actualSha}  ${archiveFilename}\n`);
      });

      // Stale/mismatched digest sidecar or invalid grammar fails closed with 503 CLIENT_MANIFEST_UNVERIFIED.
      fs.writeFileSync(shaFile, `${'0'.repeat(64)}  ${archiveFilename}\n`, 'utf8');
      expect(svcOk.getStatus().platforms[0].servable).toBe(false);
      expect(svcOk.getStatus().platforms[0].verificationNote).toContain('checksum sidecar digest');
      await withApp(createConnectorsClientPublicRouter(svcOk), async (base) => {
        const res = await fetch(`${base}/connectors/client/windows-x64/${archiveFilename}.sha256`);
        expect(res.status).toBe(503);
      });

      fs.writeFileSync(shaFile, `not-a-valid-sidecar\n`, 'utf8');
      expect(svcOk.getStatus().platforms[0].servable).toBe(false);
      expect(svcOk.getStatus().platforms[0].verificationNote).toContain('checksum sidecar has invalid grammar');
    } finally {
      fs.rmSync(fix.tmpDir, { recursive: true, force: true });
    }
  });

  test('relayhall_connector_client_get explicitly names missing signing key, publisher key, missing platforms, and unverified bundle notes (B6)', async () => {
    const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-client-empty-'));
    const pubKp = generateEd25519Pkcs8Base64();
    const instKp = generateEd25519Pkcs8Base64();
    const unverifiedFix = makeTempFixture(pubKp.spkiBase64, pubKp.privateKey, true);
    const boardSpy = jest.spyOn(rest, 'board');
    try {
      const missingAllSvc = new ConnectorClientDistributionService({
        signingKeyEnv: '',
        bundlesDir: path.join(emptyTmp, 'bundles'),
        clientSignaturesDir: path.join(emptyTmp, 'client-signatures'),
        publisherKeyPath: path.join(emptyTmp, 'missing-pub.json'),
      });
      const missingStatus = missingAllSvc.getStatus();
      expect(missingStatus.configured).toBe(false);
      expect(missingStatus.publisherKeyConfigured).toBe(false);
      expect(missingStatus.missingBundlePlatforms).toEqual([...SUPPORTED_CLIENT_PLATFORMS]);
      expect(missingStatus.message).toContain('RELAYHALL_CONNECTOR_SIGNING_KEY');
      expect(missingStatus.message).toContain('publisher verification key');
      for (const plat of SUPPORTED_CLIENT_PLATFORMS) {
        expect(missingStatus.message).toContain(plat);
      }

      boardSpy.mockResolvedValue(missingStatus);
      const clientGet = toolByName('relayhall_connector_client_get')!;
      const summaryOut = await clientGet.handler({}, { authorization: 'Bearer fixture', toolName: 'relayhall_connector_client_get' });
      expect(summaryOut).toContain('Connector client distribution: 0 platform(s) discovered.');
      expect(summaryOut).toContain('RELAYHALL_CONNECTOR_SIGNING_KEY');
      expect(summaryOut).toContain('publisher verification key');
      expect(summaryOut).toContain('windows-x64');

      // Unverified bundle surfaces verificationNote in both summary and detailed MCP output
      const unverifiedSvc = new ConnectorClientDistributionService({
        signingKeyEnv: instKp.pkcs8Base64,
        bundlesDir: unverifiedFix.bundlesDir,
        clientSignaturesDir: unverifiedFix.sigsDir,
        publisherKeyPath: unverifiedFix.pubKeyFile,
      });
      boardSpy.mockResolvedValue(unverifiedSvc.getStatus());
      const unverifiedOut = await clientGet.handler({}, { authorization: 'Bearer fixture', toolName: 'relayhall_connector_client_get' });
      expect(unverifiedOut).toContain('verified=false, servable=false, note=');
      expect(unverifiedOut).toContain('possible fork');

      const detailedOut = JSON.parse(await clientGet.handler(
        { response_format: 'detailed' },
        { authorization: 'Bearer fixture', toolName: 'relayhall_connector_client_get' },
      )) as Record<string, any>;
      expect(detailedOut.configured).toBe(true);
      expect(detailedOut.platforms[0].verificationNote).toContain('possible fork');
    } finally {
      boardSpy.mockRestore();
      fs.rmSync(emptyTmp, { recursive: true, force: true });
      fs.rmSync(unverifiedFix.tmpDir, { recursive: true, force: true });
    }
  });
});
