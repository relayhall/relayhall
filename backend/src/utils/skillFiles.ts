import crypto from 'node:crypto';
import path from 'node:path';

export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_SKILL_FILES_PER_VERSION = 32;
export const MAX_SKILL_TOTAL_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_SKILL_REL_PATH_BYTES = 240;
export const MAX_SKILL_REL_PATH_SEGMENTS = 6;
export const SKILL_BLOB_STAGING_MAX_COUNT = 128;
export const SKILL_BLOB_STAGING_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const BLOCKED_EXTENSIONS = new Set([
  '.svg', '.html', '.htm', '.xhtml', '.exe', '.dll', '.so', '.dylib',
  '.msi', '.dmg', '.app', '.bat', '.cmd', '.com', '.zip', '.tar', '.gz', '.bin',
]);

const TEXT_EXTENSION_MIME: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.cjs': 'application/javascript',
  '.ts': 'text/typescript',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.ps1': 'text/x-powershell',
  '.py': 'text/x-python',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.css': 'text/css',
};

const EXTENSIONLESS_ALLOWED_NAMES = new Set([
  'SHA256SUMS', 'LICENSE', 'README', 'CHANGELOG', 'Makefile',
]);

export class SkillFileError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SkillFileError';
  }
}

export function normalizeSkillRelPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH', 'File path must be a string', { field: 'path' });
  }
  const value = raw.trim();
  if (!value || value.length > MAX_SKILL_REL_PATH_BYTES || Buffer.byteLength(value, 'utf8') > MAX_SKILL_REL_PATH_BYTES) {
    throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH',
      `File path must be 1..${MAX_SKILL_REL_PATH_BYTES} UTF-8 bytes`, { field: 'path' });
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH',
      'File path must be a clean relative POSIX path without leading/trailing slashes or control characters',
      { field: 'path' });
  }
  const segments = value.split('/');
  if (segments.length > MAX_SKILL_REL_PATH_SEGMENTS) {
    throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH',
      `File path may have at most ${MAX_SKILL_REL_PATH_SEGMENTS} segments`, { field: 'path' });
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SEGMENT_RE.test(seg)) {
      throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH',
        'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..', { field: 'path' });
    }
  }
  if (value.toLowerCase() === 'skill.md') {
    throw new SkillFileError(422, 'INVALID_SKILL_FILE_PATH',
      'SKILL.md is reserved for the canonical Skill document and cannot be attached as a file',
      { field: 'path' });
  }
  return value;
}

function extensionOf(filename?: string): { ext: string; base: string } {
  if (!filename) return { ext: '', base: '' };
  const base = path.posix.basename(filename.replace(/\\/g, '/'));
  const ext = path.posix.extname(base).toLowerCase();
  return { ext, base };
}

function isBinaryExecutableMagic(bytes: Buffer): boolean {
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true; // ELF
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // PE MZ
  if (bytes.length >= 4) {
    const magic32 = bytes.readUInt32BE(0);
    if (magic32 === 0xfeedface || magic32 === 0xfeedfacf || magic32 === 0xcefaedfe || magic32 === 0xcffaedfe || magic32 === 0xcafebabe) {
      return true; // Mach-O / Fat
    }
  }
  return false;
}

function sniffBinaryMime(bytes: Buffer, ext: string): string | null {
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('ascii') === '%PDF-') {
    if (ext && ext !== '.pdf') {
      throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'PDF bytes do not match file extension');
    }
    return 'application/pdf';
  }
  if (bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    if (ext && ext !== '.png') {
      throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'PNG bytes do not match file extension');
    }
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    if (ext && ext !== '.jpg' && ext !== '.jpeg') {
      throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'JPEG bytes do not match file extension');
    }
    return 'image/jpeg';
  }
  if (bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    if (ext && ext !== '.webp') {
      throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'WebP bytes do not match file extension');
    }
    return 'image/webp';
  }
  return null;
}

export function validateSkillBlob(
  bytes: Buffer,
  opts: { filename?: string; declaredMime?: string } = {},
): { sha256: string; byteSize: number; mime: string } {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new SkillFileError(422, 'EMPTY_SKILL_FILE', 'Attached Skill files must be non-empty');
  }
  if (bytes.length > MAX_SKILL_FILE_BYTES) {
    throw new SkillFileError(413, 'FILE_TOO_LARGE',
      `Attached Skill files must be at most ${MAX_SKILL_FILE_BYTES} bytes (2 MiB)`);
  }

  const { ext, base } = extensionOf(opts.filename);
  const declared = (opts.declaredMime || '').split(';')[0].trim().toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)
      || declared === 'image/svg+xml' || declared === 'text/html' || declared === 'application/xhtml+xml'
      || declared === 'application/x-msdownload' || declared === 'application/x-executable') {
    throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE',
      'HTML, SVG, archive, and compiled binary file types are not permitted in Skill bundles');
  }
  if (isBinaryExecutableMagic(bytes)) {
    throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE',
      'Compiled binary executables are not permitted in Skill bundles');
  }

  const binaryMime = sniffBinaryMime(bytes, ext);
  if (binaryMime) {
    return {
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      byteSize: bytes.length,
      mime: binaryMime,
    };
  }

  if (ext === '.pdf' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE',
      `File bytes do not match ${ext} magic header`);
  }

  let mime = TEXT_EXTENSION_MIME[ext];
  if (!mime) {
    if (!ext && (!base || EXTENSIONLESS_ALLOWED_NAMES.has(base))) {
      mime = 'text/plain';
    } else {
      throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE',
        `Unsupported Skill file extension '${ext || '(none)'}'`);
    }
  }

  if (bytes.includes(0)) {
    throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'Text/script Skill files cannot contain NUL bytes');
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SkillFileError(415, 'UNSUPPORTED_SKILL_FILE_TYPE', 'Text/script Skill files must be valid UTF-8');
  }

  return {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.length,
    mime,
  };
}

export interface SkillBundleFileEntry {
  path: string;
  sha256: string;
  byteSize: number;
  executable: boolean;
}

export function sortSkillBundleFiles<T extends { path: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
}

export function computeSkillBundleSha256(
  contentSha256: string,
  skillMd: string,
  files: readonly SkillBundleFileEntry[],
): string {
  const skillMdBytes = Buffer.byteLength(skillMd, 'utf8');
  const sorted = sortSkillBundleFiles(files);
  const lines = [
    'relayhall-skill-bundle/v1',
    `SKILL.md ${contentSha256} ${skillMdBytes}`,
    ...sorted.map((f) => `file ${f.path} ${f.sha256} ${f.byteSize} ${f.executable ? 1 : 0}`),
  ];
  return crypto.createHash('sha256').update(`${lines.join('\n')}\n`, 'utf8').digest('hex');
}

export function formatSkillSha256Sums(files: readonly { path: string; sha256: string }[]): string {
  const sorted = sortSkillBundleFiles(files);
  if (sorted.length === 0) return '';
  return `${sorted.map((f) => `${f.sha256}  ${f.path}`).join('\n')}\n`;
}

export function sanitizeDownloadFilename(relPath: string): string {
  const base = path.posix.basename(relPath);
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned || 'file';
}

export function isTextSkillFileMime(mime: string): boolean {
  const lower = mime.toLowerCase();
  return lower.startsWith('text/')
    || lower === 'application/javascript'
    || lower === 'application/json'
    || lower === 'application/yaml'
    || lower === 'application/toml';
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}
