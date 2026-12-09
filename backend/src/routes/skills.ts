// skills.ts - immutable Agent Skills registry REST contract.
import { Router, Request, Response, NextFunction } from 'express';
import Busboy from 'busboy';
import {
  skillManager, SkillContractError, SkillProvenance, SkillVersionStatus, type SkillViewer,
} from '../services/SkillManager';
import { ApiRateLimiter } from '../middleware/apiRateLimit';
import { loginClientKey } from '../middleware/loginRateLimit';
import {
  MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES_PER_VERSION, SkillFileError, sanitizeDownloadFilename,
} from '../utils/skillFiles';
import { skillViewerAccount } from '../utils/skillViewer';
import { groupTransferStandingOf, sendGroupTransferRefusal, GroupOwnershipTransferError } from '../services/GroupOwnershipTransfer';
import { lifecyclePolicyDenialEnvelope } from '../services/LifecyclePolicyService';
import { AuthRequest } from '../middleware/auth';
import { isStringTooLongError, sendStringTooLongError, sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { filterAuthorizedResources, actorFromRequest } from '../middleware/sharedAuthorization';
import { auditActorFromRequest } from '../utils/auditActor';
import { markSkillRefusalRecorded, wasSkillRefusalRecorded, SkillRefusalAuditError } from '../utils/skillRefusalAudit';
import { UUID_RE as PATH_UUID_RE } from '../middleware/validate';

const router = Router();
const VERSION_FIELDS = [
  'skill_md', 'description', 'usage_instructions', 'category', 'config', 'tags',
  'provenance', 'source_uri', 'files',
];
const CREATE_FIELDS = ['name', ...VERSION_FIELDS, 'is_global'];
const QUERY_LIMITS = { category: 100, tag: 128, search: 256, path: 240 } as const;
const skillBlobUploadLimiter = new ApiRateLimiter(60, 60_000);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVENANCE: SkillProvenance[] = ['human-authored', 'imported', 'agent-drafted'];
/** skill_versions.version is a PostgreSQL integer. */
const SKILL_VERSION_NUMBER_MAX = 2147483647;

function actor(req: AuthRequest): string | undefined { return req.principal?.id; }
function canManage(req: AuthRequest): boolean {
  return req.scopes?.includes('root') === true
    || req.scopes?.includes('skills:write') === true
    || req.scopes?.includes('skills:admin') === true;
}
/** Registry administration: root or skills:admin (publish, retire, audience, owner). */
function administers(req: AuthRequest): boolean {
  return req.scopes?.includes('root') === true || req.scopes?.includes('skills:admin') === true;
}
/** Card d67e6990: the caller's draft visibility (SkillManager.SkillViewer).
 * Exported (card 5854f0d6): the Timeline builds its skill viewer HERE, so its
 * draft rule cannot drift from the registry's. */
export function viewerOf(req: AuthRequest, allOwners = false): SkillViewer {
  return {
    accountId: skillViewerAccount(actorFromRequest(req)),
    manage: canManage(req),
    administrator: administers(req),
    allOwners,
  };
}
function readIfMatchRevision(req: Request, res: Response): string | null {
  const raw = req.headers['if-match'];
  if (raw === undefined) {
    sendApiError(res, 400, 'REVISION_REQUIRED', 'The last observed revision is required (If-Match)');
    return null;
  }
  if (typeof raw !== 'string') {
    sendApiError(res, 400, 'INVALID_REVISION_PRECONDITION', 'If-Match must be one strong UUID revision');
    return null;
  }
  const trimmed = raw.trim();
  const quoted = /^"([^"]*)"$/.exec(trimmed);
  const revision = quoted ? quoted[1] : trimmed;
  if (!revision || trimmed === '*' || /^W\//i.test(trimmed) || revision.includes(',') || !UUID_RE.test(revision)) {
    sendApiError(res, 400, 'INVALID_REVISION_PRECONDITION', 'If-Match must be one strong UUID revision');
    return null;
  }
  return revision;
}

function checkQueryKeys(req: Request, res: Response, allowed: string[]): boolean {
  for (const [key, value] of Object.entries(req.query)) {
    if (!allowed.includes(key)) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${key}'`);
      return false;
    }
    if (Array.isArray(value) || typeof value !== 'string' || value.length === 0) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', `Query parameter '${key}' must be one non-empty string`);
      return false;
    }
    const limit = QUERY_LIMITS[key as keyof typeof QUERY_LIMITS];
    if (limit !== undefined && value.length > limit) {
      sendApiError(res, 400, 'QUERY_VALUE_TOO_LONG',
        `Query parameter '${key}' must be at most ${limit} characters`, undefined,
        { field: key, maxLength: limit });
      return false;
    }
  }
  return true;
}

function validateVersionBody(body: unknown, create: boolean): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'request body must be an object';
  const value = body as Record<string, unknown>;
  const allowed = create ? CREATE_FIELDS : VERSION_FIELDS;
  for (const key of Object.keys(value)) if (!allowed.includes(key)) return `Unknown field '${key}' in request body`;
  if (!create && Object.keys(value).length === 0) return 'request body must contain Version content or metadata';
  if (create && (typeof value.name !== 'string' || !value.name.trim())) return 'name is required';
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 64)) {
    return 'name must be a string of at most 64 characters';
  }
  if (value.skill_md !== undefined && (typeof value.skill_md !== 'string' || !value.skill_md)) {
    return 'skill_md must be a non-empty string';
  }
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 1024)) {
    return 'description must be a string of at most 1024 characters';
  }
  if (value.usage_instructions !== undefined
      && (typeof value.usage_instructions !== 'string' || value.usage_instructions.length > 524288)) {
    return 'usage_instructions must be a string of at most 524288 characters';
  }
  if (value.category !== undefined && (typeof value.category !== 'string' || value.category.length > 100)) {
    return 'category must be a string of at most 100 characters';
  }
  if (value.config !== undefined && (!value.config || typeof value.config !== 'object' || Array.isArray(value.config))) {
    return 'config must be a JSON object';
  }
  if (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.length > 64
      || value.tags.some(tag => typeof tag !== 'string' || !tag || tag.length > 100))) {
    return 'tags must contain at most 64 non-empty strings of at most 100 characters';
  }
  if (value.provenance !== undefined && !PROVENANCE.includes(value.provenance as SkillProvenance)) {
    return `provenance must be one of: ${PROVENANCE.join(', ')}`;
  }
  if (value.source_uri !== undefined && (typeof value.source_uri !== 'string' || !value.source_uri.trim()
      || value.source_uri.length > 2048)) return 'source_uri must be a non-blank string of at most 2048 characters';
  if (value.provenance === 'imported' && typeof value.source_uri !== 'string') {
    return 'imported provenance requires source_uri';
  }
  if (value.is_global !== undefined && typeof value.is_global !== 'boolean') return 'is_global must be a boolean';
  if (value.files !== undefined) {
    if (!Array.isArray(value.files) || value.files.length > MAX_SKILL_FILES_PER_VERSION) {
      return `files must be an array of at most ${MAX_SKILL_FILES_PER_VERSION} attached file descriptors`;
    }
    for (const item of value.files) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return 'each file entry must be an object';
      const entry = item as Record<string, unknown>;
      for (const k of Object.keys(entry)) {
        if (k !== 'path' && k !== 'sha256' && k !== 'executable') return `Unknown field '${k}' in files entry`;
      }
      if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string') {
        return 'each files entry requires string path and sha256';
      }
      if (entry.executable !== undefined && typeof entry.executable !== 'boolean') {
        return 'files entry executable must be a boolean';
      }
    }
  }
  return null;
}

function validateNoteOnly(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) return 'request body must be an object';
  const value = body as Record<string, unknown>;
  for (const key of Object.keys(value)) if (key !== 'note') return `Unknown field '${key}' in request body`;
  if (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 4000)) {
    return 'note must be a string of at most 4000 characters';
  }
  return null;
}

function sendSkillError(res: Response, error: unknown, context: string): void {
  if (wasSkillRefusalRecorded(error)) markSkillRefusalRecorded(res);
  if (error instanceof SkillRefusalAuditError) { const errorId = logCaughtFailure('[Skills audit] refusal failed:', error); sendApiError(res, 500, 'AUDIT_WRITE_FAILED', 'Failed to record the refused Skill act', undefined, { errorId }); return; }
  const policy = lifecyclePolicyDenialEnvelope(error);
  if (policy) {
    sendApiError(res, policy.status, policy.code, policy.message, undefined, policy.details);
    return;
  }
  if (error instanceof SkillContractError || error instanceof SkillFileError) {
    sendApiError(res, error.status, error.code, error.message, undefined, error.details);
    return;
  }
  if (isStringTooLongError(error)) { sendStringTooLongError(res, 'skill', error); return; }
  const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
  if (code === '23505') { sendApiError(res, 409, 'SKILL_NAME_TAKEN', 'A Skill with that name already exists'); return; }
  if (code === '23514' || code === '55000') {
    // The constraint's own message is a driver value (it can carry row
    // content); the fixed message plus the correlating errorId are the
    // contract (card 49399562).
    const errorId = logCaughtFailure(`[Skills API] ${context} lifecycle conflict:`, error);
    sendApiError(res, 409, 'SKILL_LIFECYCLE_CONFLICT', 'Illegal Skill lifecycle change', undefined, { errorId });
    return;
  }
  const errorId = logCaughtFailure(`[Skills API] ${context} failed:`, error);
  sendApiError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error', undefined, { errorId });
}

// Card 9cdc6b27: skills.id and skill_versions.id are uuid columns, and the
// authorization stage resolves a Skill by NAME as well as by id, so a Skill
// name in the path reached a uuid-typed query and the cast failure surfaced
// as a 500. Every :id and :version route refuses a malformed one by name here,
// before its handler reads anything; an unknown UUID still answers 404 from
// the read. A Version reference is a Version UUID or a Version number.
router.param('id', (_req: Request, res: Response, next: NextFunction, id: string): void => {
  if (!PATH_UUID_RE.test(id)) {
    sendApiError(res, 400, 'INVALID_SKILL_ID', 'skill id must be a full UUID',
      'Address a Skill by its id; find the id by name with GET /skills?search=<name>');
    return;
  }
  next();
});
router.param('version', (_req: Request, res: Response, next: NextFunction, ref: string): void => {
  const isNumber = /^\d+$/.test(ref) && Number(ref) <= SKILL_VERSION_NUMBER_MAX;
  if (!isNumber && !PATH_UUID_RE.test(ref)) {
    sendApiError(res, 400, 'INVALID_SKILL_VERSION_ID',
      `skill version must be a full Version UUID or a Version number from 0 to ${SKILL_VERSION_NUMBER_MAX}`);
    return;
  }
  next();
});

router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['category', 'tag', 'search', 'owner'])) return;
    const { category, tag, search, owner } = req.query as Record<string, string | undefined>;
    // Card d67e6990: `owner=all` is the registry administrator's view of every
    // owner's drafts; the default lists published Skills, the caller's own
    // (and its Groups') drafts, unowned drafts and, for an administrator, the
    // review queue.
    if (owner !== undefined && owner !== 'all') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', "Query parameter 'owner' must be 'all'"); return;
    }
    if (owner === 'all' && !administers(req)) {
      sendApiError(res, 403, 'SKILLS_ADMIN_REQUIRED',
        "owner=all lists every owner's drafts and requires skills:admin; omit it to list your own and the shared registry"); return;
    }
    const listedSkills = await skillManager.list({ category, tag, search }, viewerOf(req, owner === 'all'));
    const skills = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      listedSkills,
      (skill) => ({ type: 'skill', id: skill.id }),
    );
    // Card d67e6990: the view this list answers, so a dashboard can offer the
    // administrator's every-owner view without a second read.
    res.json({ success: true, skills, viewer: { administrator: administers(req), allOwners: owner === 'all' } });
  } catch (error) {
    sendSkillError(res, error, 'list');
  }
});

router.get('/:id/versions', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json({ success: true, versions: await skillManager.listVersions(req.params.id, viewerOf(req)) });
  } catch (error) { sendSkillError(res, error, 'list versions'); }
});

// Full immutable content is deliberately a skills:use disclosure surface.
//
// RH-P3.C4 (strategy §2.10 cache doctrine, ratified C3): the version-pinned
// DISPOSABLE skill cache revalidates at session start, and revalidation needs
// a 304 — an ETag a caller can never spend is not etag support. The digest is
// still computed and the authorization still runs BEFORE the comparison, so a
// caller who may not read this version gets its error, never a 304 that would
// confirm the content it holds is current.
// Guard static /files/SHA256SUMS, /files/raw, /files route ordering ahead of /:version (E1514).
router.get('/:id/versions/:version/files/SHA256SUMS', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const sums = await skillManager.getVersionSha256Sums(req.params.id, req.params.version, viewerOf(req));
    const etag = `"${sums.bundleSha256}"`;
    res.setHeader('ETag', etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Skill-Bundle-Sha256', sums.bundleSha256);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) { res.status(304).end(); return; }
    res.type('text/plain; charset=utf-8').send(sums.text);
  } catch (error) { sendSkillError(res, error, 'read version SHA256SUMS'); }
});

router.get('/:id/versions/:version/files/raw', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['path'])) return;
    const rawPath = req.query.path;
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      sendApiError(res, 400, 'INVALID_SKILL_FILE_PATH', 'Query parameter path is required');
      return;
    }
    const file = await skillManager.getVersionFile(req.params.id, req.params.version, rawPath, viewerOf(req));
    const etag = `"${file.sha256}"`;
    res.setHeader('ETag', etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeDownloadFilename(file.path)}"`);
    res.setHeader('X-Skill-File-Sha256', file.sha256);
    res.setHeader('X-Skill-Bundle-Sha256', file.bundleSha256);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) { res.status(304).end(); return; }
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Length', String(file.byteSize));
    res.send(file.bytes);
  } catch (error) { sendSkillError(res, error, 'download version file'); }
});

router.get('/:id/versions/:version/files', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const manifest = await skillManager.listVersionFiles(req.params.id, req.params.version, viewerOf(req));
    res.json({ success: true, ...manifest });
  } catch (error) { sendSkillError(res, error, 'list version files'); }
});

router.get('/:id/versions/:version/content', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const version = await skillManager.getVersion(req.params.id, req.params.version, true, viewerOf(req));
    const etag = `"${version.content_sha256}"`;
    res.setHeader('ETag', etag);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return;
    }
    res.json({ success: true, version });
  } catch (error) { sendSkillError(res, error, 'read full version'); }
});

/**
 * RFC 9110 §13.1.2, weak comparison. `*` matches any existing representation;
 * a list matches if any member equals the tag with its `W/` prefix ignored.
 */
function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const candidates = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (candidates.includes('*')) return true;
  const strip = (value: string): string => (value.startsWith('W/') ? value.slice(2) : value);
  return candidates.some((candidate) => strip(candidate) === strip(etag));
}

router.get('/:id/versions/:version', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json({ success: true, version: await skillManager.getVersion(
      req.params.id, req.params.version, false, viewerOf(req),
    ) });
  } catch (error) { sendSkillError(res, error, 'read version'); }
});

router.get('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    res.json({ success: true, skill: await skillManager.getById(req.params.id, viewerOf(req)) });
  } catch (error) { sendSkillError(res, error, 'read'); }
});

router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const invalid = validateVersionBody(req.body, true);
    if (invalid) { sendApiError(res, invalid.startsWith('Unknown') ? 400 : 422,
      invalid.startsWith('Unknown') ? 'UNKNOWN_FIELD' : 'INVALID_SKILL_VALUE', invalid); return; }
    const body = { ...req.body };
    if (body.provenance === undefined) body.provenance = req.principal?.kind === 'human' ? 'human-authored' : 'agent-drafted';
    // Card d67e6990: the creating chain's Account owns the new Skill.
    const skill = await skillManager.create(body, actor(req), auditActorFromRequest(req),
      skillViewerAccount(actorFromRequest(req)));
    res.status(201).json({ success: true, skill });
  } catch (error) { sendSkillError(res, error, 'create'); }
});

router.post('/:id/blobs', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const rateDecision = skillBlobUploadLimiter.check(actor(req) || loginClientKey(req));
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSeconds));
      sendApiError(res, 429, 'RATE_LIMITED', 'Skill blob upload rate limit exceeded; retry shortly');
      return;
    }
    await skillManager.assertCanStageBlob(req.params.id, viewerOf(req));
    const contentType = String(req.headers['content-type'] || '');
    const headerFilename = typeof req.headers['x-skill-filename'] === 'string'
      ? req.headers['x-skill-filename']
      : (typeof req.headers['x-skill-path'] === 'string' ? req.headers['x-skill-path'] : undefined);

    if (/^multipart\/form-data(?:;|$)/i.test(contentType)) {
      let parser: Busboy.Busboy;
      try {
        parser = Busboy({
          headers: req.headers,
          limits: { files: 1, fields: 2, parts: 3, fileSize: MAX_SKILL_FILE_BYTES },
        });
      } catch {
        sendApiError(res, 400, 'MALFORMED_MULTIPART', 'Malformed multipart upload');
        return;
      }
      let fileSeen = false;
      let fileTooLarge = false;
      let invalidPart = false;
      let uploadFilename = headerFilename;
      let uploadMime: string | undefined;
      const chunks: Buffer[] = [];
      let completed = false;
      parser.on('file', (fieldName, stream, info) => {
        if (fieldName !== 'file' || fileSeen) { invalidPart = true; stream.resume(); return; }
        fileSeen = true;
        if (!uploadFilename && info?.filename) uploadFilename = info.filename;
        if (info?.mimeType) uploadMime = info.mimeType;
        stream.on('limit', () => { fileTooLarge = true; });
        stream.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      });
      parser.on('field', (name, value) => {
        if ((name === 'path' || name === 'filename') && typeof value === 'string' && value.trim()) {
          uploadFilename = value.trim();
        }
      });
      parser.on('filesLimit', () => { invalidPart = true; });
      parser.on('fieldsLimit', () => { invalidPart = true; });
      parser.on('partsLimit', () => { invalidPart = true; });
      parser.on('error', () => {
        if (completed) return;
        completed = true;
        sendApiError(res, 400, 'MALFORMED_MULTIPART', 'Malformed multipart upload');
      });
      parser.on('close', async () => {
        if (completed) return;
        completed = true;
        if (fileTooLarge) {
          sendApiError(res, 413, 'FILE_TOO_LARGE', 'Attached Skill files must be 2 MiB or smaller');
          return;
        }
        if (invalidPart || !fileSeen) {
          sendApiError(res, 400, 'ONE_FILE_REQUIRED', 'Upload one multipart field named file');
          return;
        }
        try {
          const blob = await skillManager.stageBlob(
            req.params.id,
            Buffer.concat(chunks),
            { filename: uploadFilename, declaredMime: uploadMime },
            viewerOf(req),
            actor(req),
          );
          res.status(201).json({ success: true, blob });
        } catch (error) { sendSkillError(res, error, 'stage blob'); }
      });
      req.pipe(parser);
      return;
    }

    if (/^application\/json(?:;|$)/i.test(contentType)) {
      sendApiError(res, 415, 'MULTIPART_OR_BINARY_REQUIRED',
        'Stage Skill file blobs as multipart/form-data (field "file") or application/octet-stream');
      return;
    }

    const declaredLen = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_SKILL_FILE_BYTES) {
      sendApiError(res, 413, 'FILE_TOO_LARGE', 'Attached Skill files must be 2 MiB or smaller');
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_SKILL_FILE_BYTES) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('error', (err) => sendSkillError(res, err, 'read blob upload'));
    req.on('end', async () => {
      if (tooLarge) {
        sendApiError(res, 413, 'FILE_TOO_LARGE', 'Attached Skill files must be 2 MiB or smaller');
        return;
      }
      try {
        const blob = await skillManager.stageBlob(
          req.params.id,
          Buffer.concat(chunks),
          { filename: headerFilename, declaredMime: contentType },
          viewerOf(req),
          actor(req),
        );
        res.status(201).json({ success: true, blob });
      } catch (error) { sendSkillError(res, error, 'stage blob'); }
    });
  } catch (error) { sendSkillError(res, error, 'stage blob'); }
});

router.put('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const revision = readIfMatchRevision(req, res); if (revision === null) return;
    const invalid = validateVersionBody(req.body, false);
    if (invalid) { sendApiError(res, invalid.startsWith('Unknown') ? 400 : 422,
      invalid.startsWith('Unknown') ? 'UNKNOWN_FIELD' : 'INVALID_SKILL_VALUE', invalid); return; }
    const body = { ...req.body };
    if (body.provenance === undefined) body.provenance = req.principal?.kind === 'human' ? 'human-authored' : 'agent-drafted';
    const skill = await skillManager.update(req.params.id, body, revision, actor(req), auditActorFromRequest(req));
    res.status(201).json({ success: true, skill });
  } catch (error) { sendSkillError(res, error, 'create version'); }
});

function transitionRoute(status: SkillVersionStatus) {
  return async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      if (!checkQueryKeys(req, res, [])) return;
      const revision = readIfMatchRevision(req, res); if (revision === null) return;
      const invalid = validateNoteOnly(req.body);
      if (invalid) { sendApiError(res, invalid.startsWith('Unknown') ? 400 : 422,
        invalid.startsWith('Unknown') ? 'UNKNOWN_FIELD' : 'INVALID_SKILL_VALUE', invalid); return; }
      const version = await skillManager.transition(req.params.id, req.params.version, status,
        actor(req), req.body?.note, revision, auditActorFromRequest(req));
      res.json({ success: true, version });
    } catch (error) { sendSkillError(res, error, status); }
  };
}

router.post('/:id/versions/:version/submit-review', transitionRoute('review'));
router.post('/:id/versions/:version/reject', transitionRoute('draft'));
router.post('/:id/versions/:version/publish', transitionRoute('published'));
router.post('/:id/versions/:version/retire', transitionRoute('retired'));

router.patch('/:id/audience', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const revision = readIfMatchRevision(req, res); if (revision === null) return;
    if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.is_global !== 'boolean') {
      sendApiError(res, 422, 'INVALID_SKILL_VALUE', 'request body must contain only boolean is_global'); return;
    }
    res.json({ success: true, skill: await skillManager.setGlobal(req.params.id, req.body.is_global, revision, auditActorFromRequest(req)) });
  } catch (error) { sendSkillError(res, error, 'audience'); }
});

// Card d67e6990 (D24 part 1): assign or change a Skill's owner. Ceiling
// skills:admin, point action `admin`; a transfer involving a Group also needs a
// login session, root or an administrator, and a step-up (AZ-A12 clause 9(e)).
const OWNER_FIELDS = ['ownerPrincipalId', 'reason', 'stepUpToken'];
router.put('/:id/owner', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const revision = readIfMatchRevision(req, res); if (revision === null) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendApiError(res, 422, 'INVALID_SKILL_VALUE', 'request body must be an object'); return;
    }
    const unknown = Object.keys(body).find(key => !OWNER_FIELDS.includes(key));
    if (unknown) { sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${unknown}' in request body`); return; }
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      sendApiError(res, 422, 'INVALID_SKILL_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' }); return;
    }
    const result = await skillManager.changeOwner(req.params.id,
      { ownerPrincipalId: body.ownerPrincipalId, reason: body.reason }, revision,
      auditActorFromRequest(req), groupTransferStandingOf(req, body.stepUpToken));
    res.json({ success: true, changed: result.changed, skill: result.skill });
  } catch (error) {
    // The standing test audited its own refusal outside the transaction.
    if (error instanceof GroupOwnershipTransferError) { markSkillRefusalRecorded(res); sendGroupTransferRefusal(res, error); return; }
    sendSkillError(res, error, 'owner');
  }
});

router.delete('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const revision = readIfMatchRevision(req, res); if (revision === null) return;
    if (Object.keys(req.body ?? {}).length) { sendApiError(res, 400, 'UNKNOWN_FIELD', 'DELETE takes no request body'); return; }
    await skillManager.delete(req.params.id, revision, auditActorFromRequest(req));
    res.json({ success: true, message: 'Skill catalog deleted' });
  } catch (error) { sendSkillError(res, error, 'delete'); }
});

export default router;
