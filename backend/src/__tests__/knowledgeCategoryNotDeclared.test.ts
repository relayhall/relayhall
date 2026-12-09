import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { resetKnowledgeHandleKeysetCache, sealKnowledgeHandle } from '../services/KnowledgeHandleSealer';

const mockPoolQuery = jest.fn();
const mockDial = jest.fn();
const mockEvaluateArms = jest.fn();
const mockRecordGet = jest.fn();

jest.mock('../db/connection', () => ({
  pool: { query: mockPoolQuery, connect: jest.fn() },
}));
jest.mock('../services/KnowledgeDialClient', () => ({
  dialKnowledgeSource: (...args: unknown[]) => mockDial(...args),
}));
jest.mock('../services/KnowledgeArmEvaluator', () => ({
  evaluateKnowledgeArms: (...args: unknown[]) => mockEvaluateArms(...args),
  isBoardSource: () => false,
  knowledgeAccountPrincipalId: () => 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}));
jest.mock('../services/KnowledgeAssertionSigner', () => ({
  signKnowledgeAssertion: jest.fn(),
}));
jest.mock('../services/KnowledgeChannelAuth', () => ({
  resolveChannelCredential: () => ({}),
  channelAuthDialOptions: () => ({}),
}));
jest.mock('../services/KnowledgeAuditService', () => ({
  recordKnowledgeGet: (...args: unknown[]) => mockRecordGet(...args),
  recordKnowledgeNeighbourhood: jest.fn(),
  recordKnowledgeLinks: jest.fn(),
  recordKnowledgeNotesList: jest.fn(),
  recordKnowledgeBacklinks: jest.fn(),
  recordKnowledgeEdges: jest.fn(),
}));
jest.mock('../utils/onboardingPack', () => ({
  boardEndpointFor: () => 'https://board.example.invalid',
}));

import { validateV2KnowledgeContent } from '../services/KnowledgeGetExecutor';
import { knowledgeContentsRouter } from '../routes/knowledge';
import { errorFromRest, McpToolError } from '../mcp/shape';
import * as rest from '../mcp/rest';
import { toolByName } from '../mcp/registry';

const SOURCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMPARTMENT_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HANDLE_KEY = crypto.randomBytes(32).toString('base64');

function validV2Answer(category: unknown, body = 'hello category check') {
  const buf = Buffer.from(body, 'utf8');
  return {
    protocol_version: 2,
    status: 'content',
    content_base64: buf.toString('base64'),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    offset: 0,
    byteLength: buf.length,
    totalBytes: buf.length,
    truncated: false,
    compartment: { id: COMPARTMENT_ID, label: 'Shared' },
    contentKind: 'docs',
    category,
    retrieval: { status: 'complete', reasons: [] },
  };
}

async function httpGetJson(app: express.Express, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`);
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS = JSON.stringify({ kh1: HANDLE_KEY });
  process.env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY = 'kh1';
  delete process.env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS;
  resetKnowledgeHandleKeysetCache();
});

describe('validateV2KnowledgeContent — SOURCE_CATEGORY_NOT_DECLARED vs concealment & protocol errors', () => {
  const payload = {
    v: 2 as const,
    iat: 1_700_000_000,
    s: SOURCE_ID,
    c: COMPARTMENT_ID,
    dv: 7,
    r: 'doc://1',
    f: { version: 2 as const, kinds: ['docs' as const], categories: ['relaybrain:note'] },
  };

  it('returns SOURCE_CATEGORY_NOT_DECLARED naming category and descriptor version when category is undeclared', () => {
    const out = validateV2KnowledgeContent(
      validV2Answer('acme:ghost'),
      payload,
      0,
      undefined,
      ['relaybrain:note', 'kf:shared'],
      ['relaybrain:note', 'kf:shared'],
    );
    expect(out).toEqual({
      ok: false,
      refused: 'SOURCE_CATEGORY_NOT_DECLARED',
      message: 'Source answer category "acme:ghost" is not declared by pinned descriptor version 7.',
    });
  });

  it('keeps source_protocol_error when category IS declared in descriptor version but excluded by handle filter', () => {
    const out = validateV2KnowledgeContent(
      validV2Answer('kf:archive'),
      payload,
      0,
      undefined,
      ['relaybrain:note', 'kf:archive'],
      ['relaybrain:note', 'kf:archive'],
    );
    expect(out).toEqual({ ok: false, refused: 'source_protocol_error' });
  });

  it('conceals project-coverage category exclusions without leaking SOURCE_CATEGORY_NOT_DECLARED', () => {
    const projectPayload = { ...payload, f: { version: 2 as const, kinds: ['docs' as const] } };
    const out = validateV2KnowledgeContent(
      validV2Answer('kf:private'),
      projectPayload,
      0,
      undefined,
      ['kf:project'],
      ['kf:project', 'kf:private'],
    );
    expect(out).toEqual({ ok: false, refused: 'source_protocol_error' });
  });

  it('keeps source_protocol_error without reflecting malformed or hostile category strings', () => {
    for (const bad of ['bad <script>alert(1)</script>', '', 'UPPER:CASE', 123]) {
      const out = validateV2KnowledgeContent(
        validV2Answer(bad),
        payload,
        0,
        undefined,
        ['relaybrain:note'],
        ['relaybrain:note'],
      );
      expect(out).toEqual({ ok: false, refused: 'source_protocol_error' });
    }
  });
});

describe('REST, MCP, and knowledge_get_audit flow for SOURCE_CATEGORY_NOT_DECLARED', () => {
  function setupRouteMocks(descriptorCategories: string[], answerCategory: string, arms: Record<string, unknown> = {}) {
    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM group_members')) return { rows: [] };
      if (sql.includes('FROM services s')) {
        return {
          rows: [{
            id: SOURCE_ID,
            slug: 'team-notes',
            status: 'published',
            retired_at: null,
            knowledge_claims_mode: 'none',
            knowledge_query_endpoint: 'https://source.example.invalid/q',
            knowledge_get_endpoint: 'https://source.example.invalid/get',
          }],
        };
      }
      if (sql.includes('descriptor')) {
        return {
          rows: [{
            descriptor: {
              knowledgeSource: {
                protocol_version: 2,
                compartment_mode: 'dynamic-opaque',
                categories: descriptorCategories,
              },
            },
          }],
        };
      }
      return { rows: [] };
    });
    mockEvaluateArms.mockResolvedValue(arms);
    mockDial.mockResolvedValue({ ok: true, status: 200, body: JSON.stringify(validV2Answer(answerCategory)) });

    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { authMethod: string; scopes: string[]; principalId: string }).authMethod = 'session';
      (req as unknown as { scopes: string[] }).scopes = ['knowledge-contents:read'];
      (req as unknown as { principalId: string }).principalId = ACCOUNT_ID;
      next();
    });
    app.use('/api/knowledge-contents', knowledgeContentsRouter);
    return app;
  }

  it('surfaces SOURCE_CATEGORY_NOT_DECLARED via REST 403, records audit outcome, and propagates through MCP errorFromRest', async () => {
    const app = setupRouteMocks(['relaybrain:note'], 'acme:unlisted');
    const handle = sealKnowledgeHandle({
      s: SOURCE_ID,
      dv: 4,
      c: COMPARTMENT_ID,
      r: 'doc://unlisted',
      f: { version: 2, kinds: ['docs'], categories: ['relaybrain:note'] },
    });

    const restRes = await httpGetJson(app, `/api/knowledge-contents?handle=${encodeURIComponent(handle)}`);
    expect(restRes.status).toBe(403);
    expect(restRes.body).toMatchObject({
      success: false,
      refused: 'SOURCE_CATEGORY_NOT_DECLARED',
      protocol_version: 2,
      status: 'refused',
      code: 'SOURCE_CATEGORY_NOT_DECLARED',
      error: 'Source answer category "acme:unlisted" is not declared by pinned descriptor version 4.',
      message: 'Source answer category "acme:unlisted" is not declared by pinned descriptor version 4.',
    });
    expect(typeof restRes.body.auditRef).toBe('string');

    expect(mockRecordGet).toHaveBeenCalledTimes(1);
    expect(mockRecordGet.mock.calls[0][1]).toMatchObject({
      sourceId: SOURCE_ID,
      outcome: 'SOURCE_CATEGORY_NOT_DECLARED',
      auditRef: restRes.body.auditRef,
    });

    const boardSpy = jest.spyOn(rest, 'board').mockRejectedValueOnce(
      errorFromRest('relayhall_knowledge_source_get', restRes.status, restRes.body, 'knowledge-contents:read'),
    );
    const mcpTool = toolByName('relayhall_knowledge_source_get')!;
    let caught: unknown;
    try {
      await mcpTool.handler({ handle }, { authorization: 'Bearer fixture', toolName: mcpTool.name });
    } catch (err) {
      caught = err;
    } finally {
      boardSpy.mockRestore();
    }
    expect(caught).toBeInstanceOf(McpToolError);
    const mcpMsg = (caught as McpToolError).message;
    expect(mcpMsg).toContain('[SOURCE_CATEGORY_NOT_DECLARED]');
    expect(mcpMsg).toContain('acme:unlisted');
    expect(mcpMsg).toContain('pinned descriptor version 4');
  });

  it('does not emit SOURCE_CATEGORY_NOT_DECLARED when project coverage conceals an item outside a matched Project (S0a allow-list)', async () => {
    // S0a (card 029705b4): the answer carries no compartment placement, so a Project-only
    // caller is refused by the allow-list, concealed like every other refusal; the
    // category takes no part and the declared-category refusal is never named.
    const app = setupRouteMocks(['kf:project', 'kf:private'], 'kf:private', { coverageBasis: 'project' });
    const handle = sealKnowledgeHandle({
      s: SOURCE_ID,
      dv: 2,
      c: COMPARTMENT_ID,
      r: 'doc://private',
      f: { version: 2, kinds: ['docs'] },
    });

    const restRes = await httpGetJson(app, `/api/knowledge-contents?handle=${encodeURIComponent(handle)}`);
    expect(restRes.status).toBe(403);
    expect(restRes.body.code).toBe('refused');
    expect(JSON.stringify(restRes.body)).not.toContain('SOURCE_CATEGORY_NOT_DECLARED');
    expect(mockRecordGet).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      outcome: 'not_authorized',
    }));
  });
});
