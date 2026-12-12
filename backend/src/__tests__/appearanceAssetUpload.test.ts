/** POST /api/admin/appearance/assets/:kind accepts exactly one file part named `asset`. */
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';

const putAsset = jest.fn();

jest.mock('../services/AppearanceService', () => ({
  appearanceService: { putAsset: (...args: unknown[]) => putAsset(...args) },
  AppearanceValidationError: class extends Error {},
  AssetRejected: class extends Error {},
  isAssetKind: () => true,
  isUploadableAssetKind: (kind: string) => kind === 'logo',
}));
jest.mock('../services/AppearanceEnterprise', () => ({
  isCustomJsHostEnabled: () => false,
  MAX_FONT_BYTES: 1024 * 1024,
}));
jest.mock('../services/StepUpService', () => ({
  StepUpError: class extends Error {},
  stepUpService: {},
}));
jest.mock('../utils/credentialAuthority', () => ({
  resolveIssuerAuthority: () => ({ canManage: true }),
}));
jest.mock('../utils/taskAutomationRole', () => ({ resolveActorRole: () => 'root' }));
jest.mock('../middleware/pollCache', () => ({ bumpPollCacheGenerations: jest.fn() }));

import router from '../routes/appearanceAdmin';

const BOUNDARY = 'rhTestBoundary';

function part(name: string, body: Buffer, filename?: string): Buffer {
  const disposition = filename
    ? `form-data; name="${name}"; filename="${filename}"\r\nContent-Type: image/png`
    : `form-data; name="${name}"`;
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: ${disposition}\r\n\r\n`),
    body,
    Buffer.from('\r\n'),
  ]);
}

function multipart(...parts: Buffer[]): Buffer {
  return Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

async function upload(body: Buffer): Promise<{ status: number; json: any }> {
  const app = express();
  app.use((req, _res, next) => { (req as any).principal = { id: 'p1', role: 'root' }; next(); });
  app.use('/', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/assets/logo',
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': body.length },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.end(body);
    });
  } finally {
    server.close();
  }
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

beforeEach(() => {
  putAsset.mockReset();
  putAsset.mockImplementation(async (kind: string, bytes: Buffer) => ({
    id: 'a1', kind, mime: 'image/png', width: 1, height: 1, byteSize: bytes.length, sha256: 'abc',
  }));
});

describe('appearance asset upload', () => {
  it('stores a single file part named asset', async () => {
    const res = await upload(multipart(part('asset', PNG, 'logo.png')));
    expect(res.status).toBe(201);
    expect(putAsset).toHaveBeenCalledWith('logo', PNG, 'p1');
  });

  it('accepts the exact upload limit and refuses one byte more without storing it', async () => {
    const limit = 512 * 1024;
    const atLimit = Buffer.alloc(limit, 1);
    expect((await upload(multipart(part('asset', atLimit, 'logo.png')))).status).toBe(201);
    expect(putAsset).toHaveBeenCalledWith('logo', atLimit, 'p1');
    putAsset.mockClear();
    const res = await upload(multipart(part('asset', Buffer.alloc(limit + 1, 1), 'logo.png')));
    expect(res.status).toBe(413);
    expect(res.json.code).toBe('FILE_TOO_LARGE');
    expect(putAsset).not.toHaveBeenCalled();
  });

  it('refuses a second file part', async () => {
    const res = await upload(multipart(part('asset', PNG, 'a.png'), part('asset', PNG, 'b.png')));
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('ONE_FILE_REQUIRED');
    expect(putAsset).not.toHaveBeenCalled();
  });

  it('refuses an extra form field', async () => {
    const res = await upload(multipart(part('asset', PNG, 'a.png'), part('note', Buffer.from('x'))));
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('ONE_FILE_REQUIRED');
    expect(putAsset).not.toHaveBeenCalled();
  });
});
