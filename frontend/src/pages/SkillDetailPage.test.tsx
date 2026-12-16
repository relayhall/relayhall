// @vitest-environment jsdom
/**
 * THE SKILL AS A FULL PAGE (design SK-S2, ratified E988 "all as recommended").
 *
 * Every Skill, section and Version has its own address; a malformed address
 * makes no request and shows "Skill not found" without leaving /skills; a
 * concealed answer shows the same page; each panel narrower than the page
 * mounts behind its own named guard (components/skills/skillPermissions.ts),
 * and the page reads the principal directory only from the Owner panel.
 *
 * The fetch mock answers like the server for one session at a time and
 * records every request, so "no request" and "no GET /principals" are exact.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Whole-page renders with axe walks; bounded per file (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));

import { authenticatedFetch } from '../utils/auth';
import type { Skill, SkillVersion } from '../types/skill';
import { SkillsPage } from './SkillsPage';
import { SkillCreatePage } from './SkillCreatePage';
import { skillDetailRoute } from './SkillDetailPage';
import { isSkillId, parseVersionNumber, skillDraftPath, skillPath, skillRouteFromPath, skillVersionPath } from '../utils/skillRoutes';
import { administersSkills, mayPublishVersion, mayWriteSkills } from '../components/skills/skillPermissions';

// ---------------------------------------------------------------------------
// Fixtures: one Skill with a published v1, two Versions in review (one by
// someone else, one by this session) and a draft v4 by this session.
// ---------------------------------------------------------------------------

const SKILL_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ME_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const REVISION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const version = (n: number, status: SkillVersion['status'], author: string): SkillVersion => ({
  id: `0000000${n}-0000-4000-8000-00000000000${n}`, skill_id: SKILL_ID, version: n, content_sha256: String(n).repeat(64),
  description: `Description of v${n}`, category: 'workflow', tags: ['review'], config: {}, provenance: 'human-authored',
  source_uri: null, created_by_principal_id: author, created_at: '2026-11-01T10:00:00.000Z', status,
  status_note: null, status_changed_at: '2026-11-01T10:00:00.000Z',
});
const V1 = version(1, 'published', OTHER_ID);
const V2 = version(2, 'review', OTHER_ID);
const V3 = version(3, 'review', ME_ID);
const V4 = version(4, 'draft', ME_ID);
const V5 = version(5, 'draft', ME_ID);

const baseSkill = (overrides: Partial<Skill> = {}): Skill => ({
  id: SKILL_ID, name: 'terraform-review', is_global: false, current_published_version_id: V1.id, revision: REVISION,
  created_at: V1.created_at, updated_at: V1.created_at, current_version: V4, published_version: V1, version: 1,
  status: 'published', category: 'workflow', description: 'Reviews Terraform plans', tags: ['review'], config: {},
  provenance: 'human-authored', content_sha256: V1.content_sha256, owner_principal_id: null, owner_kind: null,
  owner_display_name: null, ...overrides,
});

type Session = 'reader' | 'editor' | 'adminOnly' | 'admin';
const SCOPES: Record<Session, string[]> = {
  reader: ['skills:read', 'principals:read'],
  editor: ['skills:read', 'skills:write', 'skills:use', 'principals:read'],
  adminOnly: ['skills:read', 'skills:admin', 'skills:use'],
  admin: ['skills:read', 'skills:write', 'skills:admin', 'skills:use', 'principals:read'],
};

const snapshot = {
  success: true,
  object: { type: 'skill', id: SKILL_ID, title: 'terraform-review', status: 'active', restrictedAccess: false, phaseRestrictedAccess: false, projectId: null, projectName: null, phaseId: null },
  owner: null,
  viewer: { effectiveTier: 'reader', delegableRoles: [], maxExpiryAt: null, maxExpiryByRole: {}, accountRoleCeiling: 'standard', canManage: false, canTransferOwner: false, mySources: [] },
  roleGrants: [], legacyVerbGrants: [], inheritedSummary: null, effectivePeople: [], truncatedMemberCount: 0,
};

interface Call { method: string; url: string }
const calls: Call[] = [];
let session: Session = 'editor';
let skillAnswer: { status: number; body: unknown } | null = null;
let skillFixture: Skill = baseSkill();
/** The id the server writes into its answers (an answer may differ in case from the address). */
let answerId = SKILL_ID;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const versionsFor = (who: Session) => (who === 'reader' ? [V1] : [V5, V4, V3, V2, V1].filter(v => v !== V5 || skillFixture.current_version === V5));

beforeEach(() => {
  calls.length = 0;
  session = 'editor';
  skillAnswer = null;
  skillFixture = baseSkill();
  answerId = SKILL_ID;
  document.title = '';
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    const skillBase = `/skills/${answerId}`;
    if (url === '/principals/me') {
      return reply({ success: true, principal: { id: ME_ID, handle: 'me', kind: 'human', status: 'active' }, scopes: SCOPES[session] });
    }
    if (DIRECTORY_PATH.test(url)) return reply({ success: true, principals: [{ id: ME_ID, kind: 'human', handle: 'me', status: 'active' }] });
    if (method === 'GET' && (url === '/skills' || url.startsWith('/skills?'))) {
      return reply({ success: true, skills: [skillFixture], viewer: { administrator: administersSkills(SCOPES[session]) } });
    }
    if (method === 'GET' && url.toLowerCase() === `/skills/${SKILL_ID}`.toLowerCase()) {
      if (skillAnswer) return reply(skillAnswer.body, skillAnswer.status);
      return reply({ success: true, skill: { ...skillFixture, id: answerId } });
    }
    if (method === 'GET' && url === `${skillBase}/versions`) return reply({ success: true, versions: versionsFor(session) });
    const content = new RegExp(`^${skillBase}/versions/(\\d+)/content$`).exec(url);
    if (method === 'GET' && content) {
      if (session === 'reader') return reply({ success: false, error: 'Missing scope skills:use' }, 403);
      const found = versionsFor(session).find(v => v.version === Number(content[1]));
      return found ? reply({ success: true, version: { ...found, skill_md: `SKILL.md of v${found.version}` } }) : reply({ success: false, error: 'Skill version not found' }, 404);
    }
    const one = new RegExp(`^${skillBase}/versions/(\\d+)$`).exec(url);
    if (method === 'GET' && one) {
      const found = versionsFor(session).find(v => v.version === Number(one[1]));
      return found ? reply({ success: true, version: found }) : reply({ success: false, error: 'Skill version not found' }, 404);
    }
    if (method === 'POST' && new RegExp(`^${skillBase}/versions/\\d+/(submit-review|reject|publish|retire)$`).test(url)) {
      return reply({ success: true, version: V4 });
    }
    if (method === 'PUT' && url === skillBase) {
      skillFixture = baseSkill({ current_version: V5 });
      return reply({ success: true, skill: { ...skillFixture, id: answerId } }, 201);
    }
    if (method === 'POST' && url === '/skills') return reply({ success: true, skill: { ...baseSkill({ current_version: V4, published_version: null }), id: answerId } }, 201);
    if (method === 'PATCH' && url === `${skillBase}/audience`) return reply({ success: true, skill: skillFixture });
    if (method === 'GET' && url === `/object-access/skill/${answerId}`) return reply(snapshot);
    return reply({ success: false, error: `unserved ${method} ${url}` }, 418);
  });
});
afterEach(() => { cleanup(); });

let location = '';
function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}
function BackButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Go back</button>;
}

/** The app's Skill routes as App.tsx registers them, plus a catch-all that names itself. */
function renderAt(entries: string | string[], options: { features?: boolean } = {}) {
  const features = options.features ?? true;
  const list = Array.isArray(entries) ? entries : [entries];
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={list} initialIndex={list.length - 1}>
        <main>
          <Routes>
            {features && <Route path="/skills" element={<SkillsPage />} />}
            {features && <Route path="/skills/new" element={<SkillCreatePage />} />}
            {features && skillDetailRoute()}
            <Route path="/elsewhere" element={<p>Elsewhere</p>} />
            <Route path="*" element={<p>Route unavailable</p>} />
          </Routes>
        </main>
        <LocationProbe />
        <BackButton />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// The directory read in both its forms: `/principals` and the paged
// `/principals?…` (usePrincipals.ts). `/principals/me` is not the directory.
const DIRECTORY_PATH = /^\/principals(\?|$)/;
const apiCalls = () => calls.filter(call => call.url !== '/principals/me');
const notFoundShown = () => screen.findByRole('heading', { level: 1, name: 'Skill not found' });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

// ---------------------------------------------------------------------------
// The address helpers.
// ---------------------------------------------------------------------------

describe('the Skill address table', () => {
  test('builders encode the id and spell every address in one place', () => {
    expect(skillPath(SKILL_ID)).toBe(`/skills/${SKILL_ID}`);
    expect(skillPath('a/b', 'access')).toBe('/skills/a%2Fb/access');
    expect(skillVersionPath(SKILL_ID, 3)).toBe(`/skills/${SKILL_ID}/versions/3`);
    expect(skillDraftPath('x y')).toBe('/skills/x%20y/draft');
  });

  test('only a full UUID is a Skill id, and only a positive integer is a Version number', () => {
    expect(isSkillId(SKILL_ID)).toBe(true);
    for (const bad of ['../x', '../tasks', 'a/b', '', 'not-a-uuid', `${SKILL_ID}/access`, SKILL_ID.slice(1)]) expect(isSkillId(bad)).toBe(false);
    expect(parseVersionNumber('1')).toBe(1);
    expect(parseVersionNumber('2147483647')).toBe(2147483647);
    for (const bad of ['0', '-1', '1.5', '01', 'abc', '', '2147483648', ' 1']) expect(parseVersionNumber(bad)).toBeNull();
  });

  test('a pathname names its section, Version page or draft page', () => {
    expect(skillRouteFromPath(`/skills/${SKILL_ID}`)).toEqual({ page: 'section', section: 'overview' });
    expect(skillRouteFromPath(`/skills/${SKILL_ID}/versions`)).toEqual({ page: 'section', section: 'versions' });
    expect(skillRouteFromPath(`/skills/${SKILL_ID}/versions/7`)).toEqual({ page: 'version', section: 'versions', versionText: '7' });
    expect(skillRouteFromPath(`/skills/${SKILL_ID}/draft`)).toEqual({ page: 'draft', section: 'versions' });
    expect(skillRouteFromPath(`/skills/${SKILL_ID}/access/`)).toEqual({ page: 'section', section: 'access' });
    expect(skillRouteFromPath(`/skills/${SKILL_ID}/nope`)).toBeNull();
    expect(skillRouteFromPath('/skills')).toBeNull();
  });

  test('the guards mirror the server ceilings exactly', () => {
    expect(mayWriteSkills(['skills:write'])).toBe(true);
    expect(mayWriteSkills(['root'])).toBe(true);
    expect(mayWriteSkills(['skills:admin'])).toBe(false);
    expect(mayWriteSkills(undefined)).toBe(false);
    expect(administersSkills(['skills:admin'])).toBe(true);
    expect(administersSkills(['skills:write'])).toBe(false);
    expect(mayPublishVersion(['skills:admin'], { id: ME_ID }, V2)).toBe(true);
    expect(mayPublishVersion(['skills:admin'], { id: ME_ID }, V3)).toBe(false);
    expect(mayPublishVersion(['skills:admin'], null, V2)).toBe(false);
    expect(mayPublishVersion(['skills:write'], { id: ME_ID }, V2)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Routes.
// ---------------------------------------------------------------------------

describe('every Skill address', () => {
  test('every Skill address renders its section, with its title', async () => {
    renderAt(`/skills/${SKILL_ID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(await screen.findByText('SKILL.md of v1')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Overview' })).toBeInTheDocument();
    expect(document.title).toBe('terraform-review · Overview · Skill');
    cleanup();

    renderAt(`/skills/${SKILL_ID}/versions`);
    expect(await screen.findByRole('link', { name: 'v4' })).toHaveAttribute('href', skillVersionPath(SKILL_ID, 4));
    expect(screen.getByRole('region', { name: 'Versions' })).toBeInTheDocument();
    expect(document.title).toBe('terraform-review · Versions · Skill');
    cleanup();

    renderAt(`/skills/${SKILL_ID}/versions/2`);
    expect(await screen.findByRole('heading', { level: 2, name: 'Version 2' })).toBeInTheDocument();
    expect(await screen.findByText('SKILL.md of v2')).toBeInTheDocument();
    expect(document.title).toBe('terraform-review · v2 · Skill');
    // The Versions entry stays current on a Version's page.
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveClass('object-page-nav-link--active');
    cleanup();

    renderAt(`/skills/${SKILL_ID}/draft`);
    expect(await screen.findByRole('heading', { level: 2, name: 'New draft' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Complete SKILL.md *')).toHaveValue('SKILL.md of v4');
    expect(document.title).toBe('terraform-review · New draft · Skill');
    cleanup();

    renderAt(`/skills/${SKILL_ID}/access`);
    expect(await screen.findByRole('heading', { level: 2, name: 'Access & sharing' })).toBeInTheDocument();
    await waitFor(() => expect(calls).toContainEqual({ method: 'GET', url: `/object-access/skill/${SKILL_ID}` }));
    expect(document.title).toBe('terraform-review · Access & sharing · Skill');
  });

  test('/skills/new wins over the id matcher and reads nothing before Save', async () => {
    renderAt('/skills/new');
    expect(await screen.findByRole('heading', { level: 1, name: 'New Skill' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Agent Skills name *')).toBeInTheDocument();
    expect(apiCalls()).toEqual([]);
    expect(document.title).toBe('New Skill');
    // No View context on the create page: nothing exists to preview yet.
    expect(screen.queryByRole('button', { name: 'View context' })).toBeNull();
  });

  test('an unknown child of a valid id falls to the catch-all', async () => {
    renderAt(`/skills/${SKILL_ID}/settings`);
    expect(await screen.findByText('Route unavailable')).toBeInTheDocument();
    renderAt(`/skills/${SKILL_ID}/versions/2/content`);
    expect(await screen.findAllByText('Route unavailable')).toHaveLength(2);
    expect(apiCalls()).toEqual([]);
  });

  test('with the Skills feature off every /skills address falls to the catch-all', async () => {
    for (const entry of ['/skills', '/skills/new', `/skills/${SKILL_ID}`, `/skills/${SKILL_ID}/versions/1`]) {
      renderAt(entry, { features: false });
      expect(await screen.findByText('Route unavailable')).toBeInTheDocument();
      cleanup();
    }
    // App.tsx registers both routes under the same flag, create before the id matcher.
    const app = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
    const create = app.indexOf("{config.features.skills && <Route path=\"/skills/new\" element={<SkillCreatePage />} />}");
    const detail = app.indexOf('{config.features.skills && skillDetailRoute()}');
    expect(create).toBeGreaterThan(0);
    expect(detail).toBeGreaterThan(create);
  });
});

// ---------------------------------------------------------------------------
// Bad addresses: no request, "Skill not found", and the location stays under /skills.
// ---------------------------------------------------------------------------

describe('a malformed address makes no request', () => {
  for (const value of ['../x', '..%2Ftasks', 'a/b', '']) {
    test(`?skill=${value} shows Skill not found without navigating or reading`, async () => {
      const entry = `/skills?skill=${value === 'a/b' ? 'a/b' : value}`;
      renderAt(entry);
      expect(await notFoundShown()).toBeInTheDocument();
      await settle();
      expect(calls).toEqual([]);
      expect(location).toBe(entry);
      expect(screen.getByRole('link', { name: 'Back to Skills' })).toHaveAttribute('href', '/skills');
    });
  }

  for (const entry of ['/skills/a%2Fb', '/skills/..%2Ftasks/access', '/skills/not-a-uuid/access', `/skills/${SKILL_ID.toUpperCase()}x`]) {
    test(`${entry} shows Skill not found and reads nothing`, async () => {
      renderAt(entry);
      expect(await notFoundShown()).toBeInTheDocument();
      await settle();
      expect(calls).toEqual([]);
      expect(location.startsWith('/skills/')).toBe(true);
      expect(document.title).toBe('Skill not found');
    });
  }

  for (const text of ['1.5', '0', '-1', '01', 'abc']) {
    test(`Version ${text} reads the Skill and no Version`, async () => {
      renderAt(`/skills/${SKILL_ID}/versions/${text}`);
      expect(await screen.findByRole('heading', { level: 2, name: 'Version not found' })).toBeInTheDocument();
      await settle();
      expect(calls).toContainEqual({ method: 'GET', url: `/skills/${SKILL_ID}` });
      expect(calls.filter(call => call.url.includes('/versions'))).toEqual([]);
    });
  }

  test('every request URL is the encoded builder output, and writes use the id the server answered', async () => {
    // The address spells the id in capitals; the server answers it in lower case.
    session = 'admin';
    const upper = SKILL_ID.toUpperCase();
    renderAt(`/skills/${upper}/versions/2`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Publish' }));
    await waitFor(() => expect(calls).toContainEqual({ method: 'POST', url: `/skills/${SKILL_ID}/versions/2/publish` }));
    const skillCalls = calls.filter(call => call.url.startsWith('/skills/'));
    // Only the page's own point read spells the address; everything after it uses the answer.
    expect(skillCalls[0]).toEqual({ method: 'GET', url: `/skills/${encodeURIComponent(upper)}` });
    for (const call of skillCalls.slice(1)) expect(call.url.startsWith(`/skills/${SKILL_ID}`), call.url).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The old pop-up link and the list.
// ---------------------------------------------------------------------------

describe('the ?skill= alias and the list', () => {
  test('?skill=<full UUID> replaces itself with the Skill page before reading the list; Back returns to the entry before it', async () => {
    renderAt(['/elsewhere', `/skills?skill=${SKILL_ID}&tag=x#frag`]);
    expect(await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(location).toBe(`/skills/${SKILL_ID}`);
    expect(calls.filter(call => call.url === '/skills' || call.url.startsWith('/skills?'))).toEqual([]);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Go back' }));
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
  });

  test('a card click and Enter or Space open the Skill page; Back returns to the list', async () => {
    const user = userEvent.setup();
    renderAt('/skills');
    await user.click(await screen.findByRole('button', { name: /terraform-review/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(location).toBe(`/skills/${SKILL_ID}`);
    await user.click(screen.getByRole('button', { name: 'Go back' }));
    const card = await screen.findByRole('button', { name: /terraform-review/ });
    card.focus();
    await user.keyboard(' ');
    expect(await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(location).toBe(`/skills/${SKILL_ID}`);
    // No pop-up is left on /skills.
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Concealment.
// ---------------------------------------------------------------------------

describe('concealment', () => {
  test('a concealed answer (400, 403, 404) is the same Skill not found on the Overview, a Version address, the alias and a reload', async () => {
    const outputs: string[] = [];
    const capture = async (entry: string) => {
      const view = renderAt(entry);
      await notFoundShown();
      outputs.push(view.container.querySelector('main')!.innerHTML);
      expect(document.title).toBe('Skill not found');
      cleanup();
    };
    for (const status of [400, 403, 404]) {
      skillAnswer = { status, body: { success: false, error: 'Skill not found' } };
      await capture(`/skills/${SKILL_ID}`);
      await capture(`/skills/${SKILL_ID}/versions/1`);
      await capture(`/skills/${SKILL_ID}/access`);
      await capture(`/skills?skill=${SKILL_ID}`);
    }
    // A reload of the concealed deep link stays not found; a malformed alias draws the same page.
    await capture(`/skills/${SKILL_ID}/versions/1`);
    skillAnswer = null;
    await capture('/skills?skill=../x');
    expect(new Set(outputs).size).toBe(1);
    // The Version page is never reached for a concealed Skill.
    expect(calls.filter(call => call.url.includes('/versions'))).toEqual([]);
  });

  test('a server failure is not concealed: it says the Skill could not be loaded and offers Retry', async () => {
    skillAnswer = { status: 500, body: { success: false, error: 'Database unavailable' } };
    renderAt(`/skills/${SKILL_ID}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Skill could not be loaded' })).toBeInTheDocument();
    skillAnswer = null;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
  });

  test('an absent Version and a hidden draft Version render the same page', async () => {
    session = 'reader';
    const absent = renderAt(`/skills/${SKILL_ID}/versions/9`);
    await screen.findByRole('heading', { level: 2, name: 'Version not found' });
    const absentHtml = absent.container.querySelector('[role=region]')!.innerHTML;
    cleanup();
    // v4 is a draft the reader's server answer does not include: 404 like an absent one.
    const hidden = renderAt(`/skills/${SKILL_ID}/versions/4`);
    await screen.findByRole('heading', { level: 2, name: 'Version not found' });
    expect(hidden.container.querySelector('[role=region]')!.innerHTML).toBe(absentHtml);
  });
});

// ---------------------------------------------------------------------------
// The named panel guards (section 6.2). Each has a mutation case in
// scripts/authority-edit-frontend-mutations.py.
// ---------------------------------------------------------------------------

describe('the panel guards', () => {
  test('content guard: a session with skills:read only sees the metadata and the sentence, never a SKILL.md', async () => {
    session = 'reader';
    const view = renderAt(`/skills/${SKILL_ID}`);
    expect(await screen.findByText('You can see this Skill but not its content.')).toBeInTheDocument();
    expect(screen.getByText('Description of v1')).toBeInTheDocument();
    expect(view.container.querySelector('pre')).toBeNull();
    cleanup();
    session = 'editor';
    const editor = renderAt(`/skills/${SKILL_ID}`);
    expect(await screen.findByText('SKILL.md of v1')).toBeInTheDocument();
    expect(editor.container.querySelector('pre')).not.toBeNull();
  });

  test('New draft is offered only with Skill write access', async () => {
    for (const who of ['reader', 'adminOnly'] as const) {
      session = who;
      renderAt(`/skills/${SKILL_ID}`);
      await screen.findByRole('heading', { level: 1, name: 'terraform-review' });
      await settle();
      expect(screen.queryByRole('link', { name: 'New draft' }), who).toBeNull();
      cleanup();
    }
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}`);
    expect(await screen.findByRole('link', { name: 'New draft' })).toHaveAttribute('href', skillDraftPath(SKILL_ID));
  });

  test('the draft page says why without Skill write access and reads nothing more', async () => {
    for (const who of ['reader', 'adminOnly'] as const) {
      session = who;
      renderAt(`/skills/${SKILL_ID}/draft`);
      expect(await screen.findByText('Drafting a Skill needs Skill write access.')).toBeInTheDocument();
      expect(screen.queryByLabelText('Complete SKILL.md *')).toBeNull();
      expect(calls.filter(call => call.url.includes('/versions'))).toEqual([]);
      cleanup();
    }
  });

  test('the create page says why without Skill write access', async () => {
    session = 'adminOnly';
    renderAt('/skills/new');
    expect(await screen.findByText('Drafting a Skill needs Skill write access.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Agent Skills name *')).toBeNull();
    cleanup();
    session = 'editor';
    renderAt('/skills/new');
    expect(await screen.findByLabelText('Agent Skills name *')).toBeInTheDocument();
  });

  test('New Skill is offered only with Skill write access', async () => {
    session = 'adminOnly';
    renderAt('/skills');
    await screen.findByRole('button', { name: /terraform-review/ });
    await settle();
    expect(screen.queryByRole('link', { name: 'New Skill' })).toBeNull();
    cleanup();
    session = 'editor';
    renderAt('/skills');
    expect(await screen.findByRole('link', { name: 'New Skill' })).toHaveAttribute('href', '/skills/new');
  });

  test('Submit for review and Return to draft are offered only with Skill write access', async () => {
    session = 'adminOnly';
    renderAt(`/skills/${SKILL_ID}/versions`);
    await screen.findByRole('link', { name: 'v4' });
    await settle();
    expect(screen.queryByRole('button', { name: 'Submit for review v4' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Return to draft v2' })).toBeNull();
    cleanup();
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}/versions`);
    expect(await screen.findByRole('button', { name: 'Submit for review v4' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to draft v2' })).toBeInTheDocument();
  });

  test('Publish is offered to an administrator only on a Version someone else created', async () => {
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}/versions`);
    await screen.findByRole('button', { name: 'Return to draft v2' });
    expect(screen.queryByRole('button', { name: /^Publish/ })).toBeNull();
    cleanup();
    session = 'admin';
    renderAt(`/skills/${SKILL_ID}/versions`);
    expect(await screen.findByRole('button', { name: 'Publish v2' })).toBeInTheDocument();
    // v3 is in review too, but this session created it: the server would refuse.
    expect(screen.queryByRole('button', { name: 'Publish v3' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Return to draft v3' })).toBeInTheDocument();
  });

  test('Retire is offered only to an administrator', async () => {
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}/versions`);
    await screen.findByRole('button', { name: 'Submit for review v4' });
    expect(screen.queryByRole('button', { name: /^Retire/ })).toBeNull();
    cleanup();
    session = 'admin';
    renderAt(`/skills/${SKILL_ID}/versions`);
    expect(await screen.findByRole('button', { name: 'Retire v1' })).toBeInTheDocument();
  });

  test('Make global is offered only to an administrator', async () => {
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}/access`);
    await screen.findByRole('heading', { level: 2, name: 'Access & sharing' });
    await settle();
    expect(screen.queryByRole('button', { name: 'Make global' })).toBeNull();
    cleanup();
    session = 'admin';
    renderAt(`/skills/${SKILL_ID}/access`);
    expect(await screen.findByRole('button', { name: 'Make global' })).toBeInTheDocument();
  });

  test('the Owner panel is mounted only for an administrator', async () => {
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}/access`);
    await screen.findByRole('heading', { level: 2, name: 'Access & sharing' });
    await settle();
    expect(screen.queryByRole('heading', { name: 'Owner' })).toBeNull();
    cleanup();
    session = 'admin';
    renderAt(`/skills/${SKILL_ID}/access`);
    expect(await screen.findByRole('heading', { name: 'Owner' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change owner' })).toBeInTheDocument();
  });

  test('there is no Delete button on any Skill address (owner ruling E988, Q-C C)', async () => {
    session = 'admin';
    for (const entry of [`/skills/${SKILL_ID}`, `/skills/${SKILL_ID}/versions`, `/skills/${SKILL_ID}/versions/1`, `/skills/${SKILL_ID}/access`]) {
      renderAt(entry);
      await screen.findByRole('heading', { level: 1, name: 'terraform-review' });
      await settle();
      expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
      cleanup();
    }
    expect(calls.filter(call => call.method === 'DELETE')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The directory test (B3): GET /principals, matched on the path, so the
// paged `/principals?…` counts and `/principals/me` does not.
// ---------------------------------------------------------------------------

describe('the principal directory', () => {
  const directoryReads = () => calls.filter(call => call.method === 'GET' && DIRECTORY_PATH.test(call.url));
  const SECTIONS = ['', '/versions', '/versions/2', '/draft'];

  test('an editor session visits every Skill section and never reads GET /principals', async () => {
    session = 'editor';
    for (const child of [...SECTIONS, '/access']) {
      renderAt(`/skills/${SKILL_ID}${child}`);
      await screen.findByRole('heading', { level: 1, name: 'terraform-review' });
      if (child === '/versions') {
        // The author column shows the short id, the full id as its description, and reads nothing.
        const author = (await screen.findAllByText(OTHER_ID.slice(0, 8)))[0];
        expect(author).toHaveAccessibleDescription(OTHER_ID);
      }
      if (child === '/access') await waitFor(() => expect(calls).toContainEqual({ method: 'GET', url: `/object-access/skill/${SKILL_ID}` }));
      await settle();
      cleanup();
    }
    // The control: /principals/me was read (the path match is not a prefix match).
    expect(calls).toContainEqual({ method: 'GET', url: '/principals/me' });
    expect(directoryReads()).toEqual([]);
  });

  test('an administrator reads GET /principals only on Access & sharing, from the Owner panel', async () => {
    session = 'admin';
    for (const child of SECTIONS) {
      renderAt(`/skills/${SKILL_ID}${child}`);
      await screen.findByRole('heading', { level: 1, name: 'terraform-review' });
      await settle();
      cleanup();
    }
    expect(directoryReads()).toEqual([]);
    renderAt(`/skills/${SKILL_ID}/access`);
    await screen.findByRole('heading', { name: 'Owner' });
    await waitFor(() => expect(directoryReads()).toHaveLength(1));
  });

  test('opening Request a change makes the drawer read the directory, as it does today', async () => {
    session = 'editor';
    renderAt(`/skills/${SKILL_ID}`);
    await screen.findByRole('heading', { level: 1, name: 'terraform-review' });
    await settle();
    expect(directoryReads()).toEqual([]);
    await userEvent.setup().click(screen.getByRole('button', { name: /Request a change/ }));
    await waitFor(() => expect(directoryReads().length).toBeGreaterThan(0));
  });
});

// ---------------------------------------------------------------------------
// After a write the page stays and re-reads.
// ---------------------------------------------------------------------------

describe('writes keep the page', () => {
  test('after Save draft the new Version page shows', async () => {
    session = 'editor';
    const user = userEvent.setup();
    renderAt(`/skills/${SKILL_ID}/draft`);
    await screen.findByLabelText('Complete SKILL.md *');
    await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Version 5' })).toBeInTheDocument();
    expect(location).toBe(skillVersionPath(SKILL_ID, 5));
    const put = calls.find(call => call.method === 'PUT');
    expect(put).toEqual({ method: 'PUT', url: `/skills/${SKILL_ID}` });
  });

  test('RELAYHAL-50 failed Save draft with invalid companion filename shows inline field + summary error without toast or navigation, then succeeds when fixed', async () => {
    session = 'editor';
    const origImpl = vi.mocked(authenticatedFetch).getMockImplementation();
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input).replace(/^.*?\/api(?=\/)/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url === `/skills/${SKILL_ID}/blobs`) {
        calls.push({ method, url });
        return reply({ success: true, blob: { sha256: 'd'.repeat(64), byteSize: 21, mime: 'text/markdown' } }, 201);
      }
      if (method === 'PUT' && url === `/skills/${SKILL_ID}`) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { files?: Array<{ path: string }> };
        if (Array.isArray(body.files) && body.files.some(f => /\s/.test(f.path))) {
          calls.push({ method, url });
          return reply({
            success: false,
            code: 'INVALID_SKILL_FILE_PATH',
            error: 'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..',
            message: 'Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..',
            details: { field: 'path' },
          }, 422);
        }
      }
      return origImpl!(input, init);
    });

    const user = userEvent.setup();
    renderAt(`/skills/${SKILL_ID}/draft`);
    await screen.findByLabelText('Complete SKILL.md *');

    const fileInput = screen.getByLabelText('Choose files to attach') as HTMLInputElement;
    await user.upload(fileInput, new File(['# Notes\n'], 'release notes.md', { type: 'text/markdown' }));
    const pathInput = await screen.findByLabelText('Companion file path 1') as HTMLInputElement;
    expect(pathInput.value).toBe('release notes.md');
    expect(pathInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('skill-file-path-error')).toHaveTextContent(/cannot contain spaces/i);

    await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));

    const alertEl = await screen.findByTestId('skill-draft-error');
    expect(alertEl).toHaveTextContent('Each path segment must match [A-Za-z0-9._-]+ and cannot be . or ..');
    expect(screen.getByTestId('skill-draft-save-status')).toHaveTextContent(/Draft not saved/);
    expect(screen.getByTestId('skill-file-path-error')).toHaveTextContent(/cannot contain spaces/i);
    // Still on draft route, no success navigation, no Version 5 heading, no success status text
    expect(location).toBe(`/skills/${SKILL_ID}/draft`);
    expect(screen.queryByRole('heading', { level: 2, name: 'Version 5' })).not.toBeInTheDocument();
    expect(screen.queryByText(/saved successfully|draft saved/i)).not.toBeInTheDocument();

    // Fix filename and save -> valid save navigates to new Version 5 as before.
    await user.clear(pathInput);
    await user.type(pathInput, 'release-notes.md');
    expect(screen.queryByTestId('skill-file-path-error')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save immutable draft' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Version 5' })).toBeInTheDocument();
    expect(location).toBe(skillVersionPath(SKILL_ID, 5));
  });

  test('after a lifecycle act the page stays and re-reads the Skill', async () => {
    session = 'editor';
    const user = userEvent.setup();
    renderAt(`/skills/${SKILL_ID}/versions`);
    await user.click(await screen.findByRole('button', { name: 'Submit for review v4' }));
    await waitFor(() => expect(calls.filter(call => call.method === 'GET' && call.url === `/skills/${SKILL_ID}`)).toHaveLength(2));
    expect(screen.getByRole('heading', { level: 1, name: 'terraform-review' })).toBeInTheDocument();
    expect(location).toBe(`/skills/${SKILL_ID}/versions`);
    // The Versions list was read again for the new state.
    await waitFor(() => expect(calls.filter(call => call.url === `/skills/${SKILL_ID}/versions`)).toHaveLength(2));
  });

  test('a re-read that answers a concealed status after a write shows Skill not found', async () => {
    session = 'editor';
    const user = userEvent.setup();
    renderAt(`/skills/${SKILL_ID}/versions`);
    const submit = await screen.findByRole('button', { name: 'Submit for review v4' });
    skillAnswer = { status: 404, body: { success: false, error: 'Skill not found' } };
    await user.click(submit);
    expect(await notFoundShown()).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// axe on every section, the Version page, the draft page and /skills/new.
// ---------------------------------------------------------------------------

const RULES_JSDOM_CANNOT_JUDGE = { 'color-contrast': { enabled: false } } as const;
async function auditOf(container: HTMLElement): Promise<string> {
  const results = await axe.run(container, { rules: RULES_JSDOM_CANNOT_JUDGE, resultTypes: ['violations'] });
  return results.violations.map(v => `${v.id} (${v.impact}): ${v.help}\n      ${v.nodes.map(n => n.html).join('\n      ')}`).join('\n');
}

describe('accessibility', () => {
  for (const width of [1280, 375]) {
    test(`axe finds no violation on every Skill address at ${width} px`, async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      window.dispatchEvent(new Event('resize'));
      session = 'admin';
      const ready: Record<string, () => Promise<unknown>> = {
        [`/skills/${SKILL_ID}`]: () => screen.findByText('SKILL.md of v1'),
        [`/skills/${SKILL_ID}/versions`]: () => screen.findByRole('link', { name: 'v4' }),
        [`/skills/${SKILL_ID}/versions/2`]: () => screen.findByText('SKILL.md of v2'),
        [`/skills/${SKILL_ID}/draft`]: () => screen.findByLabelText('Complete SKILL.md *'),
        [`/skills/${SKILL_ID}/access`]: () => screen.findByRole('heading', { name: 'Owner' }),
        '/skills/new': () => screen.findByLabelText('Agent Skills name *'),
      };
      for (const [entry, waitForReady] of Object.entries(ready)) {
        const view = renderAt(entry);
        await waitForReady();
        await settle();
        expect(await auditOf(view.container.querySelector('main')!), entry).toBe('');
        cleanup();
      }
    });
  }
});

// The header actions sit in the shell's guarded row on every Skill address.
test('the Skill header actions sit in the object page actions row', async () => {
  session = 'editor';
  renderAt(`/skills/${SKILL_ID}`);
  const share = await screen.findByRole('button', { name: 'Share' });
  const row = share.closest('.object-page-actions');
  expect(row).not.toBeNull();
  expect(within(row as HTMLElement).getByRole('button', { name: 'View context' })).toBeInTheDocument();
  expect(within(row as HTMLElement).getByRole('link', { name: 'New draft' })).toBeInTheDocument();
});

test('SkillOverview displays linked tools and lets writers link and unlink tools (F9 Slice 2)', async () => {
  const SVC_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
  let linkedToUnit = false;
  const origImpl = vi.mocked(authenticatedFetch).getMockImplementation();
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^.*?\/api(?=\/)/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url === '/tools') {
      return reply({
        success: true,
        builtins: [{
          origin: 'builtin_operation',
          id: 'relayhall_task_list',
          name: 'relayhall_task_list',
          description: 'List tasks',
          plane: 'introspection',
          effect: 'read',
          requiredScope: 'tasks:read',
          inputSchema: { type: 'object' },
          isEnabled: true,
          linkedSkills: [{ linkId: 'l-b', skillId: SKILL_ID, skillName: 'terraform-review', relationNote: 'Always check', createdAt: '2026-11-27T00:00:00.000Z' }],
        }],
        connectors: [{
          origin: 'connector_unit',
          serviceId: SVC_ID,
          slug: 'sem-prod',
          name: 'Semaphore Prod',
          description: 'Runs playbooks',
          status: 'published',
          visibilityTier: 'unrestricted',
          currentDescriptorVersion: 1,
          isEnabled: true,
          hasSettingsRow: true,
          ownerPrincipalId: null,
          revision: 'r1',
          units: [{
            unitRef: 'deploy-web',
            kind: 'template',
            title: 'Deploy Web',
            description: 'Web deploy',
            version: null,
            tags: [],
            roles: ['implementer'],
            inputs: [],
            schemaOrigin: 'declared',
            linkedSkills: linkedToUnit ? [{ linkId: 'l-u', skillId: SKILL_ID, skillName: 'terraform-review', relationNote: 'Pre-deploy', createdAt: '2026-11-27T00:00:00.000Z' }] : [],
          }],
          legacyListedTools: [],
        }],
      });
    }
    if (method === 'POST' && url === `/tools/connectors/${SVC_ID}/units/deploy-web/skills/${SKILL_ID}`) {
      linkedToUnit = true;
      return reply({ success: true, link: { id: 'l-u' } }, 201);
    }
    if (method === 'DELETE' && url === `/tools/connectors/${SVC_ID}/units/deploy-web/skills/${SKILL_ID}`) {
      linkedToUnit = false;
      return reply({ success: true });
    }
    return origImpl!(input, init);
  });

  const user = userEvent.setup();
  session = 'editor';
  renderAt(`/skills/${SKILL_ID}`);
  expect(await screen.findByRole('link', { name: 'relayhall_task_list' })).toHaveAttribute('href', '/tools?detail=relayhall_task_list');

  await user.click(screen.getByRole('button', { name: 'Link tool' }));
  await user.selectOptions(screen.getByLabelText(/Tool or Connector unit/i), `unit:${SVC_ID}:deploy-web`);
  await user.type(screen.getByLabelText(/Relation note/i), 'Pre-deploy');
  await user.click(screen.getByRole('button', { name: /Save tool link/i }));
  expect(await screen.findByRole('link', { name: /Semaphore Prod.*Deploy Web/i })).toHaveAttribute('href', '/tools?detail=connector%3Asem-prod%3Adeploy-web');

  await user.click(screen.getByRole('button', { name: /Unlink tool Semaphore Prod/i }));
  expect(screen.queryByRole('link', { name: /Semaphore Prod.*Deploy Web/i })).not.toBeInTheDocument();
});
