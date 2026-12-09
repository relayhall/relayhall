import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'abcd1234'.repeat(8);

import { authMiddleware } from '../middleware/auth';
import { sharedAuthorizationMiddleware } from '../middleware/sharedAuthorization';
import { registerProtectedRoutes } from '../routeRegistry';
import connectorsClientPublicRouter from '../routes/connectorsClient';
import { principalService } from '../services/PrincipalService';
import { toolRegistryService } from '../services/ToolRegistryService';
import { apiErrorHandler } from '../utils/apiErrors';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function generateTestPkcs8(): string {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64');
}

describe('Connector client full-app mount & authorization gate (LC-L2a DoD #3)', () => {
  let server: http.Server;
  let baseUrl = '';
  let savedSigningKey: string | undefined;

  const authSpy = jest.spyOn(principalService, 'authenticatePrincipalKey');
  const bumpSpy = jest.spyOn(principalService, 'bumpLastSeen').mockImplementation(() => undefined as any);
  const areaSpy = jest.spyOn(toolRegistryService, 'isAreaAllowedForActor').mockResolvedValue(true);

  beforeAll(async () => {
    savedSigningKey = process.env.RELAYHALL_CONNECTOR_SIGNING_KEY;
    const app = express();
    app.use(express.json());
    app.use('/connectors/client', connectorsClientPublicRouter);
    const protectedRouter = express.Router();
    protectedRouter.use(authMiddleware, sharedAuthorizationMiddleware);
    registerProtectedRoutes((mountPath, ...handlers) => protectedRouter.use(mountPath, ...handlers));
    app.use('/', protectedRouter);
    app.use(apiErrorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    authSpy.mockRestore();
    bumpSpy.mockRestore();
    areaSpy.mockRestore();
    if (savedSigningKey === undefined) delete process.env.RELAYHALL_CONNECTOR_SIGNING_KEY;
    else process.env.RELAYHALL_CONNECTOR_SIGNING_KEY = savedSigningKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    authSpy.mockReset();
  });

  it('pins server.ts public mount before protected funnel and routeRegistry /connectors mount', () => {
    const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'backend', 'src', 'server.ts'), 'utf8');
    const pubPos = serverSrc.indexOf("app.use('/connectors/client', connectorsClientPublicRouter);");
    const protPos = serverSrc.indexOf('registerProtectedRoutes(protectedRouter);');
    expect(pubPos).toBeGreaterThan(-1);
    expect(protPos).toBeGreaterThan(pubPos);

    const registrySrc = fs.readFileSync(path.join(REPO_ROOT, 'backend', 'src', 'routeRegistry.ts'), 'utf8');
    expect(registrySrc).toContain("path: '/connectors'");
  });

  it('serves /connectors/client/served-set unauthenticated (503 unconfigured -> 200 configured) and fails closed on /connectors/client/status', async () => {
    delete process.env.RELAYHALL_CONNECTOR_SIGNING_KEY;

    // 1. Public unauthenticated served-set returns 503 when signing key is unset
    const unconfRes = await fetch(`${baseUrl}/connectors/client/served-set`);
    expect(unconfRes.status).toBe(503);
    const unconfBody = (await unconfRes.json()) as { code: string };
    expect(unconfBody.code).toBe('CONNECTOR_SIGNING_KEY_UNCONFIGURED');

    // 2. Public unauthenticated served-set returns 200 once signing key is set
    process.env.RELAYHALL_CONNECTOR_SIGNING_KEY = generateTestPkcs8();
    const okPublicRes = await fetch(`${baseUrl}/connectors/client/served-set`);
    expect(okPublicRes.status).toBe(200);
    const okPublicBody = (await okPublicRes.json()) as { schemaVersion: string; signature: { signatureBase64: string } };
    expect(okPublicBody.schemaVersion).toBe('rh.connector-served-set/1');
    expect(okPublicBody.signature.signatureBase64.length).toBeGreaterThan(20);

    // 3. Protected status route returns 401 when unauthenticated
    const noAuthDirect = await fetch(`${baseUrl}/connectors/client/status`);
    expect(noAuthDirect.status).toBe(401);

    // 4. Protected status route returns 403 without services:read
    authSpy.mockResolvedValue({
      principal: {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'human',
        handle: 'no-read',
        displayName: 'No Read',
        status: 'active',
        role: null,
        legacyIdentity: null,
        parentPrincipalId: null,
        boundTaskId: null,
        mintedUnderWarrantId: null,
      } as any,
      credential: {
        id: '22222222-2222-4222-8222-222222222222',
        scopes: ['tasks:read'],
        transport: 'any',
        narrowedScopes: [],
      } as any,
    });
    const forbiddenRes = await fetch(`${baseUrl}/connectors/client/status`, {
      headers: { Authorization: 'Bearer rh_dev_noread000001.0000000000000000000000' },
    });
    expect(forbiddenRes.status).toBe(403);

    // 5. Protected status route returns 200 with services:read
    authSpy.mockResolvedValue({
      principal: {
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'human',
        handle: 'with-read',
        displayName: 'With Read',
        status: 'active',
        role: null,
        legacyIdentity: null,
        parentPrincipalId: null,
        boundTaskId: null,
        mintedUnderWarrantId: null,
      } as any,
      credential: {
        id: '44444444-4444-4444-8444-444444444444',
        scopes: ['services:read'],
        transport: 'any',
        narrowedScopes: [],
      } as any,
    });
    const allowedRes = await fetch(`${baseUrl}/connectors/client/status`, {
      headers: { Authorization: 'Bearer rh_dev_withread0001.0000000000000000000000' },
    });
    expect(allowedRes.status).toBe(200);
    const allowedBody = (await allowedRes.json()) as { configured: boolean };
    expect(allowedBody.configured).toBe(true);
  });
});
