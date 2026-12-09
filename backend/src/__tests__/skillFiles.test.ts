import crypto from 'node:crypto';
import express from 'express';

jest.mock('../services/WebhookService', () => ({
  webhookService: { emitEvent: jest.fn() },
}));

jest.mock('../services/SkillManager', () => {
  const actual = jest.requireActual('../services/SkillManager');
  return {
    ...actual,
    skillManager: {
      list: jest.fn(),
      getById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      assertCanStageBlob: jest.fn(),
      stageBlob: jest.fn(),
      listVersionFiles: jest.fn(),
      getVersionSha256Sums: jest.fn(),
      getVersionFile: jest.fn(),
    },
  };
});

import skillsRoutes from '../routes/skills';
import { skillManager } from '../services/SkillManager';
import {
  MAX_SKILL_FILE_BYTES,
  computeSkillBundleSha256,
  formatSkillSha256Sums,
  normalizeSkillRelPath,
  validateSkillBlob,
} from '../utils/skillFiles';

const manager = skillManager as jest.Mocked<typeof skillManager>;
const SKILL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VERSION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const REV = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { principal?: { id: string; kind: string } }).principal = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'human',
    };
    (req as { scopes?: string[] }).scopes = ['skills:read', 'skills:use', 'skills:write'];
    next();
  });
  app.use('/skills', skillsRoutes);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('not listening');
    await run(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

describe('E1514 Skill file validation & deterministic bundle hashing', () => {
  it('validates clean relative POSIX paths and blocks traversal / SKILL.md collision', () => {
    expect(normalizeSkillRelPath('scripts/install.sh')).toBe('scripts/install.sh');
    for (const bad of ['', '/etc/passwd', '../x.sh', 'a/../b.sh', 'a\\b.sh', 'SKILL.md', 'skill.md', 'a/b/c/d/e/f/g.sh']) {
      expect(() => normalizeSkillRelPath(bad)).toThrow();
    }
  });

  it('allows UTF-8 scripts and magic-byte PDF/PNG/JPEG/WebP while blocking SVG/HTML/ELF/MZ/oversize', () => {
    const sh = validateSkillBlob(Buffer.from('#!/usr/bin/env bash\necho hi\n'), { filename: 'install.sh' });
    expect(sh.mime).toBe('text/x-shellscript');

    const pdf = validateSkillBlob(Buffer.from('%PDF-1.7\n...'), { filename: 'guide.pdf' });
    expect(pdf.mime).toBe('application/pdf');

    const png = validateSkillBlob(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), { filename: 'diagram.png' });
    expect(png.mime).toBe('image/png');

    expect(() => validateSkillBlob(Buffer.from('<svg></svg>'), { filename: 'icon.svg' })).toThrow();
    expect(() => validateSkillBlob(Buffer.from('<html></html>'), { filename: 'page.html' })).toThrow();
    expect(() => validateSkillBlob(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]), { filename: 'bin.sh' })).toThrow();
    expect(() => validateSkillBlob(Buffer.alloc(MAX_SKILL_FILE_BYTES + 1, 0x61), { filename: 'big.txt' })).toThrow();
  });

  it('produces order-independent canonical bundle_sha256 and GNU SHA256SUMS', () => {
    const md = '---\nname: bw-safe\ndescription: Safe\n---\n';
    const csha = crypto.createHash('sha256').update(md, 'utf8').digest('hex');
    const f1 = { path: 'bw-safe.js', sha256: '1'.repeat(64), byteSize: 40, executable: false };
    const f2 = { path: 'install.sh', sha256: '2'.repeat(64), byteSize: 20, executable: true };
    expect(computeSkillBundleSha256(csha, md, [f1, f2]))
      .toBe(computeSkillBundleSha256(csha, md, [f2, f1]));
    expect(formatSkillSha256Sums([f2, f1])).toBe(`${'1'.repeat(64)}  bw-safe.js\n${'2'.repeat(64)}  install.sh\n`);
  });
});

describe('E1514 REST routes: route ordering, 2 MiB parser cap & browser-safe headers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    manager.assertCanStageBlob.mockResolvedValue(undefined);
    manager.stageBlob.mockResolvedValue({ sha256: 'a'.repeat(64), byteSize: 12, mime: 'text/x-shellscript' });
    manager.listVersionFiles.mockResolvedValue({
      skillId: SKILL_ID,
      version: 1,
      versionId: VERSION_ID,
      bundleSha256: 'b'.repeat(64),
      fileCount: 1,
      totalFileBytes: 12,
      files: [{ path: 'install.sh', sha256: 'a'.repeat(64), byteSize: 12, mime: 'text/x-shellscript', executable: true }],
    });
    manager.getVersionSha256Sums.mockResolvedValue({
      bundleSha256: 'b'.repeat(64),
      text: `${'a'.repeat(64)}  install.sh\n`,
    });
    manager.getVersionFile.mockResolvedValue({
      skillId: SKILL_ID,
      version: 1,
      versionId: VERSION_ID,
      bundleSha256: 'b'.repeat(64),
      path: 'install.sh',
      sha256: 'a'.repeat(64),
      byteSize: 12,
      mime: 'text/x-shellscript',
      executable: true,
      bytes: Buffer.from('#!/bin/sh\n'),
    });
    manager.update.mockResolvedValue({ id: SKILL_ID, name: 'bw-safe', version: 2, revision: REV } as any);
  });

  it('matches /files, /files/SHA256SUMS, and /files/raw ahead of /:version and sets attachment + sandbox headers', async () => {
    await withServer(async (base) => {
      const listRes = await fetch(`${base}/skills/${SKILL_ID}/versions/1/files`);
      expect(listRes.status).toBe(200);
      expect((await listRes.json() as { fileCount: number }).fileCount).toBe(1);

      const sumsRes = await fetch(`${base}/skills/${SKILL_ID}/versions/1/files/SHA256SUMS`);
      expect(sumsRes.status).toBe(200);
      expect(await sumsRes.text()).toContain('install.sh');

      const rawRes = await fetch(`${base}/skills/${SKILL_ID}/versions/1/files/raw?path=install.sh`);
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rawRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(rawRes.headers.get('content-disposition')).toBe('attachment; filename="install.sh"');
      expect(rawRes.headers.get('x-skill-file-sha256')).toBe('a'.repeat(64));

      const notMod = await fetch(`${base}/skills/${SKILL_ID}/versions/1/files/raw?path=install.sh`, {
        headers: { 'If-None-Match': `"${'a'.repeat(64)}"` },
      });
      expect(notMod.status).toBe(304);
    });
  });

  it('rejects >2 MiB blob uploads with 413 before calling stageBlob and accepts binary uploads', async () => {
    await withServer(async (base) => {
      const bigRes = await fetch(`${base}/skills/${SKILL_ID}/blobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Skill-Filename': 'big.txt' },
        body: Buffer.alloc(MAX_SKILL_FILE_BYTES + 1, 0x61),
      });
      expect(bigRes.status).toBe(413);
      expect(manager.stageBlob).not.toHaveBeenCalled();

      const okRes = await fetch(`${base}/skills/${SKILL_ID}/blobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Skill-Filename': 'install.sh' },
        body: Buffer.from('#!/bin/sh\n'),
      });
      expect(okRes.status).toBe(201);
      expect(manager.stageBlob).toHaveBeenCalledTimes(1);
    });
  });

  it('accepts file-only PUT /skills/:id with attached file descriptors', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/skills/${SKILL_ID}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': REV },
        body: JSON.stringify({ files: [{ path: 'install.sh', sha256: 'a'.repeat(64), executable: true }] }),
      });
      expect(res.status).toBe(201);
      expect(manager.update).toHaveBeenCalledWith(
        SKILL_ID,
        expect.objectContaining({ files: [{ path: 'install.sh', sha256: 'a'.repeat(64), executable: true }] }),
        REV,
        '11111111-1111-4111-8111-111111111111',
        expect.any(Object),
      );
    });
  });
});
