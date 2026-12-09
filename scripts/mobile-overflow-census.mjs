// Phone-width overflow census (owner ruling: the Action Center must never scroll sideways).
//
// Serves the BUILT dashboard (frontend/dist) and a fake API entirely through Playwright request
// interception (no server, no network, no database), then visits every route of the census in
// headless Chromium at 375x812 and 320x640 and asserts the page body never scrolls sideways:
//   document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth.
// The Action Center is visited on every one of its five tabs, with fixture data that made the
// Agent sessions tab overflow (Reporting sources cards, a wide session table with long ids).
//
// The shell clips sideways overflow, so the check reads every shell element (see measure()).
// A diagnostic names the widest elements that reach past the viewport and are not clipped by an
// ancestor with its own horizontal scroll or clip, so a failure says WHICH element pushed the page.
//
// NOT wired into CI: it needs a Chromium and the `playwright` package, neither of which the
// frontend job installs. Run it by hand or from a lane:
//   (cd frontend && npx vite build) && node scripts/mobile-overflow-census.mjs frontend/dist <out dir>
// Playwright is resolved like the live drills do (a global install or a scripts/node_modules link).
//
// usage: node scripts/mobile-overflow-census.mjs <frontend/dist> <output dir>
//          [--expect-fail=<route-id>[,<route-id>...]]  routes EXPECTED to overflow (a red-first proof on a
//                                                       base build); every other route must pass
//          [--only=<route-id>[,...]]                   limit the census
//          [--shots]                                   write a screenshot per route and viewport
// A route also FAILS when its tab row (the first [role=tablist]) has the selected tab out of view.
// E464: a route may name `toolbars` (CSS selectors of control rows). Each must render as ONE row on a phone:
// every control's top edge AND vertical centre within 2 px of the others (the report prints both spreads), the bar no taller
// than its tallest child plus its own padding and border, a bar that overflows sideways scrolling INSIDE itself
// (overflow-x auto|scroll), every control reachable (focus() leaves it inside the bar's box, uncovered) and the
// control that ends the row on screen reachable at the end of the scroll. The Map view's toolbar is read with the recorded graph fixture.
// E466: a route may also name `phone` checks, run at rest (every row at scrollLeft 0):
//   pinned   - the primary action (New task) is fully inside the viewport AND clear of the row's end fade, nothing
//              covers it, and it meets the 44 px touch floor;
//   count    - the "N tasks in view" count is fully inside its row and the viewport without scrolling;
//   iconOnly - the named buttons are 44 px squares whose text is visually hidden but still their accessible name
//              (a real accessibility-tree lookup: getByRole(name, exact)), each with a tooltip (title) equal to it;
//   touch    - every control of the named rows meets the 44 px floor (also read at 768 px, the top of the phone range);
//   axe      - axe-core (from frontend/node_modules, when installed) finds no WCAG A/AA violation in the named rows.
// E469: `phone` may also name
//   fade     - rows whose controls must ALL sit clear of the row's end fade at rest (a row that fits has no fade);
//   iconOnly - an entry may be {name, bar, text} for a control outside the Map toolbar (Search: its word hidden visually);
//   labels   - the visible label of every icon-only button (see runLabelChecks): a held CDP touch press shows a role=tooltip
//              bubble fully inside the viewport (not at 350 ms, yes at 800 ms), with no layout shift and no click, gone on
//              release; a resting mouse shows it and leaving hides it; keyboard focus shows it, Escape and blur hide it;
//   themes   - a label shown in relay-dark, relay-light and high-contrast: the bubble's contrast >= 4.5:1 and axe clean.
//              Read at 375 and 320 px only (the label is a phone feature).
// Card 3e6f46b8 (Sessions table design section 5): two more census ids, read in a DESKTOP context at
// 390, 900, 1280 and 1860 px (side navigation as the app lays it out), inline and in the full-screen view:
//   sessions-table - the Action Center's Agent sessions table with 50 realistic rows: (1) no page-body sideways
//                    scroll; (2) the frame holds the scroll; (3) every Models cell <= 18rem and Linked Tasks cell
//                    <= 20rem collapsed; (4) at 1280 the Session..Tokens header cells lie inside the frame at rest;
//                    (5) the header row pins when the frame scrolls down (dialog always, bounded inline frame from
//                    900); (6) Session (+ State on a 600 px+ scroller) stay pinned at scrollLeft max; (7) "+31" unfolds
//                    the 34-Task row in its cell (wraps, <= 20rem, 34 links) and Escape still closes the dialog;
//                    (8) three themes: header and pinned cells opaque, chip text >= 4.5:1, icons >= 3:1. Plus the
//                    Verifier conditions: C2 a focused control never sits under the pinned header or columns; C3 the
//                    key's words are visible; C4 the row-header Session cell reads as a cell (no header look); and
//                    every collapsed "+N" button inside its cell.
//   wide-tables    - Verifier C6: the universal sticky header of the full-screen view on two tables that do NOT
//                    opt in (Stats "Reported model usage", a Markdown table in a Report), three themes; and each
//                    table's INLINE signature (header cell position, background, shadow; table box) written to the
//                    JSON so a base run and a slice run can be compared (scripts: compare the two JSON files).
//   --browser=chromium|firefox (default chromium). Firefox has no isMobile and no CDP: phone label checks are
//   skipped there and said so.
// E1418 (card 08e36f18, design 49dae6fb section 3): --task-header runs ONLY the Task page action-row census instead:
//   the Task page of three fixture Tasks (To Do unclaimed with a long title, 2 notices, Re-arm and a disabled Claim;
//   Review; In Progress being worked) plus the To Do Task with the Work column expanded, at every width of
//   HEADER_WIDTHS (or --widths=a,b,...), in --browser=chromium (default) or --browser=firefox. Per width it asserts:
//   the row is ONE line (the E464 toolbar measure), no page sideways scroll, every action reachable (in the row and
//   uncovered, or a menuitem of "More Task actions"; Copy Task ID: the heading button or a menuitem), the chip word
//   for the fixture's state, no duplicate id in the document, the hidden ruler copies carry no id / test id /
//   focusable, and the applied fold is MINIMAL (the row's slack is smaller than what the last applied step saved,
//   read from the rendered ruler, not from the planner). The To Do Task also opens the chip popover and asserts no
//   line spills past its box. Each line prints a separate `layout` verdict (one row + reachable + no page scroll).
//   --shots writes a screenshot per width; --themes repeats the one-row measure and the shot in relay-dark,
//   relay-light and high-contrast, with the chip popover open on the To Do Task. Route ids for --only/--expect-fail:
//   task-header, task-header-review, task-header-working, task-header-expanded.
//   Signed-in captures on a deployed environment (no stub): add --live-origin=<https origin> --live-base=/dashboard/
//   --storage=<Playwright storageState JSON of a signed-in session> --tasks=todo:<uuid>,review:<uuid>,working:<uuid>.
//   The census never signs in: a person creates the storage state (e.g. `npx playwright codegen --save-storage=...`).
// exit 0 = every route passed (or failed only where --expect-fail said so), 1 = a failure, 64 = usage.
import { chromium, firefox } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const args = process.argv.slice(2);
const positional = args.filter(a => !a.startsWith('--'));
const flag = name => (args.find(a => a.startsWith(`--${name}=`)) || '').split('=').slice(1).join('=');
const [dist, outDir] = positional;
if (!dist || !outDir) {
  console.error('usage: node scripts/mobile-overflow-census.mjs <frontend/dist> <output dir> [--expect-fail=ids] [--only=ids] [--shots]');
  process.exit(64);
}
const expectFail = new Set(flag('expect-fail').split(',').filter(Boolean));
const only = new Set(flag('only').split(',').filter(Boolean));
const shots = args.includes('--shots');
const taskHeader = args.includes('--task-header');
const themeShots = args.includes('--themes');
const BROWSER = flag('browser') || 'chromium';
const browserName = BROWSER;
if (!['chromium', 'firefox'].includes(BROWSER)) {
  console.error('--browser must be chromium or firefox');
  process.exit(64);
}
fs.mkdirSync(outDir, { recursive: true });

const ORIGIN = 'http://127.0.0.1:4798';
const BASE = (/(?:src|href)="(\/[^"]*?\/)assets\//.exec(fs.readFileSync(path.join(dist, 'index.html'), 'utf8')) || [, '/dashboard/'])[1];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

// ---------------------------------------------------------------------------------------------
// The fake API. Long, unbroken strings are deliberate: a long id or handle is what pushes a page.
const now = Date.now();
const iso = ms => new Date(now - ms).toISOString();
// The Task page fixture reads its times at request time: a long census must not age its writes past the 9-minute window.
const ago = ms => new Date(Date.now() - ms).toISOString();
const LONG_ID = 'connector-example-reporter-one-0000-4000-8000-000000000001';
const LONG_REF = 'sess_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PRINCIPAL = {
  id: '00000000-0000-4000-8000-0000000000a0', handle: 'example-owner', displayName: 'Example Owner', kind: 'account',
  role: 'admin', status: 'active',
};
const presence = [
  { connectorId: LONG_ID, connectorHandle: 'connector-example-one', connectorDisplayName: 'Example reporter one',
    accountId: PRINCIPAL.id, sourceProduct: 'claude-code', adapter: 'reporter', adapterVersion: '1.0.0', mechanism: 'push',
    supportLevel: 'full', lastVerified: null, policyTier: 0, schemaVersion: '1', lastSeenAt: iso(12 * 60e3),
    firstSeenAt: iso(20 * 864e5), lastPhase: 'work', eventCount: 2118, sessionCount: 507, errorCount: 0, state: 'stale',
    basis: 'envelope', connectorFrame: null },
  { connectorId: 'connector-example-two-0000-4000-8000-000000000002', connectorHandle: 'example-two', connectorDisplayName: 'Example reporter two',
    accountId: PRINCIPAL.id, sourceProduct: 'example-runner', adapter: 'reporter', adapterVersion: '1.0.0', mechanism: 'push',
    supportLevel: 'full', lastVerified: null, policyTier: 0, schemaVersion: '1', lastSeenAt: iso(45 * 60e3),
    firstSeenAt: iso(20 * 864e5), lastPhase: 'work', eventCount: 1922, sessionCount: 38, errorCount: 0, state: 'stale',
    basis: 'envelope', connectorFrame: { state: 'active', receivedAt: iso(0), kind: 'heartbeat' } },
  { connectorId: 'connector-example-three-0000-4000-8000-000000000003', connectorHandle: 'example-three',
    connectorDisplayName: 'Example reporter three', accountId: PRINCIPAL.id, sourceProduct: 'codex', adapter: 'reporter',
    adapterVersion: '1.0.0', mechanism: 'push', supportLevel: 'full', lastVerified: null, policyTier: 0, schemaVersion: '1',
    lastSeenAt: iso(6 * 864e5), firstSeenAt: iso(20 * 864e5), lastPhase: 'work', eventCount: 23, sessionCount: 4,
    errorCount: 0, state: 'stale', basis: 'envelope', connectorFrame: null },
];
// Card 3e6f46b8: 50 realistic session rows (the dialog scrolls down): every product the board names plus an unknown
// one, all four states, an Antigravity row with three effort-suffixed models, rows with 34 and 22 linked Tasks, mcp
// rows ("board calls only"), long reporter names, a Codex model whose real name ends in -max.
const SESSION_PRODUCTS = ['claude-code', 'antigravity', 'mcp', 'codex', 'claude-code', 'vscode', 'mcp', 'antigravity'];
const SESSION_STATES = ['active', 'idle', 'stale', 'finished'];
const REPORTERS = ['Workstation reporter for the release lane with a long display name', 'Example reporter two', 'Build host reporter'];
const linkedIds = (n, seed) => Array.from({ length: n }, (_, k) => `${(seed * 100 + k).toString(16).padStart(8, '0')}-4444-4444-8444-${String(k).padStart(12, '0')}`);
const MODELS = {
  'claude-code': { models: ['claude-opus-5-5', 'claude-sonnet-5-5'], efforts: ['high'] },
  antigravity: { models: ['claude-sonnet-5-5-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium'], efforts: [] },
  mcp: { models: [], efforts: [] },
  codex: { models: ['gpt-5-1-codex-max'], efforts: ['xhigh'] },
  vscode: { models: ['claude-sonnet-5-5'], efforts: [] },
  'gemini-cli': { models: ['gemini-4-pro-preview-long-model-name'], efforts: [] },
};
const sessions = Array.from({ length: 50 }, (_, i) => {
  const product = i === 7 ? 'gemini-cli' : SESSION_PRODUCTS[i % SESSION_PRODUCTS.length];
  const reporter = i % 3;
  return {
    sessionRef: `rhp_${LONG_REF.slice(5, 29)}${String(i).padStart(4, '0')}`, connectorId: presence[reporter].connectorId,
    connectorHandle: presence[reporter].connectorHandle, connectorDisplayName: REPORTERS[reporter], sourceProduct: product,
    state: SESSION_STATES[i % 4], startedAt: iso((i + 2) * 3600e3 + 7 * 60e3), lastSeenAt: iso((i + 1) * 3600e3),
    lastPhase: 'work', eventCount: 40 + 37 * i, errorCount: 0, ...MODELS[product],
    inputTokens: 1234567 + i, outputTokens: 78901 + i, totalTokens: 1313468 + 2 * i, allTokens: 98765432 - i * 1001, requests: 20 + i,
    linkedTasks: i === 1 ? linkedIds(34, i) : i === 4 ? linkedIds(22, i) : linkedIds(i % 5, i),
  };
});
// Verifier C6: two tables that do not opt in — Stats "Reported model usage" (40 rows) and a Markdown table in a Report.
const STATS = {
  windowDays: 7, windowStart: iso(7 * 864e5),
  totals: { events: 1200, sessions: 50, sources: 3, errors: 0, requests: 1200, inputTokens: 120000, outputTokens: 34000,
    cachedReadTokens: 1000, reasoningTokens: 500, toolTokens: 300, totalTokens: 154000, allTokens: 1200000, allTokensUnknownConvention: 0 },
  modelMix: Array.from({ length: 40 }, (_, i) => ({ provider: i % 2 ? 'anthropic' : 'google', model: `example-model-${i}-with-a-long-name`,
    events: 100 - i, inputTokens: 10000 + i, outputTokens: 3000 + i, totalTokens: 13000 + 2 * i, allTokens: 90000 + i })),
  cost: [{ currency: 'USD', basis: 'estimated', amount: '2.500000', events: 12 }],
  coverage: [presence[0]],
};
const REPORT_TABLE = ['| Step | Owner | What happened | Result |', '|---|---|---|---|',
  ...Array.from({ length: 40 }, (_, i) => `| ${i + 1} | example-owner | A step whose description is long enough to need room ${i} | passed |`)].join('\n');
const REPORT = { id: 'r1', title: 'A report with a long Markdown table', summary: 'Summary', content: `# Evidence\n\n${REPORT_TABLE}\n`,
  tags: [], visibility: 'project', created_at: iso(864e5), updated_at: iso(3600e3), author: 'example-owner', project: 'RelayHall' };
const TASK_ID = '00000000-0000-4000-8000-0000000000a1';
const task = id => ({
  id, title: 'A task whose title is long enough to wrap onto several lines on a phone screen', description: 'Body',
  status: 'in_progress', priority: 'medium', created_at: iso(864e5), updated_at: iso(3600e3), subtasks: [], references: [],
  tags: ['frontend'], assignee: null, project: 'RelayHall',
});
// Design SK-S2: one Skill with a published Version 1, so its page, sections and Version page draw content.
const SKILL_ID = '00000000-0000-4000-8000-0000000000b1';
const skillVersion = { id: '00000000-0000-4000-8000-0000000000b2', skill_id: SKILL_ID, version: 1, content_sha256: 'a'.repeat(64),
  description: 'Reviews infrastructure plans before they are applied, with a long enough description to wrap', category: 'workflow',
  tags: ['review'], config: {}, provenance: 'human-authored', source_uri: null, created_by_principal_id: LONG_ID,
  created_at: iso(864e5), status: 'published', status_note: null, status_changed_at: iso(864e5) };
const skillFixture = { id: SKILL_ID, name: 'terraform-review-with-a-name-long-enough-to-wrap', is_global: true,
  current_published_version_id: skillVersion.id, revision: '00000000-0000-4000-8000-0000000000b3', created_at: iso(864e5),
  updated_at: iso(864e5), current_version: skillVersion, published_version: skillVersion, version: 1, status: 'published',
  category: 'workflow', description: skillVersion.description, tags: ['review'], config: {}, provenance: 'human-authored',
  content_sha256: skillVersion.content_sha256, owner_principal_id: null, owner_kind: null, owner_display_name: null };
const SKILL_ID_2 = '00000000-0000-4000-8000-0000000000b4';
const skillVersion2 = { id: '00000000-0000-4000-8000-0000000000b5', skill_id: SKILL_ID_2, version: 2, content_sha256: 'b'.repeat(64),
  description: 'Coordinates multi-lane release readiness checks across environments and verifies rollout receipts without skipping gates',
  category: 'release-engineering', tags: ['release', 'verification', 'mobile-layout'], config: {}, provenance: 'agent-drafted',
  source_uri: null, created_by_principal_id: PRINCIPAL.id, created_at: iso(432e5), status: 'draft', status_note: null, status_changed_at: iso(432e5) };
const skillFixtureOwned = { id: SKILL_ID_2, name: 'release-readiness-verification-checklist-with-unbroken-identifier-segment', is_global: false,
  current_published_version_id: null, revision: '00000000-0000-4000-8000-0000000000b6', created_at: iso(432e5),
  updated_at: iso(3600e3), current_version: skillVersion2, published_version: null, version: 2, status: 'draft',
  category: 'release-engineering', description: skillVersion2.description, tags: skillVersion2.tags, config: {}, provenance: 'agent-drafted',
  content_sha256: skillVersion2.content_sha256, owner_principal_id: PRINCIPAL.id, owner_kind: 'human', owner_display_name: PRINCIPAL.displayName };
// The Map view's graph read: the recorded fixture the Map's own tests use (14 tasks, 6 edges, 3 phases).
const GRAPH = JSON.parse(fs.readFileSync(new URL('../frontend/src/components/map/__fixtures__/graph.task.json', import.meta.url), 'utf8'));
const emptyLists = { items: [], tasks: [], reports: [], projects: [], phases: [], skills: [], personalities: [], principals: [],
  grants: [], groups: [], services: [], connectors: [], blueprints: [], entries: [], events: [], notifications: [],
  requests: [], approvals: [], sources: [], plugins: [], results: [], tools: [], roles: [] };

function api(method, p) {
  const ok = body => ({ status: 200, body: { success: true, ...body }, stubbed: false });
  if (p === '/api/config') {
    return { status: 200, stubbed: false, body: { displayName: 'RelayHall', loginTitle: 'Welcome', loginSubtitle: 'Hub', defaultTheme: 'relay-dark',
      accentColor: null, assets: { logo: null, favicon: null, mark: null },
      features: { taskBoard: true, projects: true, skills: true, auditLog: true },
      auth: { sessions: true, sso: { enabled: false, displayName: null }, firstRun: false } } };
  }
  if (p === '/api/principals/me') return ok({ principal: PRINCIPAL, scopes: ['root'], delegableScopes: ['root'], settingsSurfaces: null });
  if (p === '/api/principals') return ok({ principals: [PRINCIPAL] });
  if (p === '/api/plugins') return { status: 200, body: { plugins: [] }, stubbed: false };
  if (p === '/api/telemetry/presence') return ok({ sources: presence });
  if (p === '/api/telemetry/sessions') {
    return ok({ sessions, hiddenCount: 120, shortCount: 120, total: 429, offset: 0, nextOffset: 50,
      shortSession: { maxEvents: 3, minDurationMs: 120000 } });
  }
  if (p.startsWith('/api/telemetry/sessions/')) return ok({ session: sessions[0], events: [], truncated: false, actions: [] });
  if (p === '/api/telemetry/stats') return ok(STATS);
  if (p === '/api/reports/r1') return ok({ report: REPORT });
  if (p === '/api/skills') return ok({ skills: [skillFixture, skillFixtureOwned], viewer: { administrator: true } });
  if (p === `/api/skills/${SKILL_ID}`) return ok({ skill: skillFixture });
  if (p === `/api/skills/${SKILL_ID}/versions`) return ok({ versions: [skillVersion] });
  if (p === `/api/skills/${SKILL_ID}/versions/1`) return ok({ version: skillVersion });
  if (p === `/api/skills/${SKILL_ID}/versions/1/content`) return ok({ version: { ...skillVersion, skill_md: '---\nname: terraform-review\n---\n\n' + 'Review the plan. '.repeat(40) } });
  if (p === '/api/tasks') return ok({ tasks: [task(TASK_ID)], total: 1 });
  if (p === '/api/tasks/graph') return { status: 200, body: { ...GRAPH, generatedAt: new Date(now).toISOString() }, stubbed: false };
  if (p.startsWith('/api/tasks/')) return ok({ task: task(TASK_ID), ...task(TASK_ID) });
  if (p === '/api/notifications/actions') {
    const kinds = ['decision', 'verify', 'stuck', 'skill'];
    const items = kinds.map((kind, i) => ({ key: kind + i, kind, reasons: ['verifier'], since: iso((i + 1) * 3600e3),
      object: { type: kind === 'skill' ? 'skill' : 'task', id: LONG_REF + i,
        title: 'Verify the universal change request design against section twelve and every starred answer in it, then hand back ' + LONG_REF },
      project: { id: 'p1', name: 'RelayHall' }, href: '/tasks/' + TASK_ID, detail: {}, seen: false }));
    return ok({ items, counts: { decision: 1, verify: 1, stuck: 1, skill: 1, total: 4, unseen: 4 }, capped: {} });
  }
  if (p === '/api/notifications/timeline') {
    const items = ['task', 'status', 'report', 'approval', 'review'].map((kind, i) => ({ key: 'k' + i,
      at: new Date(now - i * 3600e3).toISOString().replace('Z', '000Z'), kind,
      label: 'Moved a task with a long name to Review: ' + LONG_REF, object: { type: 'task', id: TASK_ID, title: LONG_REF },
      project: { id: 'p1', name: 'RelayHall' }, actor: { handle: LONG_ID }, detail: {} }));
    return ok({ items, nextCursor: null, hasMore: false, headCursor: { feed: null, approvals: null, skills: null }, lastSeen: null });
  }
  if (method !== 'GET') return { status: 200, body: { success: true }, stubbed: true };
  return { status: 200, body: { success: true, ...emptyLists }, stubbed: true };
}

// ---------------------------------------------------------------------------------------------
// E466: New task, the primary action of the Tasks header, is pinned at the end of its row.
const PIN_NEW = { bar: '.tasks-page-header-actions', control: 'button[aria-label="Create new task"]' };
// E469: Search is icon-only on a phone: its word is visually hidden (not removed), so nothing in the line sits under the fade.
const SEARCH_ICON = { name: 'Search and filter', bar: '.tasks-page-header-actions', text: '.search-toggle-label' };

// The census. `id` names the route in the report and in --only / --expect-fail.
const CENSUS = [
  { id: 'action-center', path: '/action-center', ready: 'h1' },
  { id: 'action-center-timeline', path: '/action-center?tab=timeline', ready: '[role=tabpanel]' },
  { id: 'action-center-approvals', path: '/action-center?tab=approvals', ready: '[role=tabpanel]' },
  { id: 'action-center-requests', path: '/action-center?tab=requests', ready: '[role=tabpanel]' },
  { id: 'action-center-sessions', path: '/action-center?tab=sessions', ready: '.telemetry-source-card' },
  { id: 'dashboard', path: '/' },
  { id: 'tasks', path: '/tasks', ready: '.tasks-page-header-actions', toolbars: ['.tasks-mobile-tabs', '.tasks-page-header-actions', '.tasks-page-header-scroll'], menu: true,
    phone: { pinned: [PIN_NEW], fade: ['.tasks-page-header-scroll'], iconOnly: [SEARCH_ICON], touch: ['.tasks-page-header-actions'], axe: ['.tasks-page-header-actions'],
      labels: 'HEADER', themes: ['.tasks-page-header-actions'] } },
  { id: 'tasks-map', path: '/tasks?view=map', ready: '.map-toolbar', toolbars: ['.tasks-page-header-actions', '.tasks-page-header-scroll', '.map-toolbar'], menu: true,
    phone: { pinned: [PIN_NEW], fade: ['.tasks-page-header-scroll'], count: { bar: '.map-toolbar', el: '.map-scope-count' },
      iconOnly: [SEARCH_ICON, 'Re-pack layout', 'Show as list', 'Map and list'],
      touch: ['.tasks-page-header-actions', '.map-toolbar'], axe: ['.tasks-page-header-actions', '.map-toolbar'],
      labels: 'MAP', themes: ['.tasks-page-header-actions', '.map-toolbar'] } },
  { id: 'tasks-new', path: '/tasks/new' },
  { id: 'task-detail', path: `/tasks/${TASK_ID}` },
  { id: 'approvals', path: '/approvals' },
  { id: 'notifications-alias', path: '/notifications' },
  { id: 'oauth-consent', path: '/oauth/consent' },
  { id: 'projects', path: '/projects' },
  { id: 'project-charter', path: '/projects/p1/charter' },
  { id: 'project-phases', path: '/projects/p1/phases' },
  { id: 'audit', path: '/audit' },
  { id: 'knowledge', path: '/knowledge' },
  { id: 'reports', path: '/reports' },
  { id: 'report-detail', path: '/reports/r1' },
  { id: 'skills', path: '/skills', ready: '.skill-card' },
  { id: 'skill-detail', path: `/skills/${SKILL_ID}`, ready: '.object-page-header' },
  { id: 'skill-versions', path: `/skills/${SKILL_ID}/versions`, ready: '.skill-page-versions' },
  { id: 'skill-version', path: `/skills/${SKILL_ID}/versions/1`, ready: '.skill-page-instructions' },
  { id: 'skill-access', path: `/skills/${SKILL_ID}/access`, ready: '.object-page-header' },
  { id: 'skill-new', path: '/skills/new', ready: '.object-page-header' },
  { id: 'blueprints', path: '/blueprints' },
  { id: 'tools', path: '/tools' },
  { id: 'personalities', path: '/personalities' },
  { id: 'personality-detail', path: '/personalities/p1' },
  { id: 'stats', path: '/stats' },
  { id: 'about', path: '/about' },
  { id: 'team', path: '/team' },
  // Card 94e78d19 (design "One Administration area" v3, slices ADM-S1..S4): the old paths are aliases
  // now, so the census reads each page where it lives (an alias would measure a redirect).
  { id: 'settings-preferences', path: '/settings/preferences' },
  { id: 'settings-plugins', path: '/settings/plugins' },
  { id: 'settings-connections', path: '/settings/connections' },
  { id: 'settings-agents', path: '/settings/agents' },
  { id: 'admin', path: '/admin' },
  { id: 'admin-identities', path: '/admin/identities' },
  { id: 'admin-groups', path: '/admin/groups' },
  { id: 'admin-directory', path: '/admin/directory' },
  { id: 'admin-access', path: '/admin/access' },
  { id: 'admin-access-review', path: '/admin/access-review' },
  { id: 'admin-services', path: '/admin/services' },
  { id: 'admin-plugins', path: '/admin/plugins' },
  { id: 'admin-appearance', path: '/admin/appearance' },
].filter(r => only.size === 0 || only.has(r.id));
const VIEWPORTS = [{ label: '375', width: 375, height: 812 }, { label: '320', width: 320, height: 640 }];
// E466: routes with `phone` checks are also read at 768 px, the top of the phone range, for the touch floor only.
const VIEWPORT_768 = { label: '768', width: 768, height: 1024 };

async function serve(page, stubbed) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const p = url.pathname;
    if (p.startsWith('/api/')) {
      const { status, body, stubbed: isStub } = api(route.request().method(), p);
      if (isStub) stubbed.add(p);
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (p.startsWith('/socket.io')) return route.abort();
    const file = p.startsWith(BASE) ? p.slice(BASE.length) : '';
    let full = path.join(dist, file);
    if (!file || !fs.existsSync(full) || fs.statSync(full).isDirectory()) full = path.join(dist, 'index.html');
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(full)] || 'application/octet-stream', body: fs.readFileSync(full) });
  });
}

// Runs in the page. The shell (html, body, the app containers and <main>) clips sideways overflow
// with overflow-x hidden/auto instead of letting the document grow, so `document.scrollWidth` alone
// reads 375 while the page is still dragged sideways inside .app-container/.main-content (the owner's
// phone screenshot). The test therefore reads every shell element's own scrollWidth > clientWidth, and
// the offenders are the elements that reach past the viewport and are not inside a designated inner
// scroller (an ancestor that is not part of the shell).
function measure() {
  const root = document.scrollingElement || document.documentElement;
  const vw = root.clientWidth;
  const shell = new Set([document.documentElement, document.body]);
  for (const el of document.querySelectorAll('#root, .app-container, .app, main, .main-content, .route-transition')) shell.add(el);
  const describe = el => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
    (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/[ ]+/).slice(0, 3).join('.') : '');
  const clips = el => {
    for (let a = el.parentElement; a && !shell.has(a); a = a.parentElement) {
      const ox = getComputedStyle(a).overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') return a;
    }
    return null;
  };
  // .route-transition is only a wrapper inside <main>'s padding: it is measured through <main>.
  const shellWide = [...shell].filter(el => !el.classList.contains('route-transition')).map(el => ({ el: describe(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollLeft: Math.round(el.scrollLeft) }))
    .filter(x => x.scrollWidth > x.clientWidth + 1 || x.scrollLeft > 0);
  const offenders = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 0.5 && !clips(el)) offenders.push({ el: describe(el), right: Math.round(r.right), width: Math.round(r.width) });
  }
  // Boxes whose own content spills past them (an unbreakable word in a flex item, a fixed-width input).
  // Only the deepest such box is named: its ancestors spill because it does.
  const spilling = new Set();
  for (const el of document.body.querySelectorAll('*')) {
    if (shell.has(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible' && !clips(el)) spilling.add(el);
  }
  for (const el of spilling) {
    if ([...el.children].some(child => spilling.has(child))) continue;
    offenders.push({ el: describe(el) + '[spill]', right: Math.round(el.getBoundingClientRect().left + el.scrollWidth), width: el.scrollWidth });
  }
  offenders.sort((a, b) => b.right - a.right);
  const tablist = document.querySelector('[role=tablist]');
  const active = tablist && tablist.querySelector('[aria-selected=true]');
  const tl = tablist && tablist.getBoundingClientRect();
  const ar = active && active.getBoundingClientRect();
  return {
    scrollWidth: root.scrollWidth, clientWidth: vw, scrollX: window.scrollX, scrollY: window.scrollY,
    shellWide, offenders: offenders.slice(0, 5),
    tablist: tablist && { overflowX: getComputedStyle(tablist).overflowX, scrollWidth: tablist.scrollWidth, clientWidth: tablist.clientWidth,
      scrollLeft: Math.round(tablist.scrollLeft), activeInView: !!(tl && ar && ar.left >= tl.left - 1 && ar.right <= tl.right + 1) },
  };
}

// E464: the header's More menu opens inside the scrolling row; it must not be clipped by it. Runs in the page.
async function measureMenu() {
  const trigger = document.querySelector('button[aria-label="More actions"]');
  if (!trigger) return { missing: true };
  trigger.click();
  await new Promise(r => setTimeout(r, 250));
  const menu = document.querySelector('[role=menu][aria-label="More actions"]');
  if (!menu) return { opened: false };
  const r = menu.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const items = [...menu.querySelectorAll('[role^=menuitem]')];
  // the menu is the topmost box at each of its items' centres (nothing clips or covers it)
  const covered = items.filter(i => { const b = i.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !(hit && menu.contains(hit)); }).length;
  const t = trigger.getBoundingClientRect();
  const out = { opened: true, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), vw, items: items.length, covered,
    belowTrigger: r.top >= t.bottom - 1 && r.top <= t.bottom + 16, inViewport: r.left >= 0 && r.right <= vw + 0.5 };
  trigger.click();
  return out;
}

// E464: is the control row ONE line, and does every control stay reachable? Runs in the page.
function measureToolbar(sel) {
  const bar = document.querySelector(sel);
  if (!bar) return { sel, missing: true };
  const cs = getComputedStyle(bar);
  const visible = el => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.classList.contains('sr-only');
  };
  const controls = [...bar.querySelectorAll('button, a[href], input, select, textarea, [role=radio], [role=tab]')].filter(visible);
  const kids = [...bar.children].filter(visible);
  const name = el => (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 28);
  const tops = controls.map(c => c.getBoundingClientRect().top);
  const mids = controls.map(c => { const r = c.getBoundingClientRect(); return r.top + r.height / 2; });
  const spread = list => list.length ? Math.round((Math.max(...list) - Math.min(...list)) * 10) / 10 : 0;
  const pad = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((n, k) => n + parseFloat(cs[k] || '0'), 0);
  const tallest = Math.max(0, ...kids.map(k => k.getBoundingClientRect().height));
  const barH = bar.getBoundingClientRect().height;
  const scrollable = bar.scrollWidth > bar.clientWidth + 1;
  // reachable: focus each control from the start of the row and look where it lands
  const inBar = el => { const b = bar.getBoundingClientRect(); const r = el.getBoundingClientRect(); return r.left >= b.left - 1 && r.right <= b.right + 1; };
  const unreachable = [];
  // E466: a control that a pinned neighbour sits on top of is out of reach too (the box test alone passes it).
  const covered = c => {
    const r = c.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !(hit && c.contains(hit));
  };
  for (const c of controls) {
    bar.scrollLeft = 0; c.focus();
    if (c.getBoundingClientRect().width <= bar.clientWidth && (!inBar(c) || covered(c))) unreachable.push(name(c));
  }
  bar.scrollLeft = 0;
  // E466: the control that ENDS the row on screen (the Map's count is first on screen and last in the markup).
  const last = kids.reduce((a, k) => (k.getBoundingClientRect().right > (a ? a.getBoundingClientRect().right : -Infinity) ? k : a), null);
  bar.scrollLeft = bar.scrollWidth;
  const endReachable = !last || last.getBoundingClientRect().width > bar.clientWidth || inBar(last);
  bar.scrollLeft = 0;
  const ox = cs.overflowX;
  const oneRow = spread(mids) <= 2 && spread(tops) <= 2 && barH <= tallest + pad + 1;
  const scrolls = !scrollable || ox === 'auto' || ox === 'scroll';
  return { sel, controls: controls.length, topSpread: spread(tops), centreSpread: spread(mids), barH: Math.round(barH), tallest: Math.round(tallest),
    pad, overflowX: ox, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, scrollable, oneRow, scrolls, unreachable, endReachable,
    ok: controls.length > 0 && oneRow && scrolls && unreachable.length === 0 && endReachable };
}

// E466: the phone rows at rest. Runs in the page.
function measurePhoneControls(spec) {
  const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
  const FADE = 12; // the width of the row's end shadow (the end padding of the row)
  const box = el => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 }; };
  const out = { pinned: [], count: null, iconOnly: [], touch: [], fade: [] };
  for (const { bar: barSel, control } of spec.pinned || []) {
    const bar = document.querySelector(barSel), el = bar && bar.querySelector(control);
    if (!bar || !el) { out.pinned.push({ control, missing: true, ok: false }); continue; }
    bar.scrollLeft = 0;
    const b = bar.getBoundingClientRect(), r = el.getBoundingClientRect();
    const overflows = bar.scrollWidth > bar.clientWidth + 1;
    const inView = r.left >= -0.5 && r.right <= vw + 0.5 && r.top >= -0.5 && r.bottom <= vh + 0.5;
    const clearOfFade = r.left >= b.left - 0.5 && r.right <= b.right - (overflows ? FADE : 0) + 0.5;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const uncovered = !!hit && el.contains(hit);
    out.pinned.push({ control, ...box(el), barRight: Math.round(b.right * 10) / 10, overflows, inView, clearOfFade, uncovered,
      ok: inView && clearOfFade && uncovered && r.width >= 43.5 && r.height >= 43.5 });
  }
  if (spec.count) {
    const bar = document.querySelector(spec.count.bar), el = bar && bar.querySelector(spec.count.el);
    if (!bar || !el) out.count = { missing: true, ok: false };
    else {
      bar.scrollLeft = 0;
      const b = bar.getBoundingClientRect(), r = el.getBoundingClientRect();
      const inRow = r.left >= b.left - 0.5 && r.right <= b.right + 0.5, inView = r.left >= -0.5 && r.right <= vw + 0.5;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const uncovered = !!hit && el.contains(hit);
      out.count = { text: el.textContent.trim(), ...box(el), inRow, inView, uncovered, ok: /tasks? in view/.test(el.textContent) && inRow && inView && uncovered };
    }
  }
  // E469: every control of the named rows sits clear of the row's end fade at rest (scrollLeft 0), inside the viewport.
  for (const sel of spec.fade || []) {
    const bar = document.querySelector(sel);
    if (!bar) { out.fade.push({ sel, missing: true, ok: false }); continue; }
    bar.scrollLeft = 0;
    const b = bar.getBoundingClientRect();
    const overflows = bar.scrollWidth > bar.clientWidth + 1;
    const limit = b.right - (overflows ? FADE : 0);
    const under = [...bar.querySelectorAll('button, a[href], [role=radio], [role=tab]')]
      .filter(c => { const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !c.classList.contains('sr-only'); })
      .filter(c => { const r = c.getBoundingClientRect(); return r.right > limit + 0.5 || r.left < b.left - 0.5 || r.right > vw + 0.5; })
      .map(c => (c.getAttribute('aria-label') || c.textContent || c.tagName).trim().slice(0, 24));
    out.fade.push({ sel, overflows, scrollWidth: bar.scrollWidth, clientWidth: bar.clientWidth, right: Math.round(b.right * 10) / 10, under, ok: under.length === 0 });
  }
  for (const entry of spec.iconOnly || []) {
    const { name, bar: barSel = '.map-toolbar', text: textSel = '.btn-text' } = typeof entry === 'string' ? { name: entry } : entry;
    const bar = document.querySelector(barSel);
    const el = bar && [...bar.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || x.textContent || '').trim() === name);
    if (!el) { out.iconOnly.push({ name, missing: true, ok: false }); continue; }
    const text = el.querySelector(textSel), icon = el.querySelector('svg');
    const tb = text ? text.getBoundingClientRect() : { width: 0, height: 0 }, ib = icon ? icon.getBoundingClientRect() : { width: 0 };
    const b = el.getBoundingClientRect();
    const item = { name, ...box(el), textBox: [Math.round(tb.width * 10) / 10, Math.round(tb.height * 10) / 10], iconWidth: Math.round(ib.width), title: el.getAttribute('title'),
      textHidden: tb.width <= 1.5 && tb.height <= 1.5, square: b.width >= 43.5 && b.width <= 48 && b.height >= 43.5 && b.height <= 48 };
    item.ok = item.textHidden && item.square && item.iconWidth > 0 && item.title === name;
    out.iconOnly.push(item);
  }
  for (const sel of spec.touch || []) {
    const bar = document.querySelector(sel);
    const small = bar ? [...bar.querySelectorAll('button, a[href], [role=radio], [role=tab]')]
      .filter(c => { const r = c.getBoundingClientRect(); const s = getComputedStyle(c); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !c.classList.contains('sr-only'); })
      .map(c => { const r = c.getBoundingClientRect(); return { name: (c.getAttribute('aria-label') || c.textContent || c.tagName).trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) }; })
      .filter(c => c.w < 44 || c.h < 44) : [{ name: 'MISSING ' + sel }];
    out.touch.push({ sel, small, ok: small.length === 0 });
  }
  out.ok = out.pinned.every(x => x.ok) && (!out.count || out.count.ok) && out.iconOnly.every(x => x.ok) && out.touch.every(x => x.ok) && out.fade.every(x => x.ok);
  return out;
}

// axe-core from the frontend's own dependencies, when installed (the census runs without it otherwise and says so).
const AXE_PATH = fileURLToPath(new URL('../frontend/node_modules/axe-core/axe.min.js', import.meta.url));
const AXE = fs.existsSync(AXE_PATH) ? fs.readFileSync(AXE_PATH, 'utf8') : null;
async function runAxe(page, selectors) {
  await page.evaluate(src => { if (!window.axe) (0, eval)(src); }, AXE);
  return page.evaluate(async sels => {
    const violations = [];
    for (const sel of sels) {
      const node = document.querySelector(sel);
      if (!node) { violations.push({ id: 'missing-row', target: sel }); continue; }
      const r = await window.axe.run(node, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } });
      for (const v of r.violations) violations.push({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 3).map(n => n.target.join(' ')), target: sel });
    }
    return violations;
  }, selectors);
}

// ---------------------------------------------------------------------------------------------
// E469: the visible label of an icon-only button on a phone. Runs in Node (a real long press needs CDP touch input).
// For every named control: at rest it is revealed in its row; a CDP touch press held ~800 ms shows a role=tooltip
// label (not yet at 350 ms), fully inside the viewport, with words, causing no layout shift (every control box of both
// rows unchanged), firing no click (the URL, every aria-pressed / -expanded / -checked / -selected and the open menus are
// what they were), keeping aria-describedby honest, and the label is GONE on release. A mouse resting on the control
// shows it and leaving hides it; keyboard focus (after a key press) shows it, Escape and blur hide it.
const HEADER_LABELS = [
  { name: 'Board', role: 'radio' }, { name: 'Map', role: 'radio' }, { name: 'Search and filter', label: 'Search and filter' },
  { name: 'More actions' }, { name: 'Create new task' },
];
const MAP_LABELS = [
  ...HEADER_LABELS,
  { name: 'Zoom out' }, { name: 'Zoom in' }, { name: 'Fit view' },
  { name: 'Re-pack layout' }, { name: 'Show as list' }, { name: 'Map and list' },
];
const THEMES = ['relay-dark', 'relay-light', 'high-contrast'];

// Runs in the page: what a click or a layout shift would have changed.
function labelState() {
  return {
    url: location.pathname + location.search,
    aria: [...document.querySelectorAll('[aria-pressed],[aria-expanded],[aria-checked],[aria-selected]')]
      .map(e => [e.getAttribute('aria-label') || e.textContent.trim().slice(0, 20), e.getAttribute('aria-pressed'), e.getAttribute('aria-expanded'),
        e.getAttribute('aria-checked'), e.getAttribute('aria-selected')].join('|')).join(';'),
    menus: document.querySelectorAll('[role=menu]').length,
    boxes: [...document.querySelectorAll('.tasks-page-header-actions button, .tasks-page-header-actions [role=radio], .map-toolbar button, .map-toolbar [role=radio]')]
      .map(e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(n => Math.round(n * 10)).join(','); }).join(';'),
  };
}

// Runs in the page: the bubble, if any, as the reader sees it.
function readTip(controlName) {
  const tips = [...document.querySelectorAll('[role=tooltip]')];
  const tip = tips[0];
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  if (!tip) return { count: 0 };
  const r = tip.getBoundingClientRect(), cs = getComputedStyle(tip);
  const control = [...document.querySelectorAll('button, [role=radio]')].find(x => (x.getAttribute('aria-label') || x.textContent || '').trim() === controlName);
  const described = control ? (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean) : [];
  const name = control ? (control.getAttribute('aria-label') || control.textContent || '').trim() : '';
  const text = tip.textContent.trim();
  return {
    count: tips.length, text, id: tip.id, left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, top: Math.round(r.top * 10) / 10,
    bottom: Math.round(r.bottom * 10) / 10, width: Math.round(r.width), height: Math.round(r.height), vw, vh,
    inViewport: r.left >= 0 && r.right <= vw + 0.5 && r.top >= 0 && r.bottom <= vh + 0.5, visible: cs.visibility !== 'hidden' && r.width > 0 && r.height > 0,
    described: described.includes(tip.id), addsWords: !name.toLowerCase().includes(text.toLowerCase()), name,
    noSelect: control ? getComputedStyle(control).userSelect === 'none' : null,
    colour: cs.color, background: cs.backgroundColor,
  };
}

const parseRgb = s => { const m = /rgba?\(([^)]+)\)/.exec(s); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] }; };
const luminance = ({ r, g, b }) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const contrast = (a, b) => { const la = luminance(a), lb = luminance(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };

async function revealControl(loc, page) {
  await loc.evaluate(el => {
    let row = el.parentElement;
    while (row && !(getComputedStyle(row).overflowX === 'auto' && row.scrollWidth > row.clientWidth)) row = row.parentElement;
    if (row) { const b = row.getBoundingClientRect(), r = el.getBoundingClientRect(); row.scrollLeft += (r.left + r.width / 2) - (b.left + b.width / 2); }
  });
  await page.waitForTimeout(250);
}

async function runLabelChecks(context, page, specs, vp, opts) {
  const cdp = await context.newCDPSession(page);
  const results = [];
  for (const spec of specs) {
    const item = { name: spec.name, ok: false };
    results.push(item);
    try {
      const loc = page.getByRole(spec.role || 'button', { name: spec.name, exact: true });
      if ((await loc.count()) !== 1) { item.error = `role lookup found ${await loc.count()}`; continue; }
      await revealControl(loc, page);
      const box = await loc.boundingBox();
      if (!box) { item.error = 'no box'; continue; }
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      item.covered = await page.evaluate(([cx, cy, n]) => { const hit = document.elementFromPoint(cx, cy); const el = hit && hit.closest('button, [role=radio]'); return !(el && (el.getAttribute('aria-label') || el.textContent || '').trim() === n); }, [x, y, spec.name]);
      if (item.covered) { item.error = 'covered'; continue; }
      // 1. touch: a held press
      const before = await page.evaluate(labelState);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await page.waitForTimeout(350);
      item.early = (await page.evaluate(readTip, spec.name)).count;
      await page.waitForTimeout(450);
      const tip = await page.evaluate(readTip, spec.name);
      const during = await page.evaluate(labelState);
      if (opts.shots && ['Search and filter', 'Show as list', 'More actions'].includes(spec.name)) {
        await page.screenshot({ path: path.join(opts.outDir, `${opts.id}-${vp.label}-longpress-${spec.name.replace(/\W+/g, '-').toLowerCase()}.png`) });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(200);
      const afterTip = await page.evaluate(readTip, spec.name);
      await page.waitForTimeout(900);
      const after = await page.evaluate(labelState);
      Object.assign(item, { tip, gone: afterTip.count === 0, shift: during.boxes !== before.boxes,
        clicked: after.url !== before.url || after.aria !== before.aria || after.menus !== before.menus });
      item.touchOk = item.early === 0 && tip.count === 1 && tip.visible && tip.inViewport && tip.text.length > 0 && !item.shift && !item.clicked && item.gone &&
        (!spec.label || tip.text === spec.label) && tip.described === tip.addsWords && tip.noSelect === true;
      // 2. mouse: resting shows it, leaving hides it
      await page.mouse.move(x, y);
      await page.waitForTimeout(600);
      const hover = await page.evaluate(readTip, spec.name);
      await page.mouse.move(1, vp.height - 2);
      await page.waitForTimeout(500);
      const hoverGone = (await page.evaluate(readTip, spec.name)).count === 0;
      item.hoverOk = hover.count === 1 && hover.visible && hover.inViewport && hoverGone;
      // 3. keyboard: focus-visible shows it, Escape hides it, blur hides it (from a control that does not hold focus yet)
      await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
      await page.keyboard.press('Shift');
      await loc.focus();
      await page.waitForTimeout(150);
      const focus = await page.evaluate(readTip, spec.name);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      const escGone = (await page.evaluate(readTip, spec.name)).count === 0;
      await page.keyboard.press('Shift');
      await loc.focus();
      await page.waitForTimeout(100);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.waitForTimeout(100);
      const blurGone = (await page.evaluate(readTip, spec.name)).count === 0;
      item.focusOk = focus.count === 1 && focus.visible && focus.inViewport && focus.described === focus.addsWords && escGone && blurGone;
      item.ok = item.touchOk && item.hoverOk && item.focusOk;
    } catch (error) { item.error = String(error.message || error).split('\n')[0]; }
  }
  await cdp.detach().catch(() => {});
  return results;
}

// A label shown in each theme: the bubble's own colours give >= 4.5:1 and axe-core is clean on the bubble and the rows.
async function runLabelThemes(context, page, rowSelectors) {
  const cdp = await context.newCDPSession(page);
  const out = [];
  for (const theme of THEMES) {
    const item = { theme, ok: false };
    out.push(item);
    try {
      await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForTimeout(400);
      const loc = page.getByRole('button', { name: 'Search and filter', exact: true });
      await revealControl(loc, page);
      const box = await loc.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await page.waitForTimeout(800);
      const tip = await page.evaluate(readTip, 'Search and filter');
      const fg = parseRgb(tip.colour), bg = parseRgb(tip.background);
      item.contrast = fg && bg && bg.a === 1 ? Math.round(contrast(fg, bg) * 100) / 100 : null;
      item.themeApplied = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      item.axe = AXE ? await runAxe(page, ['[role=tooltip]', ...rowSelectors]) : null;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(300);
      item.ok = tip.count === 1 && tip.visible && item.themeApplied === theme && item.contrast !== null && item.contrast >= 4.5 && (item.axe === null || item.axe.length === 0);
    } catch (error) { item.error = String(error.message || error).split('\n')[0]; }
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
  await cdp.detach().catch(() => {});
  return out;
}

// ---------------------------------------------------------------------------------------------
// Card 3e6f46b8: the Sessions table (sessions-table) and the universal sticky header (wide-tables). Desktop contexts.
const WIDE_VIEWPORTS = [390, 900, 1280, 1860].map(width => ({ label: String(width), width, height: 900 }));
const SESSIONS_REGION = '[aria-label="Reported agent sessions (table)"]';
const REM = 16;
const MODELS_MAX = 18 * REM, LINKED_MAX = 20 * REM;
const AT_REST = ['Session', 'State', 'Product', 'Reporter', 'Last seen', 'Models', 'Duration', 'Events', 'Tokens'];

// Runs in the page: the scroller that holds the table now (the inline viewport, or the dialog body when expanded).
function sessionsGeometry({ region, expanded }) {
  const scroller = expanded ? document.querySelector('.table-expand-dialog-body') : document.querySelector(region);
  const table = scroller && scroller.querySelector('table');
  if (!scroller || !table) return { missing: true };
  const head = [...table.tHead.rows[0].cells].map(c => c.textContent.trim());
  const s = scroller.getBoundingClientRect();
  const box = { left: s.left + scroller.clientLeft, top: s.top + scroller.clientTop };
  box.right = box.left + scroller.clientWidth; box.bottom = box.top + scroller.clientHeight;
  const widths = [...table.tHead.rows[0].cells].map(c => Math.round(c.getBoundingClientRect().width));
  return { head, widths, box, clientWidth: scroller.clientWidth, clientHeight: scroller.clientHeight, scrollWidth: scroller.scrollWidth,
    scrollHeight: scroller.scrollHeight, vw: document.documentElement.clientWidth,
    mainLeft: Math.round((document.querySelector('main') || document.body).getBoundingClientRect().left) };
}

// Runs in the page: every numbered check that reads geometry at rest and after scrolling. Returns plain data.
function sessionsChecks({ region, expanded, atRest, modelsMax, linkedMax, checkRestHeaders, checkStickyHeader }) {
  const scroller = expanded ? document.querySelector('.table-expand-dialog-body') : document.querySelector(region);
  const table = scroller.querySelector('table');
  const head = [...table.tHead.rows[0].cells];
  const names = head.map(c => c.textContent.trim());
  const col = name => names.indexOf(name);
  const visibleBox = () => {
    const s = scroller.getBoundingClientRect();
    const left = s.left + scroller.clientLeft, top = s.top + scroller.clientTop;
    return { left, top, right: left + scroller.clientWidth, bottom: top + scroller.clientHeight };
  };
  // Probed at the middle of the part of the element inside the frame's visible box (never on a scrollbar).
  const uncovered = el => {
    const r = el.getBoundingClientRect(), b = visibleBox();
    const left = Math.max(r.left, b.left), right = Math.min(r.right, b.right);
    if (right - left < 1) return false;
    const hit = document.elementFromPoint((left + right) / 2, r.top + r.height / 2);
    return !!hit && (el === hit || el.contains(hit));
  };
  const out = {};
  const bodyRows = [...table.tBodies[0].rows].filter(r => r.cells.length > 1);
  scroller.scrollLeft = 0; scroller.scrollTop = 0;
  // (2) the frame holds the scroll: its box stays inside the viewport whatever the table's width.
  const fr = scroller.getBoundingClientRect();
  out.frameInViewport = fr.left >= -0.5 && fr.right <= document.documentElement.clientWidth + 0.5;
  out.frameScrolls = scroller.scrollWidth > scroller.clientWidth + 1;
  // (3) list cells bounded (collapsed)
  const widths = (name) => bodyRows.map(r => r.cells[col(name)] ? r.cells[col(name)].getBoundingClientRect().width : 0);
  out.modelsMax = Math.round(Math.max(...widths('Models')) * 10) / 10;
  out.linkedMax = Math.round(Math.max(...widths('Linked Tasks')) * 10) / 10;
  out.cellsBounded = out.modelsMax <= modelsMax + 0.5 && out.linkedMax <= linkedMax + 0.5;
  // (4) at rest: the named header cells lie fully inside the frame's visible box
  if (checkRestHeaders) {
    const b = visibleBox();
    out.restOutside = atRest.filter(n => { const c = head[col(n)]; if (!c) return true; const r = c.getBoundingClientRect(); return r.left < b.left - 1 || r.right > b.right + 1; });
    out.restOk = out.restOutside.length === 0;
  }
  // C3: the key's words are visible (not visually hidden) and on screen
  const legend = document.querySelector('.session-glyph-legend');
  const legendWords = legend ? [...legend.querySelectorAll('li')].filter(li => { const r = li.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.right <= document.documentElement.clientWidth + 0.5; }).map(li => li.textContent.trim()) : [];
  out.legend = legendWords;
  out.legendOk = ['Active', 'Idle', 'Stale', 'Finished'].every(w => legendWords.includes(w));
  // C4: the row-header Session cell reads as a cell: no header look
  const rowHead = bodyRows[0].cells[0];
  const aCell = bodyRows[0].cells[col('Events')];
  const cs = getComputedStyle(rowHead), ts = getComputedStyle(aCell);
  out.rowHeader = { tag: rowHead.tagName, transform: cs.textTransform, size: cs.fontSize, cellSize: ts.fontSize, weight: cs.fontWeight, cellWeight: ts.fontWeight, colour: cs.color, cellColour: ts.color };
  out.rowHeaderOk = rowHead.tagName === 'TH' && rowHead.getAttribute('scope') === 'row' && cs.textTransform === 'none' && cs.fontSize === ts.fontSize && cs.fontWeight === ts.fontWeight;
  // nice-to-have: every collapsed "+N" button is inside its cell (never clipped)
  const toggles = [...table.querySelectorAll('tbody td .overflow-list-toggle[aria-expanded="false"]')];
  out.toggles = toggles.length;
  out.togglesClipped = toggles.filter(t => { const r = t.getBoundingClientRect(), c = t.closest('td').getBoundingClientRect(); return r.width < 1 || r.left < c.left - 0.5 || r.right > c.right + 0.5; }).length;
  out.togglesOk = toggles.length > 0 && out.togglesClipped === 0;
  // (5) the header row pins when the frame scrolls down
  if (checkStickyHeader) {
    scroller.scrollTop = scroller.scrollHeight;
    const b = visibleBox();
    const vertical = scroller.scrollTop > 0;
    const shown = head.filter(c => { const r = c.getBoundingClientRect(); return r.right > b.left + 2 && r.left < b.right - 2; });
    const off = shown.filter(c => Math.abs(c.getBoundingClientRect().top - b.top) > 1 || !uncovered(c)).map(c => c.textContent.trim());
    out.stickyHeader = { scrolledDown: Math.round(scroller.scrollTop), shown: shown.length, off };
    out.stickyHeaderOk = vertical && shown.length > 0 && off.length === 0;
    scroller.scrollTop = 0;
  }
  // (6) pinned columns at scrollLeft max
  scroller.scrollLeft = scroller.scrollWidth;
  {
    const b = visibleBox();
    const headBottom = table.tHead.getBoundingClientRect().bottom;
    const row = bodyRows.find(r => r.getBoundingClientRect().top >= headBottom - 1) || bodyRows[0];
    // An unbounded inline frame can sit below the window: bring the row on screen (page scroll only).
    const rr = row.getBoundingClientRect();
    if (rr.top < 0 || rr.bottom > window.innerHeight) window.scrollBy(0, rr.top - window.innerHeight / 2);
    const pins = [row.cells[0]];
    if (scroller.clientWidth >= 600) pins.push(row.cells[1]);
    let x = b.left;
    out.pinned = pins.map(c => { const r = c.getBoundingClientRect(); const ok = Math.abs(r.left - x) <= 1 && uncovered(c); x = r.right; return { left: Math.round(r.left), want: Math.round(b.left), width: Math.round(r.width), ok }; });
    // A table that fits its frame has nothing to pin: the check is then vacuous and says so.
    out.pinnedFits = scroller.scrollWidth <= scroller.clientWidth + 1;
    out.pinnedOk = out.pinnedFits || (scroller.scrollLeft > 0 && out.pinned.every(p => p.ok));
    out.pinnedShare = Math.round(out.pinned.reduce((n, p) => n + p.width, 0) / scroller.clientWidth * 100);
  }
  scroller.scrollLeft = 0;
  return out;
}

// Runs in the page: C2 — a control focused while it sits under the pinned header or columns is scrolled clear.
function focusClear({ region, expanded }) {
  const scroller = expanded ? document.querySelector('.table-expand-dialog-body') : document.querySelector(region);
  const table = scroller.querySelector('table');
  const names = [...table.tHead.rows[0].cells].map(c => c.textContent.trim());
  const rows = [...table.tBodies[0].rows].filter(r => r.cells.length > 1);
  const out = {};
  const headBox = () => table.tHead.getBoundingClientRect();
  const pinnedRight = () => { const r = rows[0].cells; const c = scroller.clientWidth >= 600 ? r[1] : r[0]; return c.getBoundingClientRect().right; };
  const scrollerTop = () => scroller.getBoundingClientRect().top + scroller.clientTop;
  // (a) vertical: a row under the header — focus its Session disclosure
  if (scroller.scrollHeight > scroller.clientHeight + 1) {
    const target = rows[12];
    scroller.scrollLeft = 0;
    scroller.scrollTop = 0;
    scroller.scrollTop = target.getBoundingClientRect().top - scrollerTop() - 2;
    const button = target.cells[0].querySelector('button');
    const before = Math.round(button.getBoundingClientRect().top - headBox().bottom);
    out.scrollTopSet = Math.round(scroller.scrollTop);
    button.focus();
    const r = button.getBoundingClientRect();
    out.vertical = { scrollTop: out.scrollTopSet, before, after: Math.round(r.top - headBox().bottom), ok: r.top >= headBox().bottom - 1 && document.activeElement === button };
  } else out.vertical = { skipped: 'frame does not scroll down' };
  // (b) sideways: a Models "+N" button (a middle column, so it can sit under the pinned columns)
  const mi = names.indexOf('Models');
  const row = rows.find(r => r.cells[mi] && r.cells[mi].querySelector('button'));
  scroller.scrollTop = 0;
  if (row) {
    const rr = row.getBoundingClientRect();
    if (rr.top < 0 || rr.bottom > window.innerHeight) window.scrollBy(0, rr.top - window.innerHeight / 2);
    const link = row.cells[mi].querySelector('button');
    scroller.scrollLeft = 0;
    const startLeft = link.getBoundingClientRect().left;
    // place the link's left edge just inside the scroller's left edge: under the pinned columns
    scroller.scrollLeft = startLeft - (scroller.getBoundingClientRect().left + scroller.clientLeft) - 4;
    const before = Math.round(link.getBoundingClientRect().left - pinnedRight());
    link.focus();
    const r = link.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    out.sideways = { before, after: Math.round(r.left - pinnedRight()), uncovered: !!hit && link.contains(hit), ok: r.left >= pinnedRight() - 1 && !!hit && link.contains(hit) };
  } else out.sideways = { skipped: 'no link' };
  scroller.scrollLeft = 0; scroller.scrollTop = 0;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  out.ok = out.vertical.ok !== false && out.sideways.ok !== false;
  return out;
}

// Runs in the page: colours as rgba numbers (a canvas resolves any CSS colour syntax), for the theme checks.
function themeColours({ region, expanded }) {
  const scroller = expanded ? document.querySelector('.table-expand-dialog-body') : document.querySelector(region);
  const table = scroller.querySelector('table');
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = c => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], Math.round(d[3] / 255 * 100) / 100]; };
  const alpha = c => { const m = /rgba?\(([^)]+)\)/.exec(c); if (!m) return rgba(c)[3]; const p = m[1].split(/[ ,\/]+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; };
  const effectiveBg = el => { for (let a = el; a; a = a.parentElement) { const b = getComputedStyle(a).backgroundColor; if (alpha(b) >= 0.999) return rgba(b); } return [255, 255, 255, 1]; };
  const out = { theme: document.documentElement.getAttribute('data-theme') };
  const heads = [...table.tHead.rows[0].cells];
  out.headerAlpha = Math.min(...heads.map(c => alpha(getComputedStyle(c).backgroundColor)));
  const rows = [...table.tBodies[0].rows].filter(r => r.cells.length > 1);
  out.pinnedAlpha = Math.min(...rows.slice(0, 5).flatMap(r => [r.cells[0], r.cells[1]]).map(c => alpha(getComputedStyle(c).backgroundColor)));
  const pairs = [];
  const text = (el, kind) => { if (el) pairs.push({ kind, fg: rgba(getComputedStyle(el).color), bg: effectiveBg(el) }); };
  text(table.querySelector('.model-chip-name'), 'chip-name');
  text(table.querySelector('.model-chip-effort'), 'chip-effort');
  text(table.querySelector('.model-chip-marker'), 'marker');
  text(table.querySelector('.overflow-list-toggle'), 'toggle');
  text(heads[0], 'header');
  text(document.querySelector('.session-glyph-legend-item'), 'legend');
  for (const state of ['active', 'idle', 'stale', 'finished']) {
    const icon = table.querySelector(`tbody .session-glyph--${state} svg`);
    if (icon) pairs.push({ kind: `icon-${state}`, icon: true, fg: rgba(getComputedStyle(icon).color), bg: effectiveBg(icon.parentElement) });
  }
  const icon = table.querySelector('tbody .session-glyph--product svg');
  if (icon) pairs.push({ kind: 'icon-product', icon: true, fg: rgba(getComputedStyle(icon).color), bg: effectiveBg(icon.parentElement) });
  out.pairs = pairs;
  return out;
}

const ratio = (fg, bg) => {
  // fg may be translucent: blend it over bg first
  const a = fg[3];
  const mix = [0, 1, 2].map(i => fg[i] * a + bg[i] * (1 - a));
  const l = ([r, g, b]) => luminance({ r, g, b });
  const la = l(mix), lb = l(bg);
  return Math.round((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05) * 100) / 100;
};

async function newDesktopPage(browser, vp) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  await context.addInitScript(origin => { localStorage.setItem('relayhall_session_active:' + origin, '1'); }, ORIGIN);
  const page = await context.newPage();
  await serve(page, new Set());
  return { context, page };
}

async function expandTable(page, frameSelector) {
  await page.locator(frameSelector).locator('xpath=ancestor::div[contains(@class,"scroll-table")][1]').locator('.scroll-table-expand').first().click();
  await page.waitForSelector('.table-expand-dialog-body table', { timeout: 5000 });
  await page.waitForTimeout(300);
}

async function runSessionsTable(browser) {
  const out = [];
  for (const vp of WIDE_VIEWPORTS) {
    const { context, page } = await newDesktopPage(browser, vp);
    const item = { route: 'sessions-table', viewport: vp.label, views: {} };
    out.push(item);
    try {
      await page.goto(ORIGIN + BASE.replace(/\/$/, '') + '/action-center?tab=sessions');
      await page.waitForSelector(`${SESSIONS_REGION} table`, { timeout: 15000 });
      await page.waitForTimeout(900);
      for (const view of ['inline', 'expanded']) {
        const expanded = view === 'expanded';
        if (expanded) await expandTable(page, SESSIONS_REGION);
        const arg = { region: SESSIONS_REGION, expanded };
        const g = await page.evaluate(sessionsGeometry, arg);
        const body = await page.evaluate(measure);
        const v = { geometry: g, bodyOverflow: body.scrollWidth > body.clientWidth || body.shellWide.length > 0, shellWide: body.shellWide, offenders: body.offenders.slice(0, 2) };
        item.views[view] = v;
        // The inline header pins only in a bounded frame (>= 900 per the design); the dialog always.
        const checkStickyHeader = expanded || vp.width >= 900;
        Object.assign(v, await page.evaluate(sessionsChecks, { ...arg, atRest: AT_REST, modelsMax: MODELS_MAX, linkedMax: LINKED_MAX,
          checkRestHeaders: vp.width === 1280, checkStickyHeader }));
        v.focus = await page.evaluate(focusClear, arg).catch(error => ({ ok: false, error: String(error.message || error).split('\n')[0] }));
        // (7) unfold the 34-Task row with a real click
        const scope = expanded ? page.locator('.table-expand-dialog-body') : page.locator(SESSIONS_REGION);
        const plus = scope.getByRole('button', { name: 'Show all 34 linked Tasks' });
        if (await plus.count() === 1) {
          await plus.scrollIntoViewIfNeeded();
          await plus.click();
          await page.waitForTimeout(150);
          v.unfold = await scope.getByRole('button', { name: 'Show fewer linked Tasks' }).evaluate(btn => {
            const cell = btn.closest('td'); const r = cell.getBoundingClientRect();
            const tops = new Set([...cell.querySelectorAll('li')].map(li => Math.round(li.getBoundingClientRect().top)));
            return { expanded: btn.getAttribute('aria-expanded'), lines: tops.size, width: Math.round(r.width * 10) / 10, links: cell.querySelectorAll('a').length };
          });
          v.unfold.ok = v.unfold.expanded === 'true' && v.unfold.lines > 1 && v.unfold.width <= LINKED_MAX + 0.5 && v.unfold.links === 34;
          if (shots) await page.screenshot({ path: path.join(outDir, `sessions-table-${BROWSER}-${vp.label}-${view}-unfolded.png`) });
          await scope.getByRole('button', { name: 'Show fewer linked Tasks' }).click();
        } else v.unfold = { ok: false, error: '"+31" button not found' };
        // (8) three themes (at 1280: header/pinned opacity, chip and icon contrast)
        if (vp.width === 1280) {
          v.themes = [];
          for (const theme of THEMES) {
            await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
            await page.waitForTimeout(250);
            const c = await page.evaluate(themeColours, arg);
            const pairs = c.pairs.map(p => ({ kind: p.kind, ratio: ratio(p.fg, p.bg), need: p.icon ? 3 : 4.5 }));
            const low = pairs.filter(p => p.ratio < p.need);
            v.themes.push({ theme, applied: c.theme, headerAlpha: c.headerAlpha, pinnedAlpha: c.pinnedAlpha, pairs, low,
              ok: c.theme === theme && c.headerAlpha === 1 && c.pinnedAlpha === 1 && pairs.length >= 8 && low.length === 0 });
            if (shots) await page.screenshot({ path: path.join(outDir, `sessions-table-${BROWSER}-${vp.label}-${view}-${theme}.png`) });
          }
          await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
        }
        if (shots) await page.screenshot({ path: path.join(outDir, `sessions-table-${BROWSER}-${vp.label}-${view}.png`) });
        // (7, last) Escape is not consumed by the cell: with the unfold button focused, the dialog still closes.
        if (expanded) {
          const unfold = page.locator('.table-expand-dialog-body').getByRole('button', { name: 'Show all 34 linked Tasks' });
          if (await unfold.count() === 1) await unfold.focus();
          await page.keyboard.press('Escape');
          await page.waitForTimeout(200);
          v.escapeCloses = (await page.locator('.table-expand-dialog').count()) === 0;
        }
        v.ok = !v.bodyOverflow && v.frameInViewport && v.cellsBounded && (v.restOk !== false) && (v.stickyHeaderOk !== false) &&
          v.pinnedOk && v.unfold.ok && v.focus.ok && v.legendOk && v.rowHeaderOk && v.togglesOk &&
          (!v.themes || v.themes.every(t => t.ok)) && (!expanded || v.escapeCloses);
      }
    } catch (error) { item.error = String(error.message || error).split('\n')[0]; }
    await context.close();
    item.ok = !item.error && Object.values(item.views).length === 2 && Object.values(item.views).every(v => v.ok);
  }
  return out;
}

// Verifier C6: the full-screen header pins on tables that do not opt in; their inline view is unchanged.
const WIDE_TABLES = [
  { id: 'stats-model-usage', path: '/stats', frame: '[aria-label="Reported model usage (table)"]' },
  { id: 'report-markdown', path: '/reports/r1', frame: '.report-markdown .scroll-table-viewport' },
];

function inlineSignature(frameSelector) {
  const frame = document.querySelector(frameSelector);
  const table = frame && frame.querySelector('table');
  if (!table) return { missing: true };
  const th = table.querySelector('thead th');
  const cs = getComputedStyle(th);
  const r = table.getBoundingClientRect();
  return { position: cs.position, top: cs.top, background: cs.backgroundColor, shadow: cs.boxShadow, zIndex: cs.zIndex,
    tableWidth: Math.round(r.width), tableHeight: Math.round(r.height), frameHeight: Math.round(frame.getBoundingClientRect().height) };
}

function dialogHeader() {
  const body = document.querySelector('.table-expand-dialog-body');
  const table = body.querySelector('table');
  body.scrollTop = body.scrollHeight;
  const b = body.getBoundingClientRect(); const top = b.top + body.clientTop;
  const heads = [...table.tHead.rows[0].cells].filter(c => { const r = c.getBoundingClientRect(); return r.right > b.left + 2 && r.left < b.right - 2; });
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const a = c => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); return Math.round(ctx.getImageData(0, 0, 1, 1).data[3] / 255 * 100) / 100; };
  const right = b.left + body.clientLeft + body.clientWidth;
  const off = heads.filter(c => { const r = c.getBoundingClientRect(); const l = Math.max(r.left, b.left), rr = Math.min(r.right, right);
    const hit = rr - l < 1 ? null : document.elementFromPoint((l + rr) / 2, r.top + r.height / 2);
    return Math.abs(r.top - top) > 1 || !(hit && (hit === c || c.contains(hit))); }).map(c => c.textContent.trim());
  return { scrolled: Math.round(body.scrollTop), shown: heads.length, off, alpha: Math.min(...heads.map(c => a(getComputedStyle(c).backgroundColor))),
    theme: document.documentElement.getAttribute('data-theme') };
}

async function runWideTables(browser) {
  const out = [];
  for (const spec of WIDE_TABLES) {
    for (const vp of [WIDE_VIEWPORTS[0], WIDE_VIEWPORTS[2]]) {
      const { context, page } = await newDesktopPage(browser, vp);
      const item = { route: 'wide-tables', table: spec.id, viewport: vp.label, themes: [] };
      out.push(item);
      try {
        await page.goto(ORIGIN + BASE.replace(/\/$/, '') + spec.path);
        await page.waitForSelector(`${spec.frame} table`, { timeout: 15000 });
        await page.waitForTimeout(700);
        item.inline = await page.evaluate(inlineSignature, spec.frame);
        await expandTable(page, spec.frame);
        for (const theme of THEMES) {
          await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
          await page.waitForTimeout(200);
          const h = await page.evaluate(dialogHeader);
          h.ok = h.theme === theme && h.scrolled > 0 && h.shown > 0 && h.off.length === 0 && h.alpha === 1;
          item.themes.push(h);
          if (shots) await page.screenshot({ path: path.join(outDir, `wide-${spec.id}-${BROWSER}-${vp.label}-expanded-${theme}.png`) });
        }
      } catch (error) { item.error = String(error.message || error).split('\n')[0]; }
      await context.close();
      item.ok = !item.error && item.themes.length === 3 && item.themes.every(t => t.ok);
    }
  }
  return out;
}

function reportSessions(r) {
  const v = r.views || {};
  const part = (name, x) => !x ? `${name}=MISSING` : `${name}[${x.ok ? 'ok' : 'FAIL'} body=${x.bodyOverflow ? 'OVERFLOW(' + x.shellWide.map(w => `${w.el}:${w.scrollWidth}/${w.clientWidth}`).join(',') + ' widest=' + x.offenders.map(o => o.el + '@' + o.right).join('|') + ')' : 'ok'} frame=${x.geometry && x.geometry.clientWidth}x${x.geometry && x.geometry.clientHeight}` +
    ` models<=${x.modelsMax} linked<=${x.linkedMax}${x.cellsBounded ? '' : ' CELLS-UNBOUNDED'}` +
    (x.restOutside ? ` rest=${x.restOk ? 'in-view' : 'OUT:' + x.restOutside.join('|')} cols=${x.geometry.widths.join('+')}` : '') +
    (x.stickyHeader ? ` header=${x.stickyHeaderOk ? 'pinned' : 'NOT-PINNED(' + x.stickyHeader.scrolledDown + ' off=' + x.stickyHeader.off.slice(0, 3).join('|') + ')'}` : '') +
    ` pins=${x.pinnedFits ? 'n/a(table fits) ' : ''}${x.pinned ? x.pinned.map(p => (p.ok ? 'ok' : 'OFF') + p.width).join('+') : '?'}(${x.pinnedShare}%)${x.pinnedOk ? '' : ' PINS-FAIL'}` +
    ` unfold=${x.unfold && x.unfold.ok ? 'ok' : 'FAIL'}${x.unfold && x.unfold.lines !== undefined ? `(${x.unfold.lines}l ${x.unfold.width}px ${x.unfold.links})` : ''}` +
    ` focus=${x.focus && x.focus.ok ? 'clear' : 'UNDER:' + JSON.stringify(x.focus)}` +
    ` key=${x.legendOk ? 'ok' : 'MISSING'} rowhead=${x.rowHeaderOk ? 'cell' : 'HEADER-LOOK(' + JSON.stringify(x.rowHeader) + ')'} plusN=${x.togglesOk ? x.toggles + ' in-cell' : 'FAIL(' + x.toggles + '/' + x.togglesClipped + ')'}` +
    (x.escapeCloses !== undefined ? ` escape=${x.escapeCloses ? 'closes' : 'KEPT-OPEN'}` : '') +
    (x.themes ? ` themes[${x.themes.map(t => `${t.theme}:${t.ok ? 'ok' : 'FAIL'} hdrA=${t.headerAlpha} pinA=${t.pinnedAlpha} min=${Math.min(...t.pairs.map(p => p.ratio))}${t.low.length ? ' LOW:' + t.low.map(p => p.kind + '=' + p.ratio).join(',') : ''}`).join(' ')}]` : '') + ']';
  return `${r.pass ? 'ok  ' : 'FAIL'} sessions-table ${BROWSER} ${r.viewport}px nav-left=${v.inline && v.inline.geometry ? v.inline.geometry.mainLeft : '?'}` + (r.error ? `  error=${r.error}` : `  ${part('inline', v.inline)}  ${part('expanded', v.expanded)}`);
}

// E1418 (card 08e36f18): the Task page action row at real widths. See the header comment (--task-header).
// 1488 = her capture: about 1860 device pixels at a 125 % display scale, side navigation open (E1418);
// 1600 = a wide-but-full width between 1440 and 1860, side navigation open; 1860 = the same pixels at 100 %.
const HEADER_WIDTHS = [320, 375, 390, 639, 640, 767, 768, 900, 1024, 1279, 1280, 1440, 1488, 1600, 1860, 1920, 2560];
const HEADER_IDS = { todo: '00000000-0000-4000-8000-0000000000c1', review: '00000000-0000-4000-8000-0000000000c2',
  working: '00000000-0000-4000-8000-0000000000c3' };
const HEADER_TITLE = 'Stats and Analytics v2: per-account and per-group views for admins, comparison, and whole-platform work metrics (design first)';
const P_WORKER = { id: '00000000-0000-4000-8000-0000000000d1', handle: 'example-worker', displayName: 'Example worker connector',
  kind: 'service', role: 'member', status: 'active' };
const P_SHEPHERD = { id: '00000000-0000-4000-8000-0000000000d2', handle: 'example-shepherd', displayName: 'Example shepherd',
  kind: 'account', role: 'member', status: 'active' };
const P_VERIFIER = { id: '00000000-0000-4000-8000-0000000000d3', handle: 'example-verifier', displayName: 'Example verifier',
  kind: 'account', role: 'member', status: 'active' };
const HEADER_VARIANTS = [
  { id: 'task-header', variant: 'todo', chip: 'Not claimed', popover: true },
  { id: 'task-header-review', variant: 'review', chip: 'In review' },
  { id: 'task-header-working', variant: 'working', chip: 'Working' },
  { id: 'task-header-expanded', variant: 'todo', chip: 'Not claimed', expand: true },
];

function headerTask(variant) {
  const base = { id: HEADER_IDS[variant], title: HEADER_TITLE, description: 'Body', priority: 'normal', autoStart: false,
    createdAt: iso(864e5), updatedAt: iso(3600e3), created_at: iso(864e5), updated_at: iso(3600e3), subtasks: [], tags: [],
    references: [], project: 'RelayHall', runAttemptCount: 0, maxRunRetries: 3, shepherdPrincipalId: P_SHEPHERD.id,
    verifierPrincipalId: P_VERIFIER.id, ownerPrincipalId: null, assigneePrincipalId: null,
    // E1428: an editable Success criteria field beside Definition of done
    successCriteria: ['The action row stays on one line at every width'], successCriteriaAccess: { allowed: true },
    definitionOfDone: ['Owner look at her width'] };
  // Her card (E1418): To Do, nobody assigned, Arm allowed, Claim refused until armed; the Shepherd notice is the second.
  if (variant === 'todo') return { ...base, status: 'todo', lifecycleAccess: { arm: { allowed: true }, park: { allowed: true }, claim: { allowed: false, reason: 'TASK_NOT_ARMED' } } };
  const assigned = { ...base, assigneePrincipalId: P_WORKER.id, ownerPrincipalId: P_WORKER.id,
    lifecycleAccess: { arm: { allowed: true }, park: { allowed: true }, claim: { allowed: false, reason: 'TASK_ALREADY_ASSIGNED' } } };
  return variant === 'review' ? { ...assigned, status: 'review' } : { ...assigned, status: 'in-progress', autoStart: true };
}

const zeroTotals = { wallClockMs: 0, sessionRunMs: 0, allTokens: null, allTokensUnknownConvention: null, models: [], efforts: [], cost: [] };
function headerApi(method, url) {
  const p = url.pathname;
  const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
  const variantOf = id => Object.keys(HEADER_IDS).find(k => HEADER_IDS[k] === id.toLowerCase());
  const envelope = rows => ({ success: true, observedAt: new Date().toISOString(), staleAfterMs: 540000, ...rows });
  const ok = body => ({ status: 200, body, stubbed: false });
  // Her case: an active MCP write by the Connector that filed the card, on a card nobody works.
  if (p === '/api/tasks/agent-writes') {
    return ok(envelope({ writes: ids.map(id => ({ taskId: id, state: 'active', at: ago(3 * 60e3),
      by: { kind: 'connector', label: variantOf(id) === 'working' ? P_WORKER.displayName : 'Example dispatcher connector' } })) }));
  }
  if (p === '/api/tasks/activity') {
    return ok(envelope({ activity: ids.map(id => (variantOf(id) === 'working'
      ? { taskId: id, state: 'active', kind: 'heartbeat', receivedAt: ago(60e3) }
      : { taskId: id, state: 'unknown', kind: null, receivedAt: null })) }));
  }
  if (p === '/api/tasks/session-activity') {
    return ok(envelope({ activity: ids.map(id => (variantOf(id) === 'working'
      ? { taskId: id, activeCount: 1, idleCount: 0, staleCount: 0, finishedCount: 0, state: 'active', needsAttention: false, truncated: false,
        totals: { ...zeroTotals, wallClockMs: 600000, sessionRunMs: 600000, allTokens: 120000 },
        sessions: [{ sessionRef: 'example-session-1', connectorId: P_WORKER.id, sourceProduct: 'claude-code', state: 'active',
          by: { kind: 'connector', label: P_WORKER.displayName }, agentRole: 'implementer', linkSource: 'mcp_write', startedAt: ago(600e3),
          lastSeenAt: ago(30e3), lastWriteAt: ago(60e3), durationMs: 570000, models: [], efforts: [], allTokens: 120000,
          allTokensUnknownConvention: null, cost: [] }] }
      : { taskId: id, activeCount: 0, idleCount: 0, staleCount: 0, finishedCount: 0, state: 'none', needsAttention: false, truncated: false,
        totals: zeroTotals, sessions: [] })) }));
  }
  const variant = Object.keys(HEADER_IDS).find(k => p === `/api/tasks/${HEADER_IDS[k]}`);
  if (variant) return ok({ success: true, task: headerTask(variant) });
  if (p.startsWith('/api/tasks/')) return { status: 200, body: { success: true, ...emptyLists }, stubbed: true };
  if (p === '/api/principals') return ok({ success: true, principals: [PRINCIPAL, P_WORKER, P_SHEPHERD, P_VERIFIER] });
  return api(method, p);
}

async function serveHeader(page, stubbed) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const p = url.pathname;
    if (p.startsWith('/api/')) {
      const { status, body, stubbed: isStub } = headerApi(route.request().method(), url);
      if (isStub) stubbed.add(p);
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (p.startsWith('/socket.io')) return route.abort();
    const file = p.startsWith(BASE) ? p.slice(BASE.length) : '';
    let full = path.join(dist, file);
    if (!file || !fs.existsSync(full) || fs.statSync(full).isDirectory()) full = path.join(dist, 'index.html');
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(full)] || 'application/octet-stream', body: fs.readFileSync(full) });
  });
}

// Runs in the page: the row's fold, its content width, the minimality proof, the chip word, ids and the ruler.
function headerState() {
  const row = document.querySelector('.task-detail-page-header-controls');
  if (!row) return { missing: true };
  const inRuler = el => !!el.closest('.task-header-fold-ruler');
  const chip = [...row.querySelectorAll('.task-header-activity-trigger')].find(el => !inRuler(el));
  const chipLabel = chip ? (chip.querySelector('.task-header-activity-label') || chip).textContent.replace(/\s+/g, ' ').trim() : null;
  const idCounts = {};
  for (const el of document.querySelectorAll('[id]')) idCounts[el.id] = (idCounts[el.id] || 0) + 1;
  const duplicateIds = Object.entries(idCounts).filter(([, n]) => n > 1).map(([id, n]) => `${id}x${n}`);
  const ruler = row.querySelector('.task-header-fold-ruler');
  const rulerReport = ruler ? {
    ariaHidden: ruler.getAttribute('aria-hidden'), inert: ruler.hasAttribute('inert'), visibility: getComputedStyle(ruler).visibility,
    ids: ruler.querySelectorAll('[id]').length + (ruler.id ? 1 : 0), testIds: ruler.querySelectorAll('[data-testid]').length,
    focusable: ruler.querySelectorAll('a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea, [tabindex]:not([tabindex="-1"]), [contenteditable]').length,
    ariaRefs: ruler.querySelectorAll('[aria-describedby], [aria-controls], [aria-labelledby], label[for]').length,
  } : null;
  if (rulerReport) rulerReport.ok = rulerReport.ariaHidden === 'true' && rulerReport.inert && rulerReport.visibility === 'hidden' &&
    rulerReport.ids === 0 && rulerReport.testIds === 0 && rulerReport.focusable === 0 && rulerReport.ariaRefs === 0;
  // The row's content width: its flow children (clusters, or their children where a cluster is display: contents).
  const cs = getComputedStyle(row);
  const colGap = parseFloat(cs.columnGap) || 0;
  const flow = [];
  const walk = parent => {
    for (const c of parent.children) {
      const s = getComputedStyle(c);
      if (s.display === 'contents') { walk(c); continue; }
      if (s.display === 'none' || s.position === 'absolute' || s.position === 'fixed') continue;
      flow.push(c);
    }
  };
  walk(row);
  const content = flow.reduce((n, c) => n + c.getBoundingClientRect().width, 0) + colGap * Math.max(0, flow.length - 1);
  const available = row.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const fold = row.getAttribute('data-header-fold');
  const last = row.getAttribute('data-header-fold-last');
  let saving = null;
  if (ruler && last) {
    const [key, form] = last.split(':');
    const w = (k, f) => { const el = ruler.querySelector(`[data-fold-key="${k}"][data-fold-form="${f}"]`); return el ? el.getBoundingClientRect().width : NaN; };
    const gap = parseFloat(row.getAttribute('data-header-fold-gap') || 'NaN');
    if (key === 'labels') {
      // the Status and Priority prefixes: each one's own width plus the label's gap before its select
      saving = [...row.querySelectorAll('label.task-detail-labeled-control')].filter(l => !inRuler(l))
        .reduce((n, l, i) => n + w(i === 0 ? 'status-prefix' : 'priority-prefix', 'full') + (parseFloat(getComputedStyle(l).columnGap) || 0), 0);
    } else saving = form === 'menu' ? w(key, 'icon') + gap : w(key, 'full') - w(key, 'icon');
  }
  const slack = available - content;
  // A row that scrolls (the last resort) must have nothing left to fold: no control that can move into the menu is
  // still in the row, and every never-menu control is in its smallest form.
  const liveIn = sel => [...row.querySelectorAll(sel)].filter(el => !inRuler(el));
  const exhausted = liveIn('.element-context-trigger, a.open-in-access-map-link, button[aria-label="Share"], button[aria-label="Copy link"], ' +
      'button.task-detail-timeline-toggle, button[aria-label="Re-arm"], button[aria-label="Mark Stuck"], button[aria-label="Return with feedback"]').length === 0 &&
    liveIn('button[aria-label="Arm"], button[aria-label="Park"], button[aria-label="Claim Task"]').every(el => el.classList.contains('task-header-btn--icon-only')) &&
    liveIn('.task-detail-notices-trigger').every(el => el.classList.contains('task-header-btn--icon-only')) &&
    liveIn('.task-header-activity-trigger').every(el => el.classList.contains('task-header-activity-trigger--dot')) &&
    liveIn('label.task-detail-labeled-control').every(el => el.classList.contains('task-detail-labeled-control--bare'));
  const minimal = fold === null ? null : slack < -0.5 ? exhausted : fold === '0' ? true : (Number.isFinite(saving) && slack < saving);
  return { fold, last, available: Math.round(available * 10) / 10, content: Math.round(content * 10) / 10, slack: Math.round(slack * 10) / 10,
    saving: saving === null ? null : Math.round(saving * 10) / 10, minimal, exhausted, chipLabel, duplicateIds, ruler: rulerReport,
    rowScrolls: row.scrollWidth > row.clientWidth + 1, rowOverflowX: cs.overflowX };
}

// Runs in the page: which of the named actions sit in the row, visible and uncovered.
function headerReachInRow(names) {
  const row = document.querySelector('.task-detail-page-header-controls');
  const rb = row.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const nameOf = el => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
  const live = [...row.querySelectorAll('button, a[href], select')].filter(el => {
    const aside = el.closest('.task-header-fold-ruler, [role=menu], [role=region]');
    return !aside || !row.contains(aside);
  });
  return names.map(n => {
    const re = new RegExp(n.pattern);
    const el = n.selector ? live.find(c => c.matches(n.selector)) : live.find(c => re.test(nameOf(c)));
    if (!el) return { name: n.name, inRow: false, found: false };
    const look = () => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const visible = r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      const inView = r.left >= -0.5 && r.right <= vw + 0.5 && r.left >= rb.left - 1 && r.right <= rb.right + 1;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const uncovered = !!hit && (el.contains(hit) || (!!el.closest('label') && el.closest('label').contains(hit)));
      return { visible, inView, uncovered, ok: visible && inView && uncovered };
    };
    row.scrollLeft = 0;
    const atRest = look();
    // A row in its last-resort scroll mode (E464): the control is reachable once the row is scrolled to it
    // (scrolled, not focused: a disabled control takes no focus and is still a control the reader must see).
    let viaScroll = false;
    if (!atRest.ok && row.scrollWidth > row.clientWidth + 1) {
      for (let x = 0; x <= row.scrollWidth - row.clientWidth + 8 && !viaScroll; x += 8) {
        row.scrollLeft = x;
        viaScroll = look().ok;
      }
      row.scrollLeft = 0;
    }
    return { name: n.name, found: true, inRow: atRest.ok || viaScroll, atRest: atRest.ok, viaScroll, ...atRest };
  });
}

// E1428 (card 4af96352): the Success criteria frame is as wide as its sibling fields (Definition of done). Runs in the page.
function criteriaWidthState() {
  const frameOf = label => { const b = document.querySelector(`button[aria-label="Edit ${label}"]`); return b ? b.closest('.editable-frame') : null; };
  const crit = frameOf('success criteria'), dod = frameOf('Definition of done'), notes = frameOf('Notes');
  if (!crit || !dod) return { missing: true, crit: !!crit, dod: !!dod, ok: false };
  const w = el => Math.round(el.getBoundingClientRect().width * 10) / 10;
  return { criteria: w(crit), definitionOfDone: w(dod), notes: notes ? w(notes) : null, ok: Math.abs(w(crit) - w(dod)) <= 1 };
}

// Runs in the page: the heading's Copy Task ID button is on screen.
function headerCopyIdVisible() {
  const el = document.querySelector('.task-detail-page-header button.task-detail-id');
  if (!el) return false;
  const r = el.getBoundingClientRect(), s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
}

// Runs in the page: the chip popover's lines stay inside its box (finding C).
function headerPopoverState() {
  const pop = document.getElementById('task-header-activity-popover');
  if (!pop) return { open: false };
  const pr = pop.getBoundingClientRect(), cs = getComputedStyle(pop);
  const vw = document.documentElement.clientWidth;
  const inner = { left: pr.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft) - 0.5,
    right: pr.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight) + 0.5 };
  const all = [...pop.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.classList.contains('sr-only'); });
  const outside = all.filter(el => { const r = el.getBoundingClientRect(); return r.right > inner.right || r.left < inner.left; })
    .map(el => el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + ':' + el.textContent.trim().slice(0, 30));
  const spilling = all.filter(el => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible')
    .map(el => el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + ':' + el.scrollWidth + '/' + el.clientWidth);
  const text = pop.innerText.replace(/\s+/g, ' ').trim();
  const hit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + Math.min(pr.height / 2, 12));
  const uncovered = !!hit && pop.contains(hit);
  return { open: true, width: Math.round(pr.width), inViewport: pr.left >= -0.5 && pr.right <= vw + 0.5, uncovered, outside, spilling, text,
    ok: pr.left >= -0.5 && pr.right <= vw + 0.5 && uncovered && outside.length === 0 && spilling.length === 0 };
}

async function headerMenuItems(page) {
  const more = page.locator('.task-detail-page-header-controls button[aria-label="More Task actions"]').first();
  if (!(await more.count())) return { opened: false, items: [] };
  await more.click();
  await page.waitForTimeout(250);
  const items = await page.evaluate(() => [...document.querySelectorAll('.task-detail-page-header [role=menu] [role=menuitem]')]
    .map(el => el.textContent.replace(/\s+/g, ' ').trim()));
  // the menu is on screen and the topmost box at each item's centre (nothing clips or covers it)
  const box = await page.evaluate(() => {
    const m = document.querySelector('.task-detail-page-header [role=menu]');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    const covered = [...m.querySelectorAll('[role=menuitem]')].filter(i => { const b = i.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !(hit && m.contains(hit)); }).length;
    return { left: Math.round(r.left), right: Math.round(r.right), vw: document.documentElement.clientWidth, covered };
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  const focusBack = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('aria-label') === 'More Task actions');
  return { opened: true, items, box, inViewport: !!box && box.left >= 0 && box.right <= box.vw + 0.5 && box.covered === 0, focusBack };
}

async function runTaskHeaderCensus() {
  const engine = browserName === 'firefox' ? firefox : chromium;
  const browser = await engine.launch(browserName === 'chromium' ? { args: ['--no-sandbox'] } : {});
  const widths = flag('widths') ? flag('widths').split(',').map(Number).filter(Boolean) : HEADER_WIDTHS;
  const liveOrigin = flag('live-origin');
  const liveBase = flag('live-base') || '/dashboard/';
  const liveTasks = Object.fromEntries(flag('tasks').split(',').filter(Boolean).map(pair => pair.split(':')));
  const variants = HEADER_VARIANTS.filter(v => (only.size === 0 || only.has(v.id)) && (!liveOrigin || liveTasks[v.variant]));
  const out = [];
  const stubbedHeader = new Set();
  let fails = 0;
  try {
    for (const v of variants) {
      for (const width of widths) {
        // A column expands only where the three columns stand side by side (1280 px and wider).
        if (v.expand && width < 1280) continue;
        const context = await browser.newContext({ viewport: { width, height: 1000 }, ...(liveOrigin ? { storageState: flag('storage') } : {}) });
        if (!liveOrigin) await context.addInitScript(origin => { localStorage.setItem('relayhall_session_active:' + origin, '1'); }, ORIGIN);
        const page = await context.newPage();
        if (!liveOrigin) await serveHeader(page, stubbedHeader);
        const r = { route: v.id, browser: browserName, width };
        try {
          await page.goto(liveOrigin
            ? liveOrigin + liveBase.replace(/\/$/, '') + `/tasks/${liveTasks[v.variant]}`
            : ORIGIN + BASE.replace(/\/$/, '') + `/tasks/${HEADER_IDS[v.variant]}`);
          await page.waitForSelector('.task-detail-page-header-controls', { timeout: 15000 });
          await page.evaluate(() => document.fonts && document.fonts.ready);
          await page.waitForTimeout(1200);
          if (v.expand) {
            await page.locator('button[aria-label="Expand Work to full width"]').first().click();
            await page.waitForTimeout(400);
          }
          r.sidebar = await page.evaluate(() => { const s = document.querySelector('.sidebar'); if (!s) return null; const b = s.getBoundingClientRect(); return { x: Math.round(b.x), width: Math.round(b.width), open: b.x >= 0 && b.right > 0 }; });
          r.toolbar = await page.evaluate(measureToolbar, '.task-detail-page-header-controls');
          await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
          r.state = await page.evaluate(headerState);
          const pm = await page.evaluate(measure);
          r.pageScroll = pm.scrollWidth > pm.clientWidth || pm.shellWide.length > 0;
          // Every action: in the row, or a menuitem. Timeline is an action below 1280 px only (above it the column is on screen).
          const names = [
            { name: 'Status', pattern: '^Status$', selector: 'select[aria-label="Status"]' },
            { name: 'Priority', pattern: '^Priority$', selector: 'select[aria-label="Priority"]' },
            { name: 'chip', pattern: '.', selector: 'button.task-header-activity-trigger' },
            { name: 'Arm', pattern: '^(Arm|Park)$' }, { name: 'Claim Task', pattern: '^Claim Task$' },
            { name: 'notices', pattern: 'notices?$' },
            ...(v.variant === 'todo' ? [{ name: 'Re-arm', pattern: '^Re-arm$' }] : []),
            ...(v.variant === 'review' ? [{ name: 'Return with feedback', pattern: '^Return with feedback$' }, { name: 'Mark Stuck', pattern: '^Mark Stuck$' }] : []),
            ...(width < 1280 ? [{ name: 'Go to Timeline', pattern: '^Go to Timeline$' }] : []),
            { name: 'Copy link', pattern: '^Copy link$' }, { name: 'Share', pattern: '^Share$' },
            { name: 'Open in Access map', pattern: '^Open in Access map$' }, { name: 'View context', pattern: '^View context$' },
            { name: 'More Task actions', pattern: '^More Task actions$' },
          ];
          r.inRow = await page.evaluate(headerReachInRow, names);
          r.criteria = await page.evaluate(criteriaWidthState);
          r.copyIdHeading = await page.evaluate(headerCopyIdVisible);
          r.menu = await headerMenuItems(page);
          // Option A (V-172): below 768 px Arm and Claim Task may be menu items; above it they never are.
          const neverMenu = ['Status', 'Priority', 'chip', ...(width < 768 ? [] : ['Arm', 'Claim Task']), 'notices', 'More Task actions'];
          r.scrolledTo = r.inRow.filter(x => x.viaScroll).map(x => x.name);
          r.unreachable = r.inRow.filter(x => !x.inRow).map(x => x.name)
            .filter(n => neverMenu.includes(n) || !r.menu.items.some(item => item === n || item.startsWith(n) ||
              new RegExp((names.find(x => x.name === n) || {}).pattern || '^$').test(item)));
          if (!r.copyIdHeading && !r.menu.items.some(item => item.startsWith('Copy Task ID'))) r.unreachable.push('Copy Task ID');
          if (v.popover) {
            await page.locator('.task-detail-page-header-controls button.task-header-activity-trigger').first().click();
            await page.waitForTimeout(300);
            r.popover = await page.evaluate(headerPopoverState);
            if (shots) await page.screenshot({ path: path.join(outDir, `${v.id}-${browserName}-${width}-popover.png`) });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(150);
          }
          if (shots) await page.screenshot({ path: path.join(outDir, `${v.id}-${browserName}-${width}-fold${r.state.fold ?? 'none'}.png`) });
          if (themeShots) {
            r.themes = [];
            for (const theme of THEMES) {
              // At rest: a fresh load (nothing hovered, focused, open or scrolled), then the theme.
              await page.mouse.move(0, 0);
              await page.reload();
              await page.waitForSelector('.task-detail-page-header-controls', { timeout: 15000 });
              await page.evaluate(() => document.fonts && document.fonts.ready);
              await page.waitForTimeout(900);
              await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
              await page.waitForTimeout(500);
              const tb = await page.evaluate(measureToolbar, '.task-detail-page-header-controls');
              await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
              // the measure focused every control (a focused chip opens its popover); let the blur close it
              await page.mouse.move(0, 999);
              await page.waitForTimeout(500);
              const st = await page.evaluate(headerState);
              // the same one-row verdict as the main read (its own scroll-reach replaces the E464 focus-reach)
              const item = { theme, oneRow: tb.oneRow && tb.scrolls && tb.endReachable && tb.controls > 0, fold: st.fold, minimal: st.minimal };
              await page.screenshot({ path: path.join(outDir, `${v.variant}-${theme}-${width}-fold${st.fold ?? 'none'}.png`) });
              if (v.popover) {
                await page.locator('.task-detail-page-header-controls button.task-header-activity-trigger').first().click();
                await page.waitForTimeout(300);
                item.popover = await page.evaluate(headerPopoverState);
                await page.screenshot({ path: path.join(outDir, `${v.variant}-${theme}-${width}-fold${st.fold ?? 'none'}-popover.png`) });
                await page.keyboard.press('Escape');
                await page.waitForTimeout(150);
              }
              // Option A captures: the More menu open, so the folded Arm and Claim Task are seen where they went.
              if (args.includes('--menu-shots')) {
                await page.locator('.task-detail-page-header-controls button[aria-label="More Task actions"]').first().click();
                await page.waitForTimeout(300);
                await page.screenshot({ path: path.join(outDir, `${v.variant}-${theme}-${width}-fold${st.fold ?? 'none'}-menu.png`) });
                await page.keyboard.press('Escape');
                await page.waitForTimeout(150);
              }
              item.ok = item.oneRow && item.minimal !== false && (!item.popover || item.popover.ok);
              r.themes.push(item);
            }
          }
        } catch (error) {
          r.error = String(error.message || error).split('\n')[0];
        }
        await context.close();
        const st = r.state || {};
        // The E464 measure's own focus-reach is replaced by the scroll-reach above (a disabled Claim takes no focus).
        r.layoutOk = !r.error && !!r.toolbar && r.toolbar.oneRow && r.toolbar.scrolls && r.toolbar.endReachable && r.toolbar.controls > 0 &&
          !r.pageScroll && (r.unreachable || []).length === 0 &&
          (!r.menu || !r.menu.opened || r.menu.inViewport);
        r.chipOk = st.chipLabel === v.chip;
        r.foldOk = st.fold !== null && st.fold !== undefined && st.minimal === true;
        r.rulerOk = !!st.ruler && st.ruler.ok;
        r.idsOk = Array.isArray(st.duplicateIds) && st.duplicateIds.length === 0;
        r.popoverOk = !v.popover || (!!r.popover && r.popover.ok);
        r.themesOk = !r.themes || r.themes.every(t => t.ok);
        r.criteriaOk = !!r.criteria && r.criteria.ok;
        // Option A (V-172): on a phone the row FITS: it does not scroll, and no control is reachable only by scrolling.
        r.phoneFitOk = width >= 768 || (!!st.fold && !st.rowScrolls && (r.scrolledTo || []).length === 0);
        const failed = !(r.layoutOk && r.chipOk && r.foldOk && r.rulerOk && r.idsOk && r.popoverOk && r.themesOk && r.criteriaOk && r.phoneFitOk);
        const expected = expectFail.has(v.id);
        r.pass = expected ? failed : !failed;
        r.expectedToFail = expected;
        if (!r.pass) fails++;
        out.push(r);
        const t = r.toolbar || {};
        console.log(`${r.pass ? 'ok  ' : 'FAIL'} ${v.id.padEnd(21)} ${browserName.padEnd(8)} ${String(width).padStart(4)}px` +
          (r.error ? `  error=${r.error}` : '') +
          `  layout=${r.layoutOk ? 'ONE-ROW' : 'BROKEN'}` +
          (t.sel ? ` [rows: centreSpread=${t.centreSpread} topSpread=${t.topSpread} height=${t.barH}/${t.tallest}+${t.pad} ox=${t.overflowX} ${t.scrollWidth}/${t.clientWidth}]` : '') +
          (r.pageScroll ? ' PAGE-SCROLLS' : '') +
          ((r.unreachable || []).length ? ` UNREACHABLE=${r.unreachable.join('|')}` : '') +
          ((r.scrolledTo || []).length ? ` row-scrolls-to=${r.scrolledTo.join('|')}` : '') +
          (width < 768 ? ` phone-fit=${r.phoneFitOk ? 'yes' : 'NO'}` : '') +
          `  fold=${st.fold ?? 'none'}${st.last ? `(${st.last})` : ''}${st.rowScrolls ? ' ROW-SCROLLS(last resort' + (st.exhausted ? ', nothing left to fold)' : ', FOLDS LEFT)') : ''} slack=${st.slack}${st.saving !== null && st.saving !== undefined ? ` saving=${st.saving}` : ''} minimal=${st.minimal}` +
          `  chip="${st.chipLabel}"${r.chipOk ? '' : ` WANT="${v.chip}"`}` +
          `  ruler=${st.ruler ? (st.ruler.ok ? 'clean' : 'DIRTY' + JSON.stringify(st.ruler)) : 'none'}` +
          `  dup-ids=${(st.duplicateIds || []).length ? st.duplicateIds.join(',') : 0}` +
          (r.criteria ? `  criteria-width=${r.criteria.missing ? 'MISSING' : `${r.criteria.criteria}/${r.criteria.definitionOfDone}${r.criteria.ok ? '' : ' NARROWER-THAN-SIBLINGS'}`}` : '') +
          (r.menu ? `  menu=[${r.menu.items.join(' | ')}]${r.menu.opened && !r.menu.inViewport ? ` MENU-CLIPPED(${JSON.stringify(r.menu.box)})` : ''}` : '') +
          `  copy-id=${r.copyIdHeading ? 'heading' : 'menu-or-none'}` +
          (r.sidebar ? `  sidebar=${r.sidebar.open ? 'open' : 'off-canvas'}` : '') +
          (r.popover ? `  popover=${r.popover.ok ? 'ok' : 'SPILLS'}(w=${r.popover.width}${r.popover.outside.length ? ' outside=' + r.popover.outside.join('|') : ''}${r.popover.spilling.length ? ' spill=' + r.popover.spilling.join('|') : ''}) "${r.popover.text}"` : '') +
          (r.themes ? `  themes=[${r.themes.map(x => `${x.theme}:${x.ok ? 'ok' : 'FAIL'} fold=${x.fold}`).join(' ')}]` : ''));
      }
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(outDir, `task-header-census-${browserName}.json`), JSON.stringify({ base: BASE, browser: browserName, results: out, stubbedApi: [...stubbedHeader] }, null, 2));
  console.log(fails === 0 ? `TASK HEADER CENSUS PASS (${browserName}, ${out.length} reads)` : `TASK HEADER CENSUS FAIL (${browserName}, ${fails} of ${out.length})`);
  return fails === 0 ? 0 : 1;
}

if (taskHeader) process.exit(await runTaskHeaderCensus());

const results = [];
let failures = 0;
const stubbed = new Set();
const browser = BROWSER === 'firefox' ? await firefox.launch() : await chromium.launch({ args: ['--no-sandbox'] });
console.log(`browser: ${BROWSER} ${browser.version()}`);
try {
  for (const route of CENSUS) {
    for (const vp of route.phone ? [...VIEWPORTS, VIEWPORT_768] : VIEWPORTS) {
      // Firefox has no isMobile emulation: the phone widths are read as a touch-capable desktop window there.
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, ...(BROWSER === 'firefox' ? { hasTouch: true } : { isMobile: true, hasTouch: true }) });
      await context.addInitScript(origin => { localStorage.setItem('relayhall_session_active:' + origin, '1'); }, ORIGIN);
      const page = await context.newPage();
      await serve(page, stubbed);
      let m;
      try {
        await page.goto(ORIGIN + BASE.replace(/\/$/, '') + route.path);
        await page.waitForSelector(route.ready || 'main, .main-content, h1', { timeout: 15000 });
        await page.waitForTimeout(900);
        m = await page.evaluate(measure);
        m.toolbars = [];
        // At 768 px only the touch floor (and axe) is read: the Tasks header is not in its phone layout there.
        const touchOnly = vp === VIEWPORT_768;
        for (const sel of touchOnly ? [] : route.toolbars || []) m.toolbars.push(await page.evaluate(measureToolbar, sel));
        // The toolbar read focuses every control (and a focused control shows its label): leave the page at rest.
        await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
        if (route.menu && !touchOnly) m.menu = await page.evaluate(measureMenu);
        if (route.phone) {
          m.phone = await page.evaluate(measurePhoneControls, touchOnly ? { touch: route.phone.touch } : route.phone);
          // The accessible name, read from the browser's accessibility tree (not from the markup).
          for (const item of m.phone.iconOnly) {
            item.roleLookup = await page.getByRole('button', { name: item.name, exact: true }).count();
            if (item.roleLookup !== 1) item.ok = false;
          }
          m.phone.axe = AXE ? await runAxe(page, route.phone.axe || []) : null;
          // E469: the visible label of every icon-only button (a phone feature: not read at 768 px).
          // The label checks drive a CDP touch press: Chromium only (said in the report line).
          if (BROWSER !== 'chromium' && route.phone.labels) m.phone.labelsSkipped = 'CDP touch is Chromium-only';
          if (!touchOnly && route.phone.labels && BROWSER === 'chromium') {
            m.phone.labels = await runLabelChecks(context, page, route.phone.labels === 'MAP' ? MAP_LABELS : HEADER_LABELS, vp, { shots, outDir, id: route.id });
            if (route.phone.themes && vp.label === '375') m.phone.themes = await runLabelThemes(context, page, route.phone.themes);
          }
          m.phone.ok = m.phone.ok && m.phone.iconOnly.every(x => x.ok) && (m.phone.axe === null || m.phone.axe.length === 0) &&
            (!m.phone.labels || m.phone.labels.every(x => x.ok)) && (!m.phone.themes || m.phone.themes.every(x => x.ok));
        }
        if (shots) await page.screenshot({ path: path.join(outDir, `${route.id}-${vp.label}.png`) });
      } catch (error) {
        m = { error: String(error.message || error).split('\n')[0], scrollWidth: -1, clientWidth: 0, shellWide: [], offenders: [] };
      }
      await context.close();
      // A tab row whose selected tab is out of view is a failure too (E461: "the active tab kept in view").
      const activeOut = !!(m.tablist && m.tablist.activeInView === false);
      const badBars = (m.toolbars || []).filter(t => t.missing || !t.ok);
      if (m.phone && !m.phone.ok) badBars.push({ sel: 'phone-checks' });
      if (m.menu && !(m.menu.opened && m.menu.inViewport && m.menu.belowTrigger && m.menu.items === 2 && m.menu.covered === 0)) badBars.push({ sel: 'more-menu' });
      const overflowed = m.error ? true : (m.scrollWidth > m.clientWidth || m.shellWide.length > 0 || activeOut || badBars.length > 0);
      const expected = expectFail.has(route.id);
      const pass = expected ? overflowed : !overflowed;
      if (!pass) failures++;
      results.push({ route: route.id, viewport: vp.label, pass, expectedToFail: expected, ...m });
      if (activeOut) m.activeOutOfView = true;
      console.log(`${pass ? 'ok  ' : 'FAIL'} ${route.id.padEnd(26)} ${vp.label}px  scrollWidth=${m.scrollWidth} clientWidth=${m.clientWidth}` +
        (m.error ? `  error=${m.error}` : '') + (activeOut ? '  ACTIVE-TAB-OUT-OF-VIEW' : '') +
        (overflowed && !m.error ? `  shell-wide=${m.shellWide.map(x => `${x.el}:${x.scrollWidth}/${x.clientWidth}`).join(',') || 'none'}  widest=${m.offenders.slice(0, 3).map(o => o.el + '@' + o.right).join(' | ') || '?'}` : '') +
        (m.toolbars || []).map(t => t.missing ? `  toolbar[${t.sel} MISSING]` :
          `  toolbar[${t.sel} ${t.ok ? 'one-row' : 'NOT-ONE-ROW'} controls=${t.controls} centreSpread=${t.centreSpread} topSpread=${t.topSpread} height=${t.barH}/${t.tallest}+${t.pad} ox=${t.overflowX} ${t.scrollWidth}/${t.clientWidth}${t.unreachable.length ? ' unreachable=' + t.unreachable.join('|') : ''}${t.endReachable ? '' : ' END-CLIPPED'}]`).join('') +
        (m.phone ? `  phone[${m.phone.ok ? 'ok' : 'FAIL'}` +
          m.phone.pinned.map(p => p.missing ? ' pin-MISSING' : ` new-task=${p.left}..${p.right}/${p.barRight}${p.inView ? '' : ' OUT-OF-VIEW'}${p.clearOfFade ? '' : ' UNDER-FADE'}${p.uncovered ? '' : ' COVERED'}${p.width >= 43.5 && p.height >= 43.5 ? '' : ` SMALL(${p.width}x${p.height})`}`).join('') +
          (m.phone.count ? (m.phone.count.missing ? ' count-MISSING' : ` count=${m.phone.count.left}..${m.phone.count.right}${m.phone.count.ok ? '' : ' COUNT-NOT-SEEN'}`) : '') +
          m.phone.iconOnly.map(i => i.missing ? ` ${i.name}:MISSING` : ` ${i.name}:${i.ok ? 'icon-only' : `NOT-ICON-ONLY(${i.width}x${i.height} text=${i.textBox.join('x')} title=${i.title} role=${i.roleLookup})`}`).join('') +
          m.phone.fade.map(f => f.missing ? ` fade-MISSING(${f.sel})` : ` fade[${f.sel} ${f.ok ? 'clear' : 'UNDER-FADE:' + f.under.join('|')} ${f.scrollWidth}/${f.clientWidth}]`).join('') +
          (m.phone.labels ? ` labels[${m.phone.labels.filter(l => l.ok).length}/${m.phone.labels.length}${m.phone.labels.filter(l => !l.ok).map(l => ` ${l.name}:${l.error || [l.touchOk ? '' : 'TOUCH', l.hoverOk ? '' : 'HOVER', l.focusOk ? '' : 'FOCUS'].filter(Boolean).join('+')}${l.tip && l.tip.count !== undefined ? `(tip=${l.tip.count} early=${l.early} vis=${l.tip.visible} in=${l.tip.inViewport} gone=${l.gone} shift=${l.shift} clicked=${l.clicked} desc=${l.tip.described}/${l.tip.addsWords} sel=${l.tip.noSelect})` : ''}`).join('')}]` : '') +
          (m.phone.themes ? ` themes[${m.phone.themes.map(x => `${x.theme}:${x.ok ? 'ok ' + x.contrast + ':1' : 'FAIL ' + (x.error || `contrast=${x.contrast} applied=${x.themeApplied} axe=${x.axe ? x.axe.map(v => v.id).join(',') : 'n/a'}`)}`).join(' ')}]` : '') +
          m.phone.touch.filter(t => !t.ok).map(t => ` TOUCH-FLOOR ${t.sel}:${t.small.map(s => `${s.name}=${s.w}x${s.h}`).join('|')}`).join('') +
          (m.phone.axe === null ? ' axe=not-installed' : m.phone.axe.length ? ` AXE:${m.phone.axe.map(v => v.id + '@' + v.nodes.join(',')).join(';')}` : ' axe=clean') + ']' : '') +
        (m.menu ? `  more-menu[${m.menu.opened ? `left=${m.menu.left} right=${m.menu.right}/${m.menu.vw} top=${m.menu.top} items=${m.menu.items} covered=${m.menu.covered} below-trigger=${m.menu.belowTrigger}` : 'NOT-OPENED'}]` : '') +
        (m.tablist ? `  tablist[ox=${m.tablist.overflowX} ${m.tablist.scrollWidth}/${m.tablist.clientWidth} scrollLeft=${m.tablist.scrollLeft} active-in-view=${m.tablist.activeInView}]` : ''));
    }
  }
  // Card 3e6f46b8: the Sessions table and the universal sticky header (desktop widths).
  if (only.size === 0 || only.has('sessions-table')) {
    for (const r of await runSessionsTable(browser)) {
      const expected = expectFail.has('sessions-table');
      r.expectedToFail = expected;
      r.pass = expected ? !r.ok : r.ok;
      if (!r.pass) failures++;
      results.push(r);
      console.log(reportSessions(r));
    }
  }
  if (only.size === 0 || only.has('wide-tables')) {
    for (const r of await runWideTables(browser)) {
      const expected = expectFail.has('wide-tables');
      r.expectedToFail = expected;
      r.pass = expected ? !r.ok : r.ok;
      if (!r.pass) failures++;
      results.push(r);
      console.log(`${r.pass ? 'ok  ' : 'FAIL'} wide-tables ${r.table.padEnd(18)} ${BROWSER} ${r.viewport}px` + (r.error ? `  error=${r.error}` :
        `  inline[position=${r.inline.position} bg=${r.inline.background} shadow=${r.inline.shadow} table=${r.inline.tableWidth}x${r.inline.tableHeight}]` +
        `  expanded[${r.themes.map(t => `${t.theme}:${t.ok ? 'pinned' : 'FAIL'} scrolled=${t.scrolled} shown=${t.shown} alpha=${t.alpha}${t.off.length ? ' off=' + t.off.slice(0, 3).join('|') : ''}`).join(' ')}]`));
    }
  }
} finally {
  await browser.close();
}
fs.writeFileSync(path.join(outDir, 'mobile-overflow-census.json'), JSON.stringify({ base: BASE, browser: BROWSER, results, stubbedApi: [...stubbed] }, null, 2));
if (stubbed.size) console.log('API paths answered by the generic stub (empty lists): ' + [...stubbed].sort().join(', '));
console.log(failures === 0 ? 'CENSUS PASS' : `CENSUS FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
