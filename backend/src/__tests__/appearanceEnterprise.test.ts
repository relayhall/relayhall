import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockRelease = jest.fn();
const mockConsumeStepUp = jest.fn();
const mockAuditRecord = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockQuery(...args),
    connect: async () => ({ query: (...args: any[]) => mockClientQuery(...args), release: mockRelease }),
  },
}));

jest.mock('../services/StepUpService', () => {
  const actual = jest.requireActual('../services/StepUpService');
  return {
    ...actual,
    stepUpService: {
      consume: (...args: any[]) => mockConsumeStepUp(...args),
    },
  };
});

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: any[]) => mockAuditRecord(...args),
  },
}));

import {
  AppearanceService,
  AppearanceValidationError,
  appearanceClearAuditAction,
  parseAppearanceOverrides,
} from '../services/AppearanceService';
import {
  DEFAULT_ORB_BRANDING,
  MAX_ORB_SVG_BYTES,
  inspectWoff2Font,
  parseOrbBranding,
  parsePerThemeTokens,
  sanitizeCustomCss,
  validateCustomJs,
  wcagContrast,
} from '../services/AppearanceEnterprise';
import { generateThemeCss } from '../services/pluginTheme';
import appearanceAdminRouter from '../routes/appearanceAdmin';
import { StepUpError } from '../services/StepUpService';
import * as pollCacheModule from '../middleware/pollCache';

const VALID_WOFF2 = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(60, 0)]);

describe('Enterprise Branding & Appearance v2 (E1534 / 56a1a803)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockClientQuery.mockReset();
    mockRelease.mockReset();
    mockConsumeStepUp.mockReset();
    mockAuditRecord.mockReset();
    delete process.env.RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED;
    delete process.env.RELAYHALL_APPEARANCE_SCRIPT_ORIGINS;
    delete process.env.RELAYHALL_BRAND_DIR;
  });

  it('validates per-theme token overrides with WCAG AA contrast and rejects poor contrast', () => {
    expect(wcagContrast('#ffffff', '#0a0d11')).toBeGreaterThan(15);
    expect(() =>
      parsePerThemeTokens(
        { 'relay-dark': { bgApp: '#111111', textPrimary: '#222222' } },
        AppearanceValidationError,
      ),
    ).toThrow(/4\.50:1 is required/);

    const valid = parseAppearanceOverrides({
      themeTokens: {
        'relay-dark': { bgApp: '#080b10', accentColor: '#2563eb' },
        'relay-light': { bgSurface: '#f8fafc', textPrimary: '#0f172a' },
      },
      radiusDensity: 'rounded',
      sidebarFooterText: 'Acme Corp Imprint',
      sidebarFooterUrl: 'https://acme.example.com/legal',
      sidebarFooterPosition: 'below',
    });
    expect(valid.themeTokens?.['relay-dark']?.accentColor).toBe('#2563eb');
    expect(valid.radiusDensity).toBe('rounded');
    expect(valid.sidebarFooterUrl).toBe('https://acme.example.com/legal');
  });

  it('rejects non-https sidebar footer links and unknown radius density', () => {
    expect(() =>
      parseAppearanceOverrides({ sidebarFooterUrl: 'http://insecure.example.com' }),
    ).toThrow(/https/);
    expect(() =>
      parseAppearanceOverrides({ radiusDensity: 'huge' }),
    ).toThrow(/radiusDensity/);
  });

  it('validates WOFF2 magic bytes cleanly and rejects fake uploads', () => {
    expect(inspectWoff2Font(VALID_WOFF2, AppearanceValidationError).mime).toBe('font/woff2');
    expect(() =>
      inspectWoff2Font(Buffer.from('not-a-font-file'), AppearanceValidationError),
    ).toThrow(/woff2/i);
  });

  it('enforces strict Custom CSS sanitizer fail-closed rules', () => {
    const clean = sanitizeCustomCss(
      ':root { --space-4: 1rem; }\n.banner { background-image: url("/api/appearance/assets/logo/' + 'a'.repeat(64) + '"); }',
      AppearanceValidationError,
    );
    expect(clean.mime).toBe('text/css');

    for (const hostile of [
      '@import url("https://evil.test/x.css");',
      'body { background: url(https://evil.test/bg.png); }',
      'div { width: expression(alert(1)); }',
      '</style><script>alert(1)</script>',
      '.a { -moz-binding: url("/x"); }',
      '.a { color: red',
    ]) {
      expect(() => sanitizeCustomCss(hostile, AppearanceValidationError)).toThrow(AppearanceValidationError);
    }
  });

  it('gates Custom JS strictly on RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED=true and saves with StepUpService', async () => {
    expect(() => validateCustomJs('console.log(1);', AppearanceValidationError)).toThrow(/RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED/);

    process.env.RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED = 'true';
    expect(validateCustomJs('console.log("ok");', AppearanceValidationError).mime).toBe('application/javascript');

    mockConsumeStepUp.mockResolvedValue({ tokenId: 'su-1', method: 'password' });
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (/INSERT INTO appearance_assets/i.test(sql)) {
        return {
          rows: [{
            id: 'css-1', kind: 'custom-css', bytes: Buffer.from('.a{color:inherit}'),
            mime: 'text/css', width: null, height: null, byte_size: 16,
            sha256: 'c'.repeat(64), active: true, uploaded_by: 'p-root', created_at: '2026-12-08T00:00:00.000Z',
          }],
        };
      }
      if (/INSERT INTO appearance_versions/i.test(sql)) {
        return {
          rows: [{
            id: 'v-2', version_no: 2, snapshot: {}, asset_refs: { 'custom-css': 'css-1' },
            reason: 'advanced-save', created_at: '2026-12-08T00:00:00.000Z', created_by: 'p-root',
          }],
        };
      }
      return { rows: [] };
    });

    const svc = new AppearanceService();
    const res = await svc.saveAdvancedCode({
      kind: 'custom-css',
      code: '.a { color: inherit; }',
      principalId: 'p-root',
      stepUpToken: 'tok-123',
      actor: { principalId: 'p-root', handle: 'root', authMethod: 'session' },
    });
    expect(res.version.reason).toBe('advanced-save');
    expect(mockConsumeStepUp).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'appearance.custom_css.save',
      targetId: 'singleton',
    }));
    expect(mockAuditRecord).toHaveBeenCalledWith(expect.objectContaining({ action: 'appearance.custom_css.save' }), expect.anything());
  });

  it('loads RELAYHALL_BRAND_DIR seed beneath DB overrides and propagates overrides into pluginTheme.ts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-brand-dir-'));
    try {
      fs.writeFileSync(path.join(tmp, 'brand.json'), JSON.stringify({
        displayName: 'Host Brand Org',
        sidebarFooterText: 'Host Legal Notice',
        radiusDensity: 'compact',
      }));
      fs.writeFileSync(path.join(tmp, 'font-body.woff2'), VALID_WOFF2);
      process.env.RELAYHALL_BRAND_DIR = tmp;

      mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
      const view = await new AppearanceService().get();
      expect(view.source).toBe('brand-dir');
      expect(view.effective.displayName).toBe('Host Brand Org');
      expect(view.effective.sidebarFooterText).toBe('Host Legal Notice');
      expect(view.assets['font-body']?.url).toContain('/api/appearance/assets/font-body/');

      const css = generateThemeCss({
        theme: 'relay-dark',
        themeTokens: { 'relay-dark': { bgApp: '#080b10', accentColor: '#2563eb' } },
        radiusDensity: 'compact',
        hasBodyFont: true,
      });
      expect(css).toContain('--rh-bg-app: #080b10;');
      expect(css).toContain('--rh-accent-color: #2563eb;');
      expect(css).toContain('--rh-radius-md: 0.25rem;');
      expect(css).toContain('RelayHallCustomSans');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns stepUp challenge metadata on PUT /custom-js when stepUpToken is omitted (parity with PUT /custom-css)', async () => {
    process.env.RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED = 'true';
    mockConsumeStepUp.mockRejectedValueOnce(
      new StepUpError(403, 'STEP_UP_REQUIRED', 'Step-up authentication required', {
        error: 'insufficient_user_authentication',
        action: 'appearance.custom_js.save',
        targetId: 'singleton',
        max_age: 0,
        methods: ['password'],
      }),
    );

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.scopes = ['root'];
      req.userId = 'root';
      req.principal = { id: 'p-root', handle: 'root', role: 'admin' };
      req.authMethod = 'session';
      next();
    });
    app.use('/api/admin/appearance', appearanceAdminRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as { port: number };
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-js`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsText: 'console.log(1);' }),
      });
      const json = (await resp.json()) as any;
      expect(resp.status).toBe(403);
      expect(json.code).toBe('STEP_UP_REQUIRED');
      expect(json.stepUp).toEqual({
        error: 'insufficient_user_authentication',
        action: 'appearance.custom_js.save',
        targetId: 'singleton',
        max_age: 0,
        methods: ['password'],
      });
      expect(mockConsumeStepUp).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          token: '',
          principalId: 'p-root',
          action: 'appearance.custom_js.save',
          targetId: 'singleton',
        }),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe('RELAYHAL-55: clearing an advanced asset writes an audit action the database accepts', () => {
    // The live CHECK on audit_events.action, read from the migration that
    // defines it so this test follows the constraint rather than a copy of it.
    const auditActionCheck = (() => {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '087_audit_events.sql'), 'utf8');
      const match = sql.match(/action TEXT NOT NULL CHECK \(action ~ '([^']+)'\)/);
      if (!match) throw new Error('audit_events.action CHECK not found in 087_audit_events.sql');
      return new RegExp(match[1]);
    })();

    const versionRows: Array<{ reason: string; asset_refs: Record<string, string> }> = [];

    function mountRouter() {
      const app = express();
      app.use(express.json());
      app.use((req: any, _res, next) => {
        req.scopes = ['root'];
        req.userId = 'root';
        req.principal = { id: 'p-root', handle: 'root', role: 'admin' };
        req.authMethod = 'session';
        next();
      });
      app.use('/api/admin/appearance', appearanceAdminRouter);
      return http.createServer(app);
    }

    beforeEach(() => {
      versionRows.length = 0;
      mockConsumeStepUp.mockResolvedValue({ tokenId: 'su-1', method: 'password' });
      // Behave like Postgres: an action outside the CHECK aborts the write.
      mockAuditRecord.mockImplementation(async (write: { action: string }) => {
        if (!auditActionCheck.test(write.action)) {
          throw Object.assign(new Error('new row for relation "audit_events" violates check constraint "audit_events_action_check"'), { code: '23514' });
        }
        return { id: 'audit-1' };
      });
      mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (/INSERT INTO appearance_versions/i.test(sql)) {
          const row = {
            id: `v-${versionRows.length + 2}`, version_no: versionRows.length + 2, snapshot: {},
            asset_refs: JSON.parse(String(params?.[1] ?? '{}')), reason: String(params?.[2]),
            created_at: '2026-12-13T00:00:00.000Z', created_by: 'p-root',
          };
          versionRows.push(row);
          return { rows: [row] };
        }
        return { rows: [] };
      });
    });

    it.each([
      ['custom-css', 'appearance.custom_css.clear'],
      ['custom-js', 'appearance.custom_js.clear'],
      ['font-body', 'appearance.font_body.clear'],
      ['font-mono', 'appearance.font_mono.clear'],
    ] as const)('clearAsset(%s) records %s and appends a version', async (kind, action) => {
      expect(appearanceClearAuditAction(kind)).toBe(action);
      expect(auditActionCheck.test(action)).toBe(true);
      const svc = new AppearanceService();
      await svc.clearAsset(
        kind,
        'p-root',
        { principalId: 'p-root', handle: 'root', authMethod: 'session' },
        kind === 'custom-css' ? { principalId: 'p-root', stepUpToken: 'tok-clear', authMethod: 'session' } : undefined,
      );
      if (kind === 'custom-css') {
        expect(mockConsumeStepUp).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: 'appearance.custom_css.clear', targetId: 'singleton', token: 'tok-clear' }),
        );
      }
      expect(mockAuditRecord).toHaveBeenCalledWith(expect.objectContaining({ action }), expect.anything());
      expect(versionRows).toHaveLength(1);
      expect(versionRows[0].reason).toBe(kind === 'custom-css' || kind === 'custom-js' ? 'safe-disable' : 'save');
      expect(mockClientQuery).toHaveBeenCalledWith('COMMIT');
      expect(mockClientQuery).not.toHaveBeenCalledWith('ROLLBACK');
    });

    it('DELETE /custom-css succeeds with valid step-up token (body or header) and appends safe-disable Version History', async () => {
      const server = mountRouter();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const addr = server.address() as { port: number };
        const resp = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-css`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stepUpToken: 'tok-clear-css' }),
        });
        const json = (await resp.json()) as any;
        expect(resp.status).toBe(200);
        expect(json.success).toBe(true);
        expect(json.data.appearance.assets['custom-css']).toBeUndefined();
        expect(mockConsumeStepUp).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: 'appearance.custom_css.clear', targetId: 'singleton', token: 'tok-clear-css' }),
        );
        expect(versionRows).toEqual([expect.objectContaining({ reason: 'safe-disable', asset_refs: {} })]);
        expect(mockAuditRecord).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'appearance.custom_css.clear',
            metadata: expect.objectContaining({ kind: 'custom-css', versionNo: 2, stepUpTokenId: 'su-1', stepUpMethod: 'password' }),
          }),
          expect.anything(),
        );

        // Also supports X-Step-Up-Token header for DELETE requests when proxy strips body.
        const respHdr = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-css`, {
          method: 'DELETE',
          headers: { 'X-Step-Up-Token': 'tok-clear-hdr' },
        });
        expect(respHdr.status).toBe(200);
        expect(mockConsumeStepUp).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: 'appearance.custom_css.clear', targetId: 'singleton', token: 'tok-clear-hdr' }),
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('DELETE /custom-css refuses without a valid step-up token and leaves active CSS and Version History unchanged', async () => {
      mockConsumeStepUp.mockRejectedValueOnce(
        new StepUpError(403, 'STEP_UP_REQUIRED', 'Step-up authentication required', {
          error: 'insufficient_user_authentication', action: 'appearance.custom_css.clear', targetId: 'singleton', max_age: 0, methods: ['password'],
        }),
      );
      const server = mountRouter();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const addr = server.address() as { port: number };
        const resp = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-css`, { method: 'DELETE' });
        const json = (await resp.json()) as any;
        expect(resp.status).toBe(403);
        expect(json.code).toBe('STEP_UP_REQUIRED');
        expect(json.stepUp).toEqual(expect.objectContaining({ action: 'appearance.custom_css.clear', targetId: 'singleton' }));
        expect(versionRows).toHaveLength(0);
        expect(mockAuditRecord).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('PUT /custom-css still refuses without a step-up token after the fix', async () => {
      mockConsumeStepUp.mockRejectedValueOnce(
        new StepUpError(403, 'STEP_UP_REQUIRED', 'Step-up authentication required', {
          error: 'insufficient_user_authentication', action: 'appearance.custom_css.save', targetId: 'singleton', max_age: 0, methods: ['password'],
        }),
      );
      const server = mountRouter();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const addr = server.address() as { port: number };
        const resp = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-css`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cssText: '.a { color: inherit; }' }),
        });
        const json = (await resp.json()) as any;
        expect(resp.status).toBe(403);
        expect(json.code).toBe('STEP_UP_REQUIRED');
        expect(versionRows).toHaveLength(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('rejects empty and null Custom CSS on sanitizeCustomCss and PUT /custom-css without mutating state', async () => {
      for (const emptyVal of ['', '   \n\t  ', null]) {
        expect(() => sanitizeCustomCss(emptyVal, AppearanceValidationError)).toThrow(AppearanceValidationError);
      }
      const server = mountRouter();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const addr = server.address() as { port: number };
        for (const cssText of ['', null]) {
          const resp = await fetch(`http://127.0.0.1:${addr.port}/api/admin/appearance/custom-css`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cssText, stepUpToken: 'tok-1' }),
          });
          const json = (await resp.json()) as any;
          expect(resp.status).toBe(400);
          expect(json.code).toBe('INVALID_CUSTOM_CSS');
        }
        expect(mockConsumeStepUp).not.toHaveBeenCalled();
        expect(versionRows).toHaveLength(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it('validates Orb branding modes, 1..12 text, 1..4 hex colors, and strict pure-geometry SVG allowlist', () => {
    expect(parseOrbBranding(undefined, AppearanceValidationError)).toEqual(DEFAULT_ORB_BRANDING);
    expect(parseOrbBranding({}, AppearanceValidationError)).toEqual(DEFAULT_ORB_BRANDING);
    expect(
      parseOrbBranding(
        { mode: 'default', text: 'ignored', svg: '<svg/>', colors: ['#36c', '#14B8A6'] },
        AppearanceValidationError,
      ),
    ).toEqual({ mode: 'default', text: null, svg: null, colors: ['#3366cc', '#14b8a6'] });

    expect(
      parseOrbBranding({ mode: 'text', text: '  ACME  ', svg: '<svg/>', colors: ['#0066ff'] }, AppearanceValidationError),
    ).toEqual({ mode: 'text', text: 'ACME', svg: null, colors: ['#0066ff'] });

    const goodSvg = '<svg viewBox="0 0 100 100"><g><path d="M10 10h80v80H10z"/><circle cx="50" cy="50" r="10"/></g></svg>';
    expect(
      parseOrbBranding({ mode: 'svg', text: 'ignored', svg: goodSvg, colors: null }, AppearanceValidationError),
    ).toEqual({ mode: 'svg', text: null, svg: goodSvg, colors: null });

    // Reject invalid modes, texts, colors, unknown fields
    expect(() => parseOrbBranding({ mode: 'preset' }, AppearanceValidationError)).toThrow(/mode/);
    expect(() => parseOrbBranding({ mode: 'text', text: '   ' }, AppearanceValidationError)).toThrow(/1-12/);
    expect(() => parseOrbBranding({ mode: 'text', text: 'A'.repeat(13) }, AppearanceValidationError)).toThrow(/1-12/);
    expect(() => parseOrbBranding({ mode: 'text', text: 'AC\nME' }, AppearanceValidationError)).toThrow(/non-control/);
    expect(() => parseOrbBranding({ mode: 'default', colors: [] }, AppearanceValidationError)).toThrow(/1-4/);
    expect(() => parseOrbBranding({ mode: 'default', colors: ['#111111', '#222222', '#333333', '#444444', '#555555'] }, AppearanceValidationError)).toThrow(/1-4/);
    expect(() => parseOrbBranding({ mode: 'default', colors: ['teal'] }, AppearanceValidationError)).toThrow(/hex/);
    expect(() => parseOrbBranding({ mode: 'default', extra: 1 }, AppearanceValidationError)).toThrow(/Unknown orbBranding/);

    // Reject oversized SVG and every forbidden construct
    const oversized = '<svg viewBox="0 0 10 10"><path d="M' + '0 '.repeat(17000) + '"/></svg>';
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(MAX_ORB_SVG_BYTES);
    expect(() => parseOrbBranding({ mode: 'svg', svg: oversized }, AppearanceValidationError)).toThrow(/32768/);

    for (const badSvg of [
      '<!DOCTYPE svg><svg viewBox="0 0 10 10"><path d="M0 0"/></svg>',
      '<!ENTITY x "y"><svg viewBox="0 0 10 10"><path d="M0 0"/></svg>',
      '<?xml version="1.0"?><svg viewBox="0 0 10 10"><path d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
      '<svg viewBox="0 0 10 10"><style>.a{fill:red}</style></svg>',
      '<svg viewBox="0 0 10 10"><foreignObject><div/></foreignObject></svg>',
      '<svg viewBox="0 0 10 10"><image href="x"/></svg>',
      '<svg viewBox="0 0 10 10"><use href="#x"/></svg>',
      '<svg viewBox="0 0 10 10"><text>hi</text></svg>',
      '<svg viewBox="0 0 10 10"><tspan>hi</tspan></svg>',
      '<svg viewBox="0 0 10 10"><a href="/x"><path d="M0 0"/></a></svg>',
      '<svg viewBox="0 0 10 10"><animate attributeName="x"/></svg>',
      '<svg viewBox="0 0 10 10"><set attributeName="x"/></svg>',
      '<svg viewBox="0 0 10 10"><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></svg>',
      '<svg viewBox="0 0 10 10"><iframe/></svg>',
      '<svg viewBox="0 0 10 10"><object/></svg>',
      '<svg viewBox="0 0 10 10"><embed/></svg>',
      '<svg viewBox="0 0 10 10" onload="alert(1)"><path d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10" xlink:href="x"><path d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10"><path fill="javascript:alert(1)" d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10"><path fill="data:text/html,1" d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10"><path fill="url(#g)" d="M0 0"/></svg>',
      '<svg><path d="M0 0"/></svg>',
      '<svg viewBox="0 0 0 10"><path d="M0 0"/></svg>',
      '<svg viewBox="0 0 10 10"><path d="M0 0"/></svg><svg viewBox="0 0 10 10"/>',
    ]) {
      expect(() => parseOrbBranding({ mode: 'svg', svg: badSvg }, AppearanceValidationError)).toThrow(AppearanceValidationError);
    }
  });

  it('persists orbBranding in AppearanceService and fails safe in getOrbBranding', async () => {
    const row = {
      display_name: 'Orb Hall',
      login_title: null,
      login_subtitle: null,
      default_theme: 'relay-dark',
      accent_color: null,
      description: null,
      links: [],
      team_markdown: null,
      theme_tokens: {},
      radius_density: null,
      sidebar_footer_text: null,
      sidebar_footer_url: null,
      sidebar_footer_position: 'beside',
      custom_js_on_login: false,
      orb_branding: { mode: 'text', text: 'ACME', svg: null, colors: ['#14b8a6', '#22d3ee'] },
    };
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (/SELECT \* FROM appearances/i.test(sql)) return { rows: [row] };
      if (/INSERT INTO appearance_versions/i.test(sql)) {
        return { rows: [{ id: 'v1', version_no: 1, snapshot: {}, asset_refs: {}, reason: 'save', created_at: '', created_by: null }] };
      }
      return { rows: [] };
    });
    const svc = new AppearanceService();
    const saved = await svc.save({ orbBranding: row.orb_branding }, 'p-root');
    expect(saved.appearance.effective.orbBranding).toEqual(row.orb_branding);
    expect(mockClientQuery.mock.calls.some(([sql]) => /orb_branding\s*=\s*EXCLUDED\.orb_branding/i.test(String(sql)))).toBe(true);

    mockQuery.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [] });
    expect((await svc.getRuntimeView()).orbBranding).toEqual(row.orb_branding);

    mockQuery.mockRejectedValueOnce(new Error('db down'));
    expect(await svc.getOrbBranding()).toEqual(DEFAULT_ORB_BRANDING);
  });

  it('appearanceAdmin bumps board and telemetry poll cache generations on PUT /, POST /reset, and POST /versions/:versionNo/revert', async () => {
    const bumpSpy = jest.spyOn(pollCacheModule, 'bumpPollCacheGenerations');
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (/SELECT \* FROM appearance_versions WHERE version_no/i.test(sql)) {
        return { rows: [{ id: 'v1', version_no: 1, snapshot: { displayName: 'Restored' }, asset_refs: {}, reason: 'save', created_at: '', created_by: null }] };
      }
      if (/INSERT INTO appearance_versions/i.test(sql)) {
        return { rows: [{ id: 'v2', version_no: 2, snapshot: {}, asset_refs: {}, reason: 'save', created_at: '', created_by: null }] };
      }
      return { rows: [] };
    });

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.scopes = ['root'];
      req.principal = { id: 'p-root', role: 'admin', handle: 'root' };
      next();
    });
    app.use('/api/appearance', appearanceAdminRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const r1 = await fetch(`http://127.0.0.1:${port}/api/appearance`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orbBranding: { mode: 'text', text: 'ACME', colors: ['#14b8a6'] } }),
      });
      expect(r1.status).toBe(200);
      const r2 = await fetch(`http://127.0.0.1:${port}/api/appearance/reset`, { method: 'POST' });
      expect(r2.status).toBe(200);
      const r3 = await fetch(`http://127.0.0.1:${port}/api/appearance/versions/1/revert`, { method: 'POST' });
      expect(r3.status).toBe(200);
      expect(bumpSpy).toHaveBeenCalledTimes(3);
      for (const callArgs of bumpSpy.mock.calls) {
        expect(callArgs[0]).toEqual(['board', 'telemetry']);
      }
    } finally {
      bumpSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('AppearanceEnterprise orbBranding multi-char comment sanitization', () => {
  it('rejects nested and unclosed multi-char XML comment smuggling in orbBranding.svg', async () => {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.scopes = ['root'];
      req.principal = { id: 'p-root', role: 'admin', handle: 'root' };
      next();
    });
    app.use('/api/appearance', appearanceAdminRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (server.address() as { port: number }).port;
      for (const payload of [
        '<svg viewBox="0 0 24 24"><!--<!---->--><script>alert(1)</script><circle cx="12" cy="12" r="8"/></svg>',
        '<svg viewBox="0 0 24 24"><!-- unclosed comment<circle cx="12" cy="12" r="8"/></svg>',
        '<svg viewBox="0 0 24 24">trailing --><circle cx="12" cy="12" r="8"/></svg>',
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/appearance`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orbBranding: { mode: 'svg', svg: payload } }),
        });
        expect(res.status).toBe(400);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects adversarial ReDoS url() CSS and repeated SVG comment opens in bounded linear time', () => {
    const startCss = Date.now();
    const evilCss = `.a { background: ${'url('.repeat(8000)}none; }`;
    expect(() => sanitizeCustomCss(evilCss, AppearanceValidationError)).not.toThrow();
    expect(Date.now() - startCss).toBeLessThan(200);

    expect(() =>
      sanitizeCustomCss('.a { background: url("https://evil.test/x.png"); }', AppearanceValidationError),
    ).toThrow(AppearanceValidationError);

    const startSvg = Date.now();
    const evilSvg = `<svg viewBox="0 0 10 10">${'<!--'.repeat(4000)}<circle cx="5" cy="5" r="2"/></svg>`;
    expect(() => parseOrbBranding({ mode: 'svg', svg: evilSvg }, AppearanceValidationError)).toThrow(/malformed XML comments/);
    expect(Date.now() - startSvg).toBeLessThan(200);
  });
});
