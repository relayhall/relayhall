// @vitest-environment jsdom
/**
 * Accessibility smoke suite (RH-DESIGN.6 §8/D22, task 07113036).
 *
 * axe-core over the real component trees of the surfaces the RH-UI wave
 * touches. Network is mocked; markup is NOT — a smoke suite that renders
 * stubbed-out children proves nothing, and stub-shaped green is the exact
 * failure mode this file exists to avoid.
 *
 * HONEST SCOPE. jsdom has no layout engine, so axe's colour-contrast rule is
 * inapplicable here and is not what this suite covers: contrast is enforced
 * mechanically, per Theme, by scripts/check-design-contrast.py against the
 * declared pairing matrix. What this suite covers is structure — roles,
 * accessible names, labels, landmarks, heading order, duplicated ids,
 * ARIA validity — which is where jsdom is authoritative. The manual and
 * accessibility-tree pass is RH-UI.6's.
 *
 * The set grows with the wave: About lands in RH-UI.5 and Appearance in
 * RH-UI.4; RH-UI.6 adds the mobile disclosure interaction.
 */
import { useState } from 'react';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { LoginPage } from './pages/LoginPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { authenticatedFetch } from './utils/auth';
import { BreakGlassBanner } from './components/BreakGlassBanner';
import { AboutPage } from './pages/AboutPage';
import { loadApiInfo, loadReleaseManifest } from './utils/releaseInfo';
import { PreferencesPage } from './pages/PreferencesPage';
import { BlueprintsPage } from './pages/BlueprintsPage';
import { ToolsPage } from './pages/ToolsPage';
import { ToolDetailPage } from './pages/ToolDetailPage';
import { AdminToolsPage } from './pages/AdminToolsPage';
import { Sidebar } from './components/Sidebar';
import { Button } from './components/Button';
import { TaskColumn } from './components/tasks/TaskColumn';
import { TaskActivityBadge } from './components/tasks/TaskActivityBadge';
import type { TaskAgentWrite } from './hooks/useTaskAgentWrites';
import { FilterBar, type TaskFilters } from './components/tasks/FilterBar';
import { ReportsCard } from './components/dashboard/ReportsCard';
import { SystemStatus } from './components/dashboard/SystemStatus';
import { MasonryGrid } from './components/dashboard/MasonryGrid';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { TaskDependenciesField, TaskDependentsList } from './components/tasks/TaskDependenciesField';
import { TaskReportLinksField } from './components/tasks/TaskReportLinksField';
import { TaskRoleProfilesSection } from './components/tasks/TaskRoleProfilesSection';
import { DefaultRolesSection } from './components/projects/DefaultRolesSection';
import { clearConnectorOptionCaches } from './hooks/useConnectorOptions';
import { ProjectPicker, TaskSearchPicker } from './components/pickers/ObjectPickers';
import { MyConnectionsPage } from './pages/MyConnectionsPage';
import { BootstrapPane } from './components/connections/BootstrapPane';
import { AuditPage } from './pages/AuditPage';
import { ConnectAgentCard } from './components/dashboard/ConnectAgentCard';
import { SetPasswordPanel } from './components/access/SetPasswordPanel';
import { SharedWritersPanel } from './components/access/SharedWritersPanel';
import { CeilingRulesField } from './components/access/CeilingRulesField';
import { ApprovalsQueue } from './components/approvals/ApprovalsQueue';
import { GrantsPage } from './pages/GrantsPage';
import { PrincipalsPage } from './pages/PrincipalsPage';
import roleCatalogueFixture from './components/access/roleCatalogue.generated.json';
import { SessionsPage } from './pages/SessionsPage';
import { KnowledgePage } from './pages/KnowledgePage';
import { KnowledgeAccess } from './components/knowledge/KnowledgeAccess';
import { CliHandoffPage } from './pages/CliHandoffPage';
import { PhasesPage } from './pages/PhasesPage';
import { KnowledgeGraphPage } from './pages/KnowledgeGraphPage';
import { AccessMapPage } from './pages/AccessMapPage';
import { computeKnowledgeGraphLayout } from './components/knowledge/knowledgeGraphLayout';
import type { CeilingRuleRow } from './components/access/ceilingRules';
import { ThemeProvider } from './contexts/ThemeContext';
import { RelayHallConfigProvider } from './contexts/RelayHallConfigContext';
import type { Task } from './types/task';
import { chooseIdentityValue } from './components/principals/identityPickerTestUtils';

// A CPU-heavy file (machinery 9b761f09): whole-page renders, the map plane's layout or an
// axe walk, with no clock in them. On a loaded runner every test here slows by the same
// factor and outgrows vitest's 5 s default without being stuck. The budget is per file
// and bounded: a real hang still fails at 30 s (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

vi.mock('./utils/auth', () => ({
  auth: {
    isAuthenticated: () => true, getToken: () => 'token', logout: vi.fn(),
    // Card 27322abb: armed here so the banner RENDERS for the audit below.
    // Whether it should render is measured by BreakGlassBanner.test.tsx; what
    // this file measures is the markup once it does.
    usedBreakGlass: () => true,
  },
  authenticatedFetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // Card a5ff4546 (E766): the Dependency picker's search and a refused add, armed by its own case only.
    // Card f3322b25 (E767): the Report link list, the Report search and a refused link, armed by its own case only.
    if (reportLinksArmed && url.includes('/report-links?include=unlinked')) return new Response(JSON.stringify({ success: true, taskId: task.id, links: [
      { reportId: '55555555-5555-4555-8555-555555555555', title: 'Evidence one', status: 'active', linkedAt: '2026-11-10T09:00:00.000Z', linkedByPrincipalId: 'p-1', linkedByHandle: 'builder', handover: false, serverOwned: false },
      { reportId: '66666666-6666-4666-8666-666666666666', title: 'Native verdict', status: 'active', linkedAt: '2026-11-10T10:00:00.000Z', linkedByPrincipalId: null, linkedByHandle: null, handover: false, serverOwned: true },
    ], unlinkedCount: 1, unlinked: [{ referenceId: 'ref-1', reportId: '77777777-7777-4777-8777-777777777777', title: 'Old evidence', linkedAt: '2026-11-01T09:00:00.000Z', unlinkedAt: '2026-11-02T09:00:00.000Z', unlinkedByPrincipalId: 'p-2', unlinkedByHandle: 'shepherd-one', basis: 'shepherd', reason: 'Wrong Task' }] }), { status: 200 });
    if (reportLinksArmed && url.includes('/reports?q=')) return new Response(JSON.stringify({ success: true, reports: [{ id: '88888888-8888-4888-8888-888888888888', title: 'Fresh evidence' }] }), { status: 200 });
    if (reportLinksArmed && url.endsWith('/report-links') && init?.method === 'POST') return new Response(JSON.stringify({ success: false, code: 'TASK_ARCHIVED', error: 'archived' }), { status: 409 });
    // E1237: the picker reads the board's admitted-before-limit search.
    if (dependencyPickerArmed && url.includes('/tasks/board?q=')) return new Response(JSON.stringify({ success: true, columns: { todo: { items: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Open the door', status: 'todo' }], total: 1 } } }), { status: 200 });
    if (dependencyPickerArmed && url.endsWith('/dependencies') && init?.method === 'POST') return new Response(JSON.stringify({ success: false, code: 'CIRCULAR_DEPENDENCY', error: 'Circular dependency detected' }), { status: 400 });
    // Card d7d19694 (E1190 S1): the per-role execution panels' writes are refused, armed by their own case only.
    if (roleProfilesArmed && url.includes('/services/svc-1/descriptor')) return new Response(JSON.stringify({ success: true, descriptorVersion: { version: 1, retiredAt: null, descriptor: { options: [{ key: 'model', type: 'string', label: 'Model' }, { key: 'effort', type: 'string', label: 'Effort' }] } } }), { status: 200 });
    if (roleProfilesArmed && url.includes('/services')) return new Response(JSON.stringify({ success: true, services: [{ id: 'svc-1', slug: 'svc-1', name: 'Connector 1', principalId: 'agent-1', currentDescriptorVersion: 1, selectability: 'shared' }] }), { status: 200 });
    if (roleProfilesArmed && url.endsWith('/candidates')) return new Response(JSON.stringify({ success: true, candidates: [{ principalId: 'agent-1', kind: 'service', handle: 'svc-1', name: 'Connector 1', displayName: 'Connector 1', serviceId: 'svc-1' }] }), { status: 200 });
    if (roleProfilesArmed && url.endsWith(`/tasks/${task.id}`) && init?.method === 'PATCH') return new Response(JSON.stringify({ success: false, code: 'PROFILE_INVOKE_REQUIRED', error: 'setting a profile that targets a service requires services:invoke' }), { status: 403 });
    if (roleProfilesArmed && url.includes('/default-role-profiles/') && init?.method === 'PUT') return new Response(JSON.stringify({ success: false, code: 'DEFAULT_ROLE_PROFILE_REQUIRES_OWNER', error: 'Setting a default role profile requires root, an administrator session, or the Project owner' }), { status: 403 });
    if (roleProfilesArmed && url.endsWith('/default-role-profiles')) return new Response(JSON.stringify({ success: true, profiles: { verifier: { role: 'verifier', serviceId: 'svc-1', descriptorVersion: 1, options: { model: 'review-model', effort: 'high' }, model: 'review-model', effort: 'high', personalityId: null } } }), { status: 200 });
    if (url.endsWith(`/tasks/${task.id}`)) return new Response(JSON.stringify({ success: true, task }), { status: 200 });
    if (url.endsWith(`/tasks/activity?ids=${task.id}`)) return new Response(JSON.stringify({ success: true, observedAt: new Date().toISOString(), staleAfterMs: 540000, activity: [{ taskId: task.id, state: 'active', kind: 'heartbeat', receivedAt: new Date(Date.now() - 1000).toISOString() }] }), { status: 200 });
    if (url.includes('/timeline')) return new Response(JSON.stringify({
      success: true,
      filter: 'all',
      nextCursor: null,
      sourcesUnavailable: ['history'],
      events: [
        {
          id: 'stream-1', at: '2026-08-14T12:00:00.000Z', createdAt: '2026-08-14T12:00:00.000Z',
          source: 'stream', provenance: 'reported', eventType: 'outpost.progress', title: 'Outpost progress',
          description: 'Halfway through the implementation.', actor: 'agent-1',
          actorDetail: { principalId: 'principal-1', handle: 'agent-1', role: 'claimant' },
          sessionKey: null, harness: null, metadata: { percent: 50 }, redaction: null,
        },
        {
          id: 'review-1', at: '2026-08-14T11:00:00.000Z', createdAt: '2026-08-14T11:00:00.000Z',
          source: 'review', provenance: 'system', eventType: 'review.reject', title: 'Verifier decision: reject',
          description: 'One finding remains.', actor: 'agent', actorDetail: null,
          sessionKey: null, harness: null, metadata: { findings: ['Missing proof'] }, redaction: null,
        },
        {
          id: 'redacted-1', at: '2026-08-13T10:00:00.000Z', createdAt: '2026-08-13T10:00:00.000Z',
          source: 'stream', provenance: 'authored', eventType: 'note', title: 'Private note',
          description: null, actor: 'reviewer', actorDetail: { principalId: 'principal-2', handle: 'reviewer', role: 'verifier' },
          sessionKey: null, harness: null, metadata: {}, redaction: { mode: 'tombstone', redactedAt: '2026-08-14T13:00:00.000Z' },
        },
      ],
    }), { status: 200 });
    // Card 653be44f — the day-one connection surfaces. The own-chain read is
    // answered with ONE populated connection so the list, the Setup pane and
    // the Advanced tab all have real markup to audit; a stubbed-empty page
    // would prove nothing about the structures this card actually ships.
    if (url.endsWith('/principals/me/connectors')) return new Response(JSON.stringify({
      success: true, connectors: connectorsFixture, instructions: bootstrapInstructions,
    }), { status: 200 });
    if (url.endsWith('/warrants')) return new Response(JSON.stringify({ success: true, warrants: [] }), { status: 200 });
    if (url.includes('/reports?taskId=')) return new Response(JSON.stringify({ success: true, reports: [] }), { status: 200 });
    // Card 96aeacb7 — the audit ledger page, audited with REAL rows and a
    // next-page cursor. An empty ledger renders an empty state, and a smoke
    // suite that audits an empty state proves nothing about the record table,
    // the filter form or the detail drawer this card ships. The actor
    // directory is left at this file's default empty answer on purpose, so
    // the rows exercise the attribution the LEDGER carries — the fallback
    // path, and the one a fresh install actually renders.
    if (url.includes('/audit')) return new Response(JSON.stringify({
      success: true,
      events: auditLedgerFixture,
      nextCursor: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      retention: 'indefinite',
      purgeAvailable: false,
    }), { status: 200 });
    // Card 785e1eed P1-B-2 — the approvals queue with a CREDENTIAL request,
    // answered only while the queue case below arms the fixture, so the
    // shell's pending-approvals poll keeps this file's default answer.
    if (approvalsFixture && url.includes(`/approvals/${approvalsFixture.approval.id}`)) {
      return new Response(JSON.stringify({
        success: true, approval: approvalsFixture.approval, events: [], decision: approvalsFixture.decision,
      }), { status: 200 });
    }
    if (approvalsFixture && url.includes('/approvals')) {
      return new Response(JSON.stringify({
        success: true, approvals: [approvalsFixture.approval], viewer: { isRoot: true, isAdministrator: true },
      }), { status: 200 });
    }
    // Card 21787b03 - the Access grants page, answered only while its case
    // arms the fixture, so every other case keeps this file's default answer
    // for its own identity and directory reads: an owner-plane identity, one
    // active identity to grant to, one listed row, and a create that echoes
    // what the form sent without identity summaries, as the server does.
    if (grantsFixture && url.endsWith('/principals/me')) return new Response(JSON.stringify({
      success: true, principal: grantsFixture.me, scopes: ['root'],
    }), { status: 200 });
    // Card caea70ef - an identity's detail page also reads credentials and the
    // role catalogue, answered only while the same fixture is armed.
    if (grantsFixture && url.endsWith('/credentials')) return new Response(JSON.stringify({
      success: true, credentials: grantsFixture.credentials ?? [],
    }), { status: 200 });
    if (grantsFixture && url.endsWith('/principals/roles')) return new Response(JSON.stringify({
      success: true, roles: roleCatalogueFixture.roles,
    }), { status: 200 });
    if (grantsFixture && /\/principals(\?[^/]*)?$/.test(url)) return new Response(JSON.stringify({
      success: true, principals: grantsFixture.principals,
    }), { status: 200 });
    if (grantsFixture && url.endsWith('/grants') && init?.method === 'POST') return new Response(JSON.stringify({
      success: true,
      grant: { ...grantsFixture.grants[0], id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', resourceId: null, expiresAt: null, grantee: null, ...JSON.parse(String(init.body)) },
    }), { status: 201 });
    // Owner ruling E413: the clean-up's dry run, answered while its case arms it.
    if (grantsFixture?.bulkRevoke && url.endsWith('/grants/bulk-revoke')) {
      return new Response(JSON.stringify(grantsFixture.bulkRevoke), { status: 200 });
    }
    // Card ff410dc4: the Access page reads one page with query parameters, so
    // the list path is matched with or without them (`/principals/{id}/grants`
    // still ends the path).
    if (grantsFixture && /\/grants(\?.*)?$/.test(url)) return new Response(JSON.stringify({
      success: true, grants: grantsFixture.grants,
      ...(grantsFixture.pagination ? { pagination: grantsFixture.pagination } : {}),
      ...(grantsFixture.madeCounts ? { madeCounts: grantsFixture.madeCounts } : {}),
    }), { status: 200 });
    // Card 549cc51f - the shared-area writer list, answered only while its case
    // arms the fixture.
    if (sharedWritersFixture && url.includes('/knowledge-shared-writers')) {
      return new Response(JSON.stringify(sharedWritersFixture), { status: 200 });
    }
    // Card 0ac41d40 - the Agent sessions page with a short-session count and a
    // further page, so the toggle, both filter selects and "Load more" all
    // render. The default answer elsewhere would leave the page empty, and an
    // empty state is not the markup this card ships.
    if (url.includes('/telemetry/presence')) return new Response(JSON.stringify({
      success: true, sources: [sessionsSourceFixture],
    }), { status: 200 });
    if (url.includes('/telemetry/sessions/')) return new Response(JSON.stringify({
      success: true, session: sessionsRowFixture, truncated: false, events: [],
    }), { status: 200 });
    if (url.includes('/telemetry/sessions')) return new Response(JSON.stringify({
      success: true, sessions: [sessionsRowFixture], hiddenCount: 2, shortCount: 2, total: 3,
      offset: 0, nextOffset: 1, shortSession: { maxEvents: 3, minDurationMs: 120_000 },
    }), { status: 200 });
    // Card 1fd5de08, line 1 - the Knowledge search console, answered only while its
    // case arms the fixture: a source list, a partial answer with results, and
    // a cited revision for the reader.
    if (knowledgeFixture && url.includes('/knowledge-source-administration')) {
      return knowledgeFixture.administration
        ? new Response(JSON.stringify({ success: true, sources: knowledgeFixture.administration }), { status: 200 })
        : new Response(JSON.stringify({ success: false }), { status: 403 });
    }
    // F14-3b: the Access tab read, answered only while its case arms the fixture.
    if (knowledgeAccessFixture && url.includes('/knowledge-source-access/')) {
      return new Response(JSON.stringify(knowledgeAccessFixture), { status: 200 });
    }
    if (knowledgeFixture?.statistics && url.includes('/knowledge-source-statistics')) {
      return new Response(JSON.stringify(knowledgeFixture.statistics), { status: 200 });
    }
    if (knowledgeFixture && url.includes('/knowledge-source-status/')) {
      return new Response(JSON.stringify({ success: true, ...knowledgeFixture.status }), { status: 200 });
    }
    if (knowledgeFixture && url.includes('/knowledge-sources')) {
      return new Response(JSON.stringify({ success: true, sources: knowledgeFixture.sources }), { status: 200 });
    }
    if (knowledgeFixture && url.includes('/knowledge-queries')) {
      return new Response(JSON.stringify({ success: true, ...knowledgeFixture.answer }), { status: 200 });
    }
    if (knowledgeFixture && url.includes('/knowledge-contents')) {
      return new Response(JSON.stringify({ success: true, ...knowledgeFixture.content }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
  }),
}));
vi.mock('./hooks/useWebSocket', () => ({ useWebSocket: () => ({ subscribe: () => () => undefined }) }));
vi.mock('./utils/preferences', () => ({
  fetchPreferences: vi.fn(async () => ({ theme: null, reducedMotion: 'system' })),
  savePreferences: vi.fn(async () => ({ theme: null, reducedMotion: 'system' })),
}));
vi.mock('./config/relayhall', async () => {
  const actual = await vi.importActual<typeof import('./config/relayhall')>('./config/relayhall');
  return { ...actual, fetchConfig: vi.fn(async () => actual.DEFAULT_CONFIG) };
});
vi.mock('./contexts/PluginContext', () => ({
  usePlugins: () => ({
    plugins: sidebarPluginsFixture, pluginSidebarItems: [], pluginRoutes: [], loading: false,
  }),
  PluginProvider: ({ children }: { children: React.ReactNode }) => children,
}));
// The sidebar widget frames are audited as documents of their own; the bridge
// that would poll the board for them is not what these audits are about.
vi.mock('./utils/pluginBridge', () => ({
  attachPluginBridge: () => () => undefined,
  attachPluginOpen: () => () => undefined,
  trustedPluginMessage: () => false,
}));
vi.mock('./services/appearance', async () => {
  const actual = await vi.importActual<typeof import('./services/appearance')>('./services/appearance');
  return {
    ...actual,
    loadAppearanceInfo: vi.fn(async () => ({ displayName: null, description: '', links: [], teamMarkdown: '' })),
  };
});
// Card 6d549392: the default is a COMPLETE identity for both artefacts; the
// About audits below override it per test for the partial and empty states.
vi.mock('./utils/releaseInfo', async () => {
  const actual = await vi.importActual<typeof import('./utils/releaseInfo')>('./utils/releaseInfo');
  const identity = {
    version: '2.0.0',
    sha: 'a'.repeat(40),
    dirty: 'false',
    buildContext: 'test',
    builtAt: '2026-08-14T01:02:03Z',
  };
  return {
    ...actual,
    loadReleaseManifest: vi.fn(async () => ({ service: 'relayhall-frontend', ...identity })),
    loadApiInfo: vi.fn(async () => ({
      name: 'RelayHall API',
      version: '2.0.0',
      build: { service: 'relayhall-backend', ...identity },
    })),
  };
});

/**
 * Rules axe cannot evaluate in jsdom, declared rather than left to a silent
 * "inapplicable". Removing an entry is a strengthening; adding one needs a
 * reason as specific as these.
 */
const RULES_JSDOM_CANNOT_JUDGE = {
  // needs a layout engine to composite colours; the pairing matrix owns this
  'color-contrast': { enabled: false },
} as const;

async function auditOf(container: HTMLElement): Promise<axe.Result[]> {
  const results = await axe.run(container, {
    rules: RULES_JSDOM_CANNOT_JUDGE,
    resultTypes: ['violations'],
  });
  return results.violations;
}

/** Card 30d198df (4): the stylesheets a board card ships, in import order. */
const CARD_SHEETS = ['index.css', 'components/tasks/TaskColumn.css', 'components/tasks/TaskCard.css',
  'components/tasks/TaskActivityBadge.css', 'components/tasks/TaskAgentWriteLine.css'];

/** A media query list evaluated at one viewport width. Only the conditions the
 * card's sheets use are modelled; anything else throws, so a new condition
 * cannot be silently treated as false. Reduced motion and a coarse pointer are
 * the defaults of the desktop browser this models: off. */
function mediaMatches(list: string, width: number): boolean {
  return list.split(',').some(query => query.trim().split(/\s+and\s+/i).every(raw => {
    const feature = raw.trim();
    const size = /^\(\s*(max|min)-width:\s*(\d+)px\s*\)$/.exec(feature);
    if (size) return size[1] === 'max' ? width <= Number(size[2]) : width >= Number(size[2]);
    if (/^\(\s*(prefers-reduced-motion:\s*reduce|pointer:\s*coarse)\s*\)$/.test(feature)) return false;
    throw new Error(`unmodelled media condition: ${feature}`);
  }));
}

/** The card sheets with every @media block resolved at `width`: a matching
 * block's rules are kept in place, a non-matching block is dropped. */
function cardStylesAt(width: number, sheets: readonly string[] = CARD_SHEETS): string {
  const out: string[] = [];
  for (const name of sheets) {
    const parse = document.createElement('style');
    parse.textContent = readFileSync(resolvePath(__dirname, name), 'utf8');
    document.head.appendChild(parse);
    try {
      for (const rule of Array.from(parse.sheet?.cssRules ?? [])) {
        if (rule instanceof CSSMediaRule) {
          if (mediaMatches(rule.media.mediaText, width)) out.push(...Array.from(rule.cssRules, inner => inner.cssText));
        } else {
          out.push(rule.cssText);
        }
      }
    } finally {
      parse.remove();
    }
  }
  return out.join('\n');
}

/** What, in the cascade at `width`, would stop an activity badge from
 * wrapping: the badge not a wrapping flex row, a minimum wider than nothing,
 * a box wider than the viewport, no-wrap text anywhere from the card down to
 * the badge's words (white-space inherits, so the card's own ancestors
 * count), or an observation time that cannot break. Visually hidden text is
 * exempt. */
function narrowWrapProblems(root: HTMLElement, width: number, selector = '.task-activity'): string[] {
  const problems: string[] = [];
  for (const badge of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
    const own = getComputedStyle(badge);
    if (own.display !== 'flex') problems.push(`${selector} display is ${own.display}`);
    if (own.flexWrap !== 'wrap') problems.push(`${selector} flex-wrap is ${own.flexWrap}`);
    if (!['0', '0px'].includes(own.minWidth)) problems.push(`${selector} min-width is ${own.minWidth || 'unset'}`);
    const path: HTMLElement[] = [];
    for (let node = badge.parentElement; node && root.contains(node); node = node.parentElement) path.unshift(node);
    const words = Array.from(badge.querySelectorAll<HTMLElement>('*')).filter(node => !node.closest('.sr-only'));
    for (const node of [...path, badge, ...words]) {
      const style = getComputedStyle(node);
      const name = node === badge ? selector : node.tagName.toLowerCase();
      if (node !== badge) {
        for (const prop of ['minWidth', 'width'] as const) {
          const px = /^(\d+(?:\.\d+)?)px$/.exec(style[prop]);
          if (px && Number(px[1]) > width) problems.push(`${name} ${prop} is ${style[prop]}`);
        }
      }
      if (node.tagName === 'TIME' && style.overflowWrap !== 'anywhere') {
        problems.push(`time overflow-wrap is ${style.overflowWrap || 'unset'}`);
      }
      if (['nowrap', 'pre'].includes(style.whiteSpace)) problems.push(`${name} white-space is ${style.whiteSpace}`);
    }
  }
  return problems;
}

function describeViolations(violations: axe.Result[]): string {
  return violations
    .map((violation) => {
      const where = violation.nodes.map((node) => node.html).join('\n      ');
      return `${violation.id} (${violation.impact}): ${violation.help}\n      ${where}`;
    })
    .join('\n');
}

/** Two recorded acts: one success with metadata, one refusal without. */
const auditLedgerFixture = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    occurredAt: '2026-09-04T09:15:00.000Z',
    action: 'credential.mint', outcome: 'success',
    actorPrincipalId: '11111111-1111-4111-8111-111111111111', actorHandle: 'owner',
    authMethod: 'session', credentialId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'principal', resourceId: '22222222-2222-4222-8222-222222222222',
    metadata: { scopes: ['tasks:read'] },
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    occurredAt: '2026-09-03T08:00:00.000Z',
    action: 'grant.revoke', outcome: 'denied',
    actorPrincipalId: null, actorHandle: 'agent-7',
    authMethod: 'principal_api_key', credentialId: null,
    resourceType: 'grant', resourceId: null,
    metadata: {},
  },
];

/** An agent write (contract v2) as the hook hands it to a board card. */
const writeOf = (state: 'active' | 'stale' | 'none'): TaskAgentWrite => (state === 'none'
  ? { state, at: null, by: null }
  : { state, at: '2026-10-06T12:00:00Z', by: { kind: 'connector', label: 'Relay' },
    ageAtRead: state === 'active' ? 60_000 : 7_200_000, readAt: performance.now() });
const task: Task = {
  id: '2c1c5a3e-1111-4a11-8111-111111111111',
  title: 'Wire the theme engine',
  description: 'A **task** with markdown, a list:\n\n- one\n- two',
  status: 'in-progress',
  priority: 'normal',
  subtasks: [
    { id: 's1', text: 'Bind the Themes', status: 'completed' },
    { id: 's2', text: 'Ship the user config page', status: 'empty' },
  ],
  links: [],
  autoStart: false,
  blockedBy: [],
  tags: ['ui-wave'],
  createdAt: '2026-08-11T10:00:00.000Z',
  updatedAt: '2026-08-11T11:00:00.000Z',
} as unknown as Task;

const bootstrapInstructions = {
  boardEndpoint: 'https://board.example/api',
  bootstrapLine: 'You have a RelayHall board at https://board.example/api.',
  mcpConfig: {
    claudeCode: { mcpServers: { relayhall: { type: 'http', url: 'https://board.example/api/mcp' } } },
    codex: '[mcp_servers.relayhall]',
    generic: { transport: 'streamable-http' },
  },
  cliEnv: ['export RELAYHALL_TOKEN=<paste your connection credential here>'],
  previewPath: '/principals/me/effective-access',
  credentialPlaceholder: '<paste your connection credential here>',
};

/**
 * The own-chain read the mock answers with. It is a `let` because the day-one
 * card exists ONLY for a person with an empty chain: a fixed one-connection
 * fixture meant the audit named after that card could never render it, which is
 * exactly the hole the round-1 reviewer found (T3) — the test asserted the card
 * was ABSENT and then audited a wizard opened from a different page.
 */
let connectorsFixture: unknown[] = [];
// Owner ruling E458: the plugin registry the shell's sidebar draws its widgets from.
let sidebarPluginsFixture: unknown[] = [];

const connection = {
  principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  handle: 'connector-laptop',
  displayName: 'Laptop',
  status: 'active',
  lastSeenAt: '2026-09-04T09:00:00.000Z',
  purpose: 'Connector for service laptop',
  service: {
    id: 's1', slug: 'laptop', name: 'Laptop',
    description: 'Claude Code, connected from the Connect your agent flow.',
    status: 'draft', runtimeMode: 'direct', createdAt: null,
  },
  credentials: [{
    id: 'cred-1', keyId: 'rh_dev_public', label: 'Laptop', scopes: ['tasks:read', 'tasks:write'],
    transport: 'mcp', createdAt: null, expiresAt: null, revokedAt: null,
    lastUsedAt: '2026-09-04T09:30:00.000Z', graceUntil: null,
    revealCount: 0, revealable: true, state: 'live' as const,
  }],
  agents: [{
    id: 'agent-1', handle: 'agent-task-1', displayName: null, status: 'active',
    lastSeenAt: null, boundTaskId: '77777777-7777-4777-8777-777777777777',
    mintedUnderWarrantId: null, terminatedAt: null, credentials: [],
  }],
};

/** The approvals the queue case reads; null everywhere else (see the mock). */
let approvalsFixture: { approval: Record<string, unknown> & { id: string }; decision: Record<string, unknown> } | null = null;

const credentialRequest = {
  id: '99999999-9999-4999-8999-999999999992', kind: 'credential', status: 'pending',
  requesterPrincipalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', requesterHandle: 'connector-laptop',
  targetTaskId: null, targetTaskTitle: null, requestedScopes: ['tasks:read', 'phases:write'],
  requestedRules: [], approvedScopes: null, approvedRules: null, lapseReason: null, denialReason: null,
  requestedAt: '2026-10-10T08:00:00.000Z', pendingExpiresAt: '2026-10-17T08:00:00.000Z', collectExpiresAt: null,
  accessRequest: {
    granteePrincipalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', granteeHandle: 'acct-owner',
    reason: 'The run must edit phases to finish the release handover.', requestedExpiresAt: '2026-10-24T08:00:00.000Z',
    approvedExpiresAt: null, relatedTaskId: '44444444-4444-4444-8444-444444444444', relatedTaskTitle: 'Hand over the release',
    relatedPhaseId: null, relatedPhaseName: null, relatedProjectId: null, relatedProjectTitle: null,
    createdGrantIds: [], issuedCredentialId: null, requestedTransport: 'any', approvedTransport: null, credentialLabel: null,
  },
};

const credentialDecision = {
  kind: 'credential',
  credential: {
    target: { principalId: credentialRequest.requesterPrincipalId, handle: 'connector-laptop', kind: 'service', status: 'active' },
    liveCredentials: [{
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', label: 'Laptop credential', keyId: 'AbCdEfGh1234',
      scopes: ['tasks:read', 'tasks:write'], transport: 'any', expiresAt: null, requesting: true,
    }],
    requestedScopes: [
      { scope: 'tasks:read', heldByRequestingCredential: true, heldByAnyLiveCredential: true },
      { scope: 'phases:write', heldByRequestingCredential: false, heldByAnyLiveCredential: false },
    ],
    newScopes: ['phases:write'], requestedTransport: 'any', approvedTransport: null, label: null,
    effectiveAfterIssue: ['tasks:read', 'phases:write'], inertScopes: [],
    deciderCap: { standing: 'root', delegable: [], within: ['tasks:read', 'phases:write'], exceeding: [] },
    collectExpiresAt: null, issuedCredentialId: null, previousCredentialStays: true,
  },
};

/** The Agent sessions case's one source and one row (card 0ac41d40). */
const sessionsSourceFixture = {
  connectorId: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a', connectorHandle: 'laptop-reporter',
  connectorDisplayName: 'Laptop reporter', accountId: 'acct-1', sourceProduct: 'claude-code',
  adapter: 'claude-code-otlp', adapterVersion: '1.2.3', mechanism: 'push', supportLevel: 'tested',
  lastVerified: '2026-09-01', policyTier: 0, schemaVersion: 'rh.ai.telemetry/1.0',
  lastSeenAt: '2026-09-05T10:00:00.000Z', firstSeenAt: '2026-09-05T09:00:00.000Z', lastPhase: 'running',
  eventCount: 12, sessionCount: 3, errorCount: 0, state: 'active', basis: 'envelope', connectorFrame: null,
};
const sessionsRowFixture = {
  sessionRef: 'rhp_abcdefghijklmnopqrstuvwxy0', connectorId: sessionsSourceFixture.connectorId,
  connectorHandle: 'laptop-reporter', connectorDisplayName: 'Laptop reporter', sourceProduct: 'claude-code',
  state: 'active', startedAt: '2026-09-05T09:00:00.000Z', lastSeenAt: '2026-09-05T10:00:00.000Z',
  lastPhase: 'running', eventCount: 6, errorCount: 0, models: ['claude-opus-5'],
  inputTokens: 1200, outputTokens: 340, totalTokens: 1540, requests: 6,
};

/** What the Access grants case reads; null everywhere else (see the mock). */
let grantsFixture: {
  me: Record<string, unknown>; principals: Record<string, unknown>[]; grants: Record<string, unknown>[];
  credentials?: Record<string, unknown>[];
  pagination?: Record<string, unknown>; madeCounts?: Record<string, number>;
  bulkRevoke?: Record<string, unknown>;
} | null = null;
// Card 549cc51f: the shared-area writer list answer, armed by its own case only.
let sharedWritersFixture: Record<string, unknown> | null = null;
/** Card a5ff4546 (E766): the Dependency picker's answers, armed by its own case only. */
let dependencyPickerArmed = false;
/** Card f3322b25 (E767): the Report link field's answers, armed by its own case only. */
let reportLinksArmed = false;
/** Card d7d19694 (E1190 S1): the role-profile panels' answers, armed by their own case only. */
let roleProfilesArmed = false;
/** F14-3b: the Access tab's answer for one source, armed by its own case only. */
let knowledgeAccessFixture: Record<string, unknown> | null = null;
/** Card 1fd5de08, line 1: the Knowledge console's three reads, armed by its case only. */
let knowledgeFixture: {
  sources: unknown[]; answer: Record<string, unknown>; content: Record<string, unknown>;
  /** F14 line 3: the Sources tab's administrator list and one status answer, armed by its own case only. */
  administration?: unknown[]; status?: Record<string, unknown>;
  /** F14-3c: the status panel's recorded figures, armed by its own case only. */
  statistics?: Record<string, unknown>;
} | null = null;

const grantsHolder = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', handle: 'tester', displayName: 'Focused Tester',
  kind: 'human', status: 'active', role: 'viewer',
};

beforeEach(() => {
  clearConnectorOptionCaches();
  approvalsFixture = null;
  dependencyPickerArmed = false;
  reportLinksArmed = false;
  roleProfilesArmed = false;
  grantsFixture = null;
  knowledgeFixture = null;
  knowledgeAccessFixture = null;
  connectorsFixture = [connection];
  sidebarPluginsFixture = [];
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
});
afterEach(cleanup);

describe('the audit itself', () => {
  test('fails on markup it should fail on', async () => {
    // A green smoke suite is only evidence if the audit can go red. This
    // fragment carries three unmistakable violations; if axe ever stops
    // running (a bad mock, a jsdom change, a misconfigured rule set), the
    // rest of this file would pass silently and this test would not.
    const { container } = render(
      <div>
        <img src="mark.png" />
        <button />
        <input type="text" />
      </div>
    );
    const violations = await auditOf(container);
    expect(violations.map((violation) => violation.id).sort())
      .toEqual(['button-name', 'image-alt', 'label']);
  });
});

describe('accessibility smoke set', () => {
  test('login page', async () => {
    const { container } = render(
      <RelayHallConfigProvider>
        <ThemeProvider>
          <LoginPage onLoginSuccess={() => undefined} />
        </ThemeProvider>
      </RelayHallConfigProvider>
    );
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Card 27322abb (owner ruling 60307311 §1.1). The first-run step REPLACES
  // the sign-in form, so the audit above never reaches it: a deployment that
  // has no administrator sees only this markup, and it is the first thing
  // anybody ever sees of RelayHall.
  test('first-run step on the login page', async () => {
    const relayhall = await import('./config/relayhall');
    vi.mocked(relayhall.fetchConfig).mockResolvedValueOnce({
      ...relayhall.DEFAULT_CONFIG,
      auth: { ...relayhall.DEFAULT_CONFIG.auth, sessions: true, firstRun: true },
    });
    const { container } = render(
      <RelayHallConfigProvider>
        <ThemeProvider>
          <LoginPage onLoginSuccess={() => undefined} />
        </ThemeProvider>
      </RelayHallConfigProvider>
    );
    // The provider fetches after mount; the step is not in the tree until it
    // resolves, and auditing an empty tree would pass by measuring nothing.
    await screen.findByRole('button', { name: 'Create the first administrator' });
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('break-glass banner', async () => {
    const { container } = render(<BreakGlassBanner />);
    expect(screen.getByRole('status')).toBeTruthy();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('user config page', async () => {
    const { container } = render(
      <ThemeProvider>
        <PreferencesPage />
      </ThemeProvider>
    );
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Card 6d549392. About is audited in each of its identity states. Each test
  // first proves the state it claims to audit is the one rendered: an audit
  // of the loading placeholder would pass by measuring nothing.
  test('About page, complete build identity', async () => {
    const { container } = render(<AboutPage />);
    const backend = await screen.findByRole('region', { name: 'Backend build' });
    expect(within(backend).queryByText('Unavailable')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('About page, partial build identity', async () => {
    vi.mocked(loadReleaseManifest).mockImplementationOnce(async () => ({
      service: 'relayhall-frontend', version: '2.0.0', sha: 'a'.repeat(40), dirty: null, buildContext: null, builtAt: null,
    }));
    vi.mocked(loadApiInfo).mockImplementationOnce(async () => ({ name: 'RelayHall API', version: '1.0.0', build: null }));
    const { container } = render(<AboutPage />);
    const backend = await screen.findByRole('region', { name: 'Backend build' });
    expect(within(backend).getAllByText('Unavailable')).toHaveLength(4);
    expect(screen.getByRole('status', { name: /identities differ/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('About page, no build identity', async () => {
    vi.mocked(loadReleaseManifest).mockImplementationOnce(async () => { throw new Error('down'); });
    vi.mocked(loadApiInfo).mockImplementationOnce(async () => { throw new Error('down'); });
    const { container } = render(<AboutPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('unavailable');
    const frontend = screen.getByRole('region', { name: 'Frontend build' });
    expect(within(frontend).getAllByText('Unavailable')).toHaveLength(4);
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Card 96aeacb7. The page is audited in BOTH of its populated states: the
  // record on its own, and the record with one act opened. A modal drawer is
  // where an accessible page most often stops being one — an unlabelled
  // dialog, a heading level skipped inside it, a control with no name — and
  // none of that is visible in the closed state.
  test('audit log page, showing the record', async () => {
    const { container } = render(<AuditPage />);
    await screen.findByText('credential.mint');
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('audit log page, with one recorded act open', async () => {
    const { container } = render(<AuditPage />);
    const row = await screen.findByRole('button', { name: /credential\.mint/ });
    fireEvent.click(row);
    await screen.findByRole('dialog');
    // The drawer renders INSIDE the page, not through a portal, so the
    // container holds both and they are judged together — which is how a
    // reader meets them.
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('shell navigation', async () => {
    const { container } = render(
      <MemoryRouter>
        <>
          <Sidebar connected />
          <main><h1>Dashboard</h1></main>
        </>
      </MemoryRouter>
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelectorAll('aside[aria-label="Application sidebar"]')).toHaveLength(1);
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Owner ruling E458: a plugin widget that opts in with frame "section" is a
  // sidebar section (a folding heading and the frame under it, no box). Audited
  // in the production shell beside the identity widget and a boxed neighbour,
  // folded and unfolded, at desktop width and at 375 px (where the sidebar is
  // the drawer, opened). The cascade's colour pairings are the contrast gate's,
  // which axe cannot judge in jsdom; every theme draws this heading with the
  // navigation headings' own ink.
  test.each([1280, 375])('the sidebar with a section-framed widget, folded and unfolded, is axe-clean at %ipx (E458)', async (width) => {
    const user = userEvent.setup();
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const widget = (name: string, extra: Record<string, unknown> = {}) => ({
      name, healthy: true, schema_version: 'rh.plugin/1', api_base: '/plugins/' + name,
      sidebar_widget: { path: '/widget', height: 200, ...extra },
    });
    sidebarPluginsFixture = [widget('nim-orb'), widget('usage-limits', { grow: true, frame: 'section' }), widget('zeta')];
    try {
      const { container } = render(
        <MemoryRouter>
          <Sidebar connected />
        </MemoryRouter>
      );
      if (width <= 1279) await user.click(screen.getByRole('button', { name: 'Open menu' }));
      // axe cannot reach into a sandboxed frame in jsdom, so the frames are left to the plugin's own
      // document and the host-owned part is checked here: every frame is named by its section heading.
      const frames = Array.from(container.querySelectorAll('iframe'));
      expect(frames.map(frame => frame.getAttribute('title'))).toEqual(['Activity Status', 'Usage limits', 'Zeta']);
      const audit = async () => describeViolations((await axe.run(
        { include: [container], exclude: [['iframe']] }, { rules: RULES_JSDOM_CANNOT_JUDGE, resultTypes: ['violations'] })).violations);
      const region = screen.getByRole('region', { name: 'Usage limits' });
      expect(region.classList.contains('sidebar-plugin-widget--section')).toBe(true);
      expect(screen.getByRole('region', { name: 'Zeta' }).classList.contains('sidebar-plugin-widget--section')).toBe(false);
      const heading = within(region).getByRole('button', { name: 'Usage limits' });
      expect(heading.getAttribute('aria-expanded')).toBe('true');
      expect(await audit()).toBe('');
      await user.click(heading);
      expect(heading.getAttribute('aria-expanded')).toBe('false');
      expect(await audit()).toBe('');
      await user.click(heading);
      expect(heading.getAttribute('aria-expanded')).toBe('true');
      expect(await audit()).toBe('');
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test('explicitly named icon button remains keyboard operable', async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <Button ariaLabel="Create new task" icon={<svg aria-hidden="true" />} onClick={onClick}>
        New Task
      </Button>
    );
    const button = screen.getByRole('button', { name: 'Create new task' });
    button.focus();
    await user.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledTimes(1);
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test.each([390, 1024])(
    'mobile shell is a keyboard-safe disclosure at %ipx',
    async (width) => {
      const listeners = new Set<(event: MediaQueryListEvent) => void>();
      const query = {
        matches: width <= 1279,
        media: '(max-width: 1279px)',
        onchange: null,
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList;
      vi.stubGlobal('matchMedia', vi.fn(() => query));

      render(
        <MemoryRouter>
          <Sidebar connected />
        </MemoryRouter>
      );

      const button = screen.getByRole('button', { name: 'Open menu' });
      const sidebar = document.getElementById('sidebar-navigation');
      expect(sidebar).not.toBeNull();
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(button.getAttribute('aria-controls')).toBe('sidebar-navigation');
      expect(sidebar?.hasAttribute('inert')).toBe(true);
      expect(sidebar?.getAttribute('aria-hidden')).toBe('true');

      fireEvent.click(button);
      expect(screen.getByRole('button', { name: 'Close menu' }).getAttribute('aria-expanded')).toBe('true');
      expect(sidebar?.hasAttribute('inert')).toBe(false);
      expect(sidebar?.hasAttribute('aria-hidden')).toBe(false);

      const dashboard = screen.getByRole('link', { name: 'Dashboard' });
      dashboard.focus();
      expect(document.activeElement).toBe(dashboard);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.getByRole('button', { name: 'Open menu' }).getAttribute('aria-expanded')).toBe('false');
      expect(sidebar?.hasAttribute('inert')).toBe(true);
      expect(sidebar?.getAttribute('aria-hidden')).toBe('true');
      expect(document.activeElement).toBe(button);
    }
  );

  test('task board column uses a valid labelled group and heading hierarchy', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <main>
          <h1>Tasks</h1>
          <TaskColumn
            status="todo"
            title="To do"
            tasks={[{ ...task, status: 'todo' }]}
            total={1}
            onDragStart={vi.fn()}
            onDragEnd={vi.fn()}
            onDrop={vi.fn()}
            onUpdateTask={vi.fn()}
            onSubtaskTransition={vi.fn()}
            onDeleteTask={vi.fn()}
          />
        </main>
      </MemoryRouter>
    );
    expect(container.querySelector('[data-status="todo"]')?.getAttribute('role')).toBe('group');
    expect(container.querySelector('h1')?.textContent).toBe('Tasks');
    expect(container.querySelector('h2')?.textContent).toBe('To do');
    expect(container.querySelector('h3')?.textContent).toBe(task.title);
    // C2 (3cdf6e65 §2.1): the article carries NO interactive role and NO
    // draggable of its own — drag initiates only from the handle.
    const article = container.querySelector('article.task-card');
    expect(article?.getAttribute('draggable')).toBeNull();
    expect(article?.getAttribute('role')).toBeNull();
    // exactly one NAMED opener; the stretched overlay is inert
    // E1191 S-LINKS: the opener is a real link to the Task's address.
    const namedOpeners = screen.getAllByRole('link', { name: `Open task: ${task.title}` });
    expect(namedOpeners).toHaveLength(1);
    expect(namedOpeners[0].getAttribute('href')).toBe(`/tasks/${task.id}`);
    expect(screen.queryAllByRole('button', { name: `Open task: ${task.title}` })).toHaveLength(0);
    // The stretched overlay carries the same address (middle-click, new tab)
    // but stays out of the accessibility tree and the tab order.
    const overlay = container.querySelector('.task-card-open-surface');
    expect(overlay?.getAttribute('aria-hidden')).toBe('true');
    expect(overlay?.tagName).toBe('A');
    expect(overlay?.getAttribute('href')).toBe(`/tasks/${task.id}`);
    expect(overlay?.getAttribute('tabindex')).toBe('-1');
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');

    const tagAction = container.querySelector('.task-card-tag') as HTMLButtonElement;
    await user.click(tagAction);
    expect(screen.queryByRole('dialog', { name: 'Task details' })).toBeNull();

    // handle: named menu button, mounted OUTSIDE the handle, APG keyboard
    const handle = screen.getByRole('button', { name: `Move task: ${task.title}` });
    expect(handle.getAttribute('aria-haspopup')).toBe('menu');
    handle.focus();
    await user.keyboard('{Enter}');
    const menu = screen.getByRole('menu', { name: `Move task: ${task.title}` });
    expect(handle.contains(menu)).toBe(false);
    expect(handle.getAttribute('aria-expanded')).toBe('true');
    // menu is axe-clean while open (nested-interactive would surface here)
    expect(describeViolations(await auditOf(document.body))).toBe('');
    // current state is disabled; arrows stay inside the menu
    const items = screen.getAllByRole('menuitem');
    expect(items.some(i => i.textContent === 'Todo' && (i as HTMLButtonElement).disabled)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(handle);
  });

  // Owner answer Q2 A: the board card shows the agent-write line (contract v2).
  test('every agent-write state on a board column is named, adds no tab stop and is axe-clean', async () => {
    const states = ['active', 'stale', 'none'] as const;
    const tasks = states.map((state, index) => ({ ...task, id: `0000000${index}-0000-4000-8000-000000000000`, title: `Activity ${state}`, status: 'in-progress' as const }));
    const agentWrites = new Map(states.map((state, index) => [tasks[index].id, writeOf(state)]));
    const { container } = render(
      <MemoryRouter>
        <main>
          <h1>Tasks</h1>
          <TaskColumn status="in-progress" title="In progress" tasks={tasks} total={tasks.length} agentWrites={agentWrites}
            onDragStart={vi.fn()} onDragEnd={vi.fn()} onDrop={vi.fn()} onUpdateTask={vi.fn()} onSubtaskTransition={vi.fn()} onDeleteTask={vi.fn()} />
        </main>
      </MemoryRouter>
    );
    const lines = [...container.querySelectorAll<HTMLElement>('.task-agent-write')];
    expect(lines.map(line => line.dataset.state)).toEqual(['active', 'stale', 'none']);
    for (const line of lines) {
      expect(line.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')).toHaveLength(0);
      expect([line, ...line.querySelectorAll('*')].filter(node => node.hasAttribute('aria-label') && !node.hasAttribute('role'))).toEqual([]);
    }
    expect(lines.map(line => line.querySelector('.task-agent-write-text')?.textContent))
      .toEqual(['Agent wrote 1 min ago · Relay', 'No agent write for 2 h', 'No agent write recorded']);
    expect(container.querySelectorAll('.task-agent-write time')).toHaveLength(2);
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Card 30d198df (4). jsdom has no layout engine, so a narrow phone is
  // modelled the way the browser would decide it: the stylesheets the card
  // ships, every @media block resolved at that width (an unmodelled media
  // condition throws rather than being skipped), and the cascade read back
  // through getComputedStyle on the real rendered column. What it proves is
  // that nothing in the cascade at that width stops the badge from wrapping;
  // pixel overflow itself needs a browser.
  test.each([320, 375])('the agent-write line can wrap on a %ipx board column and stays axe-clean', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width);
    document.head.appendChild(style);
    try {
      const states = ['active', 'stale', 'none'] as const;
      const tasks = states.map((state, index) => ({ ...task, id: `1000000${index}-0000-4000-8000-000000000000`,
        title: `A long In Progress title that has to wrap at ${width} pixels: ${state}`, status: 'in-progress' as const }));
      const long = { kind: 'agent' as const, label: 'A connector with a long display name that has to wrap run agent' };
      const agentWrites = new Map(states.map((state, index) => [tasks[index].id, { ...writeOf(state), ...(state === 'none' ? {} : { by: long }) }]));
      const { container } = render(
        <MemoryRouter>
          <main style={{ width: `${width}px` }}>
            <h1>Tasks</h1>
            <TaskColumn status="in-progress" title="In progress" tasks={tasks} total={tasks.length} agentWrites={agentWrites}
              onDragStart={vi.fn()} onDragEnd={vi.fn()} onDrop={vi.fn()} onUpdateTask={vi.fn()} onSubtaskTransition={vi.fn()} onDeleteTask={vi.fn()} />
          </main>
        </MemoryRouter>
      );
      // The check measured the three lines it claims to, not an empty tree.
      expect(container.querySelectorAll('.task-agent-write')).toHaveLength(3);
      expect(container.querySelectorAll('.task-agent-write time')).toHaveLength(2);
      expect(narrowWrapProblems(container, width, '.task-agent-write')).toEqual([]);
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test('the narrow-width check goes red on a badge that cannot wrap, and on a media condition it cannot model', () => {
    const style = document.createElement('style');
    style.textContent = `${cardStylesAt(320)}
.task-activity { flex-wrap: nowrap; min-width: 400px; }
.task-activity time { overflow-wrap: normal; white-space: nowrap; }`;
    document.head.appendChild(style);
    try {
      const { container } = render(<TaskActivityBadge activity={{ state: 'active', receivedAt: '2026-10-06T12:00:00Z' }} />);
      expect(narrowWrapProblems(container, 320)).toEqual([
        '.task-activity flex-wrap is nowrap',
        '.task-activity min-width is 400px',
        'time overflow-wrap is normal',
        'time white-space is nowrap',
      ]);
    } finally {
      style.remove();
    }
    expect(mediaMatches('(max-width: 767px)', 375)).toBe(true);
    expect(mediaMatches('(max-width: 1023px) and (min-width: 768px)', 375)).toBe(false);
    expect(() => mediaMatches('(orientation: portrait)', 375)).toThrow('unmodelled media condition');
  });

  test('card activation NAVIGATES to /tasks/:taskId — opener and stretched overlay (C2 §2.2/§8)', async () => {
    const user = userEvent.setup();
    const locations: string[] = [];
    const LocationProbe = () => { locations.push(useLocation().pathname); return null; };
    const { container } = render(
      <MemoryRouter initialEntries={['/tasks']}>
        <LocationProbe />
        <main>
          <TaskColumn
            status="todo"
            title="To do"
            tasks={[{ ...task, status: 'todo' }]}
            total={1}
            onDragStart={vi.fn()}
            onDragEnd={vi.fn()}
            onDrop={vi.fn()}
            onUpdateTask={vi.fn()}
            onSubtaskTransition={vi.fn()}
            onDeleteTask={vi.fn()}
          />
        </main>
      </MemoryRouter>
    );
    const opener = screen.getByRole('link', { name: `Open task: ${task.title}` });
    await user.click(opener);
    expect(locations[locations.length - 1]).toBe(`/tasks/${task.id}`);
    // the stretched overlay forwards to the same action
    const overlay = container.querySelector('.task-card-open-surface') as HTMLElement;
    fireEvent.click(overlay);
    expect(locations[locations.length - 1]).toBe(`/tasks/${task.id}`);
    // E1191 S-LINKS: a modified or middle click is the browser's (new tab),
    // never an in-place navigation.
    const before = locations.length;
    // Record whether the card cancelled the browser's own handling, then
    // cancel it here so jsdom does not attempt a document navigation.
    const cancelledByCard: boolean[] = [];
    const record = (event: Event) => { cancelledByCard.push(event.defaultPrevented); event.preventDefault(); };
    document.addEventListener('click', record);
    try {
      opener.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
      overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 }));
    } finally {
      document.removeEventListener('click', record);
    }
    expect(locations.length).toBe(before);
    expect(cancelledByCard).toEqual([false, false]);
  });

  test('dashboard cards keep a valid heading hierarchy under the page h1', async () => {
    // Final RH-UI.6 QA (exact e70c46e) caught axe heading-order on the
    // dashboard: card titles rendered as h3 directly under the page h1.
    // Cards are h2 sections now; this pins the level.
    const { container } = render(
      <MemoryRouter>
        <main>
          <h1>Dashboard</h1>
          <ReportsCard />
          <SystemStatus />
        </main>
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { level: 2, name: /Reports/ })).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: /System Status/ })).toBeTruthy();
    expect(container.querySelector('.reports-card-header h3')).toBeNull();
    expect(container.querySelector('.system-status-header h3')).toBeNull();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  // Owner ruling E825: the home cards pack as masonry. The layout spans rows
  // and never reorders, so the cards' own markup is what a reader meets, in
  // source order: axe-clean once the grid is marked, and Tab walks every
  // control in DOM order. (ResizeObserver is a stand-in: jsdom has none, and
  // without it the grid is left unmarked.)
  test('dashboard cards in the masonry grid stay axe-clean and Tab follows the DOM order (E825)', async () => {
    // Like the browser: observing queues a first notification, delivered after the current task.
    class Observer {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { queueMicrotask(() => this.callback([], this as unknown as ResizeObserver)); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', Observer);
    try {
      const user = userEvent.setup();
      const { container } = render(
        <MemoryRouter>
          <main>
            <h1>Dashboard</h1>
            <MasonryGrid
              className="dashboard-page-section-grid"
              itemClassName="dashboard-page-section-item"
              items={[{ id: 'reports', content: <ReportsCard /> }, { id: 'system-status', content: <SystemStatus /> }]}
              columnMap={{ 2: { reports: 1, 'system-status': 0 } }}
            />
          </main>
        </MemoryRouter>
      );
      expect(await screen.findByRole('heading', { level: 2, name: /Reports/ })).toBeTruthy();
      expect(await screen.findByRole('heading', { level: 2, name: /System Status/ })).toBeTruthy();
      const grid = container.querySelector('.dashboard-page-section-grid')!;
      expect(grid.getAttribute('data-masonry')).toBe('on');
      const controls = [...grid.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
      expect(controls.length).toBeGreaterThan(0);
      const visited: Element[] = [];
      for (let i = 0; i < controls.length; i++) {
        await user.tab();
        visited.push(document.activeElement!);
      }
      expect(visited).toEqual(controls);
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('routed Task details timeline is axe-clean inside the production shell when populated and expanded', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <RelayHallConfigProvider>
          <MemoryRouter initialEntries={[`/tasks/${task.id}?filter=all`]}>
            <div className="app-container">
              <Sidebar connected />
              <div className="app">
                <main id="main-content" className="main-content">
                  <Routes><Route path="/tasks/:taskId" element={<TaskDetailPage />} /></Routes>
                </main>
              </div>
            </div>
          </MemoryRouter>
        </RelayHallConfigProvider>
      </QueryClientProvider>
    );
    await screen.findByRole('heading', { level: 1, name: task.title });
    const timeline = await screen.findByRole('complementary', { name: 'Timeline' });
    expect(within(timeline).getAllByRole('list')).not.toHaveLength(0);
    expect(timeline.querySelectorAll('time').length).toBeGreaterThanOrEqual(4);
    const expansion = within(timeline).getByRole('button', { name: 'Show details for Outpost progress' });
    expansion.focus();
    await user.keyboard('{Enter}');
    expect(expansion.getAttribute('aria-expanded')).toBe('true');
    expect(within(timeline).getByText('Outpost progress detail')).toBeTruthy();
    // E388: the redesign's disclosures and the E387(3) controls are audited
    // open and in place, not skipped as hidden.
    expect(screen.getByRole('separator', { name: 'Resize Timeline' }).getAttribute('aria-valuenow')).toBe('384');
    expect(within(timeline).getByRole('button', { name: 'Expand Timeline to full width' }).getAttribute('aria-pressed')).toBe('false');
    for (const disclosure of Array.from(container.querySelectorAll<HTMLDetailsElement>('details.task-timeline-runs, details.task-detail-advanced, details.task-detail-ownership-disclosure'))) disclosure.open = true;
    expect(container.querySelectorAll('details[open]').length).toBeGreaterThanOrEqual(3);
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('My connections is axe-clean inside the production shell, with Setup and Advanced open', async () => {
    // Card 653be44f. Composed under the real shell, not in isolation: heading
    // order, the disclosure buttons' aria-expanded/aria-controls pairing and
    // the segmented harness tabs are all things that only go wrong in context.
    const user = userEvent.setup();
    const { container } = render(
      <RelayHallConfigProvider>
        <MemoryRouter initialEntries={['/settings/connections']}>
          <div className="app-container">
            <Sidebar connected />
            <div className="app">
              <main id="main-content" className="main-content">
                <MyConnectionsPage />
              </main>
            </div>
          </div>
        </MemoryRouter>
      </RelayHallConfigProvider>
    );
    await screen.findByRole('heading', { level: 1, name: 'My connections' });
    const row = (await screen.findByRole('heading', { level: 2, name: 'Laptop' })).closest('li') as HTMLElement;

    const setup = within(row).getByRole('button', { name: /Setup/ });
    expect(setup.getAttribute('aria-expanded')).toBe('false');
    await user.click(setup);
    expect(setup.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByRole('tablist', { name: 'Setup options' })).toBeTruthy();
    expect(await auditOf(container)).toHaveLength(0);
    await user.click(screen.getByRole('tab', { name: /3\. Manual advanced configuration/ }));
    expect(await screen.findByRole('radiogroup', { name: 'Client to configure' })).toBeTruthy();
    expect(await auditOf(container)).toHaveLength(0);

    await user.click(within(row).getByRole('button', { name: /Advanced/ }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Scopes on this credential' })).toBeTruthy();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('the day-one card renders, is axe-clean, and opens the wizard inside itself', async () => {
    // Card 653be44f, repaired after round-1 finding T3. This audits the ACTUAL
    // composition the test is named for: the day-one card, on a dashboard, for
    // a person with an EMPTY chain — and then the wizard mounted INSIDE it.
    // The previous version asserted the card was absent (because the shared
    // fixture always had a connection) and audited a wizard opened from My
    // connections instead, so a broken heading level on the real card stayed
    // green under mutation.
    connectorsFixture = [];
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <main>
          <h1>Dashboard</h1>
          <ConnectAgentCard />
        </main>
      </MemoryRouter>
    );
    // The card is an h2 section like every other dashboard card.
    expect(await screen.findByRole('heading', { level: 2, name: /Connect your agent/ })).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');

    // ...and the wizard it opens is an h2 with h3 steps beneath, so opening it
    // inside the card cannot skip a level.
    await user.click(screen.getByRole('button', { name: /Connect your agent/ }));
    expect(await screen.findByRole('heading', { level: 3, name: 'What is it for?' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'What the connection is for' })).toBeTruthy();
    const violations = await auditOf(container);
    expect(describeViolations(violations)).toBe('');
  });

  test('My connections opens the same wizard without skipping a heading level', async () => {
    const user = userEvent.setup();
    const page = render(
      <MemoryRouter initialEntries={['/settings/connections']}>
        <main><h1>Settings</h1><MyConnectionsPage /></main>
      </MemoryRouter>
    );
    await within(page.container).findByRole('heading', { level: 2, name: 'Laptop' });
    await user.click(within(page.container).getByRole('button', { name: 'Connect an agent' }));
    expect(await within(page.container).findByRole('heading', { level: 2, name: /Connect your agent/ })).toBeTruthy();
    expect(within(page.container).getByRole('heading', { level: 3, name: 'What is it for?' })).toBeTruthy();
    const violations = await auditOf(page.container);
    expect(describeViolations(violations)).toBe('');
  });

  // E462 slice S1: the harness connection surfaces, audited the way the other
  // day-one surfaces are, at desktop width and at 375 px. jsdom lays nothing
  // out, so the width is carried by what the stylesheet is bound to (the wrap
  // rule is pinned in BootstrapPane.test.tsx) and the audit here is of the
  // markup: the install section's labelled region, its two copy blocks and its
  // buttons, in context under a page heading.
  test.each([1280, 375])('the harness template, chosen in the wizard, is axe-clean at %ipx (E462 S1)', async (width) => {
    connectorsFixture = [];
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    try {
      const user = userEvent.setup();
      const { container } = render(
        <MemoryRouter>
          <main>
            <h1>Dashboard</h1>
            <ConnectAgentCard />
          </main>
        </MemoryRouter>
      );
      await user.click(await screen.findByRole('button', { name: /Connect your agent/ }));
      await user.click(await screen.findByRole('radio', { name: /Antigravity/ }));
      // The harness sentence replaces decision 1's, and the radio is checked.
      expect(await screen.findByText(/one token for the board's tools, reporting and wake/)).toBeTruthy();
      expect(screen.getByRole('radio', { name: /Antigravity/ }).getAttribute('aria-checked')).toBe('true');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test.each([1280, 375])('the install section of a harness connection is axe-clean in context at %ipx (E462 S1)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    try {
      const { container } = render(
        <MemoryRouter>
          <main>
            <h1>Set up Workstation</h1>
            <BootstrapPane
              mcpConfig={bootstrapInstructions.mcpConfig}
              cliEnv={['export RELAYHALL_TOKEN=rh_dev_ab12cd34ef56.SECRETVALUE0000000000']}
              bootstrapLine={bootstrapInstructions.bootstrapLine}
              boardEndpoint={bootstrapInstructions.boardEndpoint}
              transport="any"
              initialTab="claudeCode"
              carriesSecret
              recovery="connect a replacement agent from My connections and disable this one"
              installLine="relayhall connector install --harness claude-code --board https://board.example"
            />
          </main>
        </MemoryRouter>
      );
      expect(screen.getByRole('region', { name: 'Install the connector' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Copy the install line' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Copy the token for the installer' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
      // E462 S2: the manual snippets fold under one disclosure; audited closed
      // (above) and open, reached by the summary's accessible name.
      await userEvent.click(screen.getByText('Set up by hand instead'));
      expect(screen.getByTestId('manual-setup').hasAttribute('open')).toBe(true);
      expect(screen.getByRole('button', { name: 'Copy the Claude Code setup block' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test.each([1280, 375])('the harness delegation warning is axe-clean at %ipx (E462 S2)', async (width) => {
    connectorsFixture = [];
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    try {
      const user = userEvent.setup();
      const { container } = render(
        <MemoryRouter>
          <main>
            <h1>Dashboard</h1>
            <ConnectAgentCard />
          </main>
        </MemoryRouter>
      );
      await user.click(await screen.findByRole('button', { name: /Connect your agent/ }));
      await user.click(await screen.findByRole('radio', { name: /Codex/ }));
      expect(await screen.findByTestId('harness-delegation-warning')).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test('the password control is axe-clean, labelled, and keyboard-reachable (bc5cd9f0)', async () => {
    // Card bc5cd9f0. Audited as it is actually composed — inside a page with an
    // h1, so its h2 cannot skip a level — with every control reached by its
    // ACCESSIBLE NAME rather than by a class or a test id: a panel whose fields
    // are only findable by markup is a panel a screen reader cannot fill in.
    const user = userEvent.setup();
    const people = [
      { id: 'me', handle: 'ada', kind: 'human', status: 'active', role: 'admin', displayName: null },
      { id: 'p-grace', handle: 'grace', kind: 'human', status: 'active', role: 'user', displayName: 'Grace Hopper' },
    ] as any[];
    const { container } = render(
      <main>
        <h1>Access manager</h1>
        <SetPasswordPanel
          principals={people}
          issuerRole="admin"
          ownPrincipalId="me"
          surface={() => undefined}
        />
      </main>
    );

    expect(screen.getByRole('heading', { level: 2, name: /Passwords/ })).toBeTruthy();
    expect(screen.getByRole('form', { name: 'Set an Account password' })).toBeTruthy();
    expect(screen.getByLabelText('Account')).toBeTruthy();
    expect(screen.getByLabelText(/New password/)).toBeTruthy();
    expect(screen.getByLabelText('Type it again')).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');

    // The mismatch hint is announced, not merely painted: it is a live region
    // and it is the field's own description, so it reaches somebody who cannot
    // see the two boxes side by side.
    chooseIdentityValue(screen.getByLabelText('Account'), 'p-grace');
    await user.type(screen.getByLabelText(/New password/), 'one-password');
    await user.type(screen.getByLabelText('Type it again'), 'another-password');
    const mismatch = screen.getByText('The two entries do not match.');
    expect(mismatch.getAttribute('role')).toBe('status');
    expect(screen.getByLabelText('Type it again').getAttribute('aria-describedby')).toBe(mismatch.id);
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the shared-area writer panel is axe-clean with a listed writer and the remove form open (549cc51f)', async () => {
    // Card 549cc51f. Composed as the Access manager composes it, under the page
    // h1, with one listed writer so the list, the audit link, the add form and
    // the remove form are all in the audited tree. Every control is reached by
    // its accessible name; the reason fields carry their help as a description.
    sharedWritersFixture = {
      success: true,
      source: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', slug: 'brain', name: 'Brain' },
      scope: 'organisation',
      youCanWrite: false,
      writers: [{
        accountId: 'p-grace', label: 'Grace Hopper', active: true,
        addedBy: { id: 'me', label: 'Ada' }, addedAt: '2026-10-16T09:00:00.000Z',
        reason: 'Maintains the organisation runbooks.', expiresAt: null, approvalId: null, origin: 'direct',
      }],
    };
    try {
      const user = userEvent.setup();
      const people = [
        { id: 'me', handle: 'ada', kind: 'human', status: 'active', role: 'admin', displayName: null, parentPrincipalId: null },
        { id: 'p-grace', handle: 'grace', kind: 'human', status: 'active', role: 'user', displayName: 'Grace Hopper', parentPrincipalId: null },
      ] as any[];
      const { container } = render(
        <MemoryRouter>
          <main>
            <h1>Access manager</h1>
            <SharedWritersPanel principals={people} requestStepUp={() => undefined} surface={() => undefined} auditTrailAvailable />
          </main>
        </MemoryRouter>,
      );
      expect(await screen.findByRole('heading', { level: 2, name: /Shared-area writers/ })).toBeTruthy();
      expect(await screen.findByText('Grace Hopper')).toBeTruthy();
      expect(screen.getByRole('form', { name: 'Add a shared-area writer' })).toBeTruthy();
      expect(screen.getByLabelText('Account')).toBeTruthy();
      expect(screen.getByLabelText('Why can this Account write the shared area?').getAttribute('aria-describedby'))
        .toBe('axm-shared-writers-reason-help');
      expect(screen.getByRole('link', { name: 'Audit trail of these changes' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');

      await user.click(screen.getByRole('button', { name: 'Remove Grace Hopper' }));
      expect(screen.getByRole('form', { name: 'Remove Grace Hopper from the writer list' })).toBeTruthy();
      expect(screen.getByLabelText('Why remove Grace Hopper?').getAttribute('aria-describedby'))
        .toBe('axm-shared-writers-remove-reason-help');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      sharedWritersFixture = null;
    }
  });

  test('review V-67 C1/C2: required pickers in their error state and a chosen Task are axe-clean and labelled', async () => {
    const { container } = render(
      <main>
        <h1>Pickers</h1>
        <form aria-label="Required pickers" onSubmit={(event) => event.preventDefault()}>
          <label htmlFor="a11y-task">Task</label>
          <TaskSearchPicker id="a11y-task" required value="" onChange={() => {}} />
          <label htmlFor="a11y-project">Project</label>
          <ProjectPicker id="a11y-project" required value="" onChange={() => {}} />
          <button type="submit">Save</button>
        </form>
        <label htmlFor="a11y-chosen">Related task</label>
        <TaskSearchPicker id="a11y-chosen" value={task.id} onChange={() => {}} />
      </main>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByRole('alert')).map((alert) => alert.textContent)).toEqual(['Choose a Task from the search results.', 'Choose a Project.']);
    const describedBy = (label: string) => document.getElementById(screen.getByLabelText(label).getAttribute('aria-describedby') ?? '')?.textContent;
    expect(describedBy('Task')).toBe('Choose a Task from the search results.');
    expect(describedBy('Project')).toBe('Choose a Project.');
    // C2: the chosen Task is what the label names, and the button has a name of its own.
    expect(screen.getByRole('textbox', { name: 'Related task' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change task' })).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the Relations Dependencies field is axe-clean with links, the picker open and a refusal shown (a5ff4546, E766)', async () => {
    dependencyPickerArmed = true;
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const allowed = { allowed: true, reason: null };
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <main>
            <h1>Task</h1>
            <dl>
              <div><dt>Dependencies</dt><dd><TaskDependenciesField taskId={task.id} access={{ add: allowed, remove: allowed }}
                dependencies={[{ id: '22222222-2222-4222-8222-222222222222', title: 'Ship the door', status: 'stuck' }]} loading={false} failed={false} /></dd></div>
              <div><dt>Dependents</dt><dd><TaskDependentsList dependents={[{ id: '44444444-4444-4444-8444-444444444444', title: 'Waits on this' }]} /></dd></div>
            </dl>
          </main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('link', { name: 'Ship the door' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove dependency on Ship the door' })).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');
    await user.click(screen.getByRole('button', { name: 'Add Dependency' }));
    await user.type(screen.getByLabelText('Find a Task to depend on'), 'door');
    const results = await screen.findByRole('list', { name: 'Matching Tasks' });
    await user.click(within(results).getByRole('button', { name: 'Add dependency on Open the door' }));
    expect((await screen.findByRole('alert')).textContent).toContain('That would make a cycle');
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the per-role execution panels are axe-clean read, with an editor open and with a refusal shown (d7d19694, E1190)', async () => {
    roleProfilesArmed = true;
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withProfiles: Task = {
      ...task,
      shepherdPrincipalId: 'agent-1',
      model: 'build-model',
      thinking: 'medium',
      roleProfiles: {
        shepherd: {
          role: 'shepherd',
          serviceId: 'svc-1',
          descriptorVersion: 1,
          options: { model: 'watch-model', effort: 'low' },
          model: 'watch-model',
          effort: 'low',
          personalityId: null,
        },
        verifier: {
          role: 'verifier',
          serviceId: 'svc-1',
          descriptorVersion: 1,
          options: { model: 'review-model', effort: 'xhigh' },
          model: 'review-model',
          effort: 'xhigh',
          personalityId: null,
        },
      },
    };
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <main>
            <h1>Task</h1>
            <h2>Details</h2>
            <TaskRoleProfilesSection task={withProfiles} personalities={[{ id: 'p-1', name: 'Reviewer' }]} />
            <h2>Project settings</h2>
            <DefaultRolesSection
              target="projects"
              objectId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
              projectId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
              revision="rev-1"
              shepherdPrincipalId={null}
              verifierPrincipalId="agent-1"
              canEdit
              onShepherdSaved={vi.fn()}
              onVerifierSaved={vi.fn()}
              onProfileSaved={vi.fn()}
              onConflict={vi.fn()}
              onMessage={vi.fn()}
            />
          </main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText('review-model', { selector: '.default-roles-section dd' });
    expect(describeViolations(await auditOf(container))).toBe('');
    await user.click(screen.getByRole('button', { name: 'Edit Shepherd execution' }));
    await user.click(screen.getByRole('button', { name: 'Save Shepherd execution' }));
    expect((await screen.findByRole('alert')).textContent).toContain('PROFILE_INVOKE_REQUIRED');
    await user.click(screen.getByRole('button', { name: 'Edit execution options for Verifier' }));
    await user.click(screen.getByRole('button', { name: 'Save execution options for Verifier' }));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the Report link field is axe-clean with rows, the picker, the unlink reason form and a refusal (f3322b25, E767)', async () => {
    reportLinksArmed = true;
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <main>
            <h1>Task</h1>
            <section aria-labelledby="reports-heading"><h2 id="reports-heading">Reports &amp; handovers</h2>
              <TaskReportLinksField taskId={task.id} access={{ link: true, unlink: { '55555555-5555-4555-8555-555555555555': true } }} />
            </section>
          </main>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('button', { name: 'Unlink Evidence one…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Unlink Native verdict…' })).toBeNull();
    expect(describeViolations(await auditOf(container))).toBe('');
    await user.click(screen.getByRole('button', { name: 'Unlink Evidence one…' }));
    expect(screen.getByLabelText('Reason for unlinking Evidence one')).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');
    await user.click(screen.getByRole('button', { name: 'Cancel unlink' }));
    await user.click(screen.getByRole('button', { name: 'Link a Report' }));
    await user.type(screen.getByLabelText('Find a Report to link'), 'fresh');
    const results = await screen.findByRole('list', { name: 'Matching Reports' });
    await user.click(within(results).getByRole('button', { name: 'Link Fresh evidence' }));
    expect((await screen.findByRole('alert')).textContent).toContain('This Task is archived');
    await user.click(screen.getByText('Unlinked (1)'));
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the warrant ceiling-rules field is axe-clean with rows, a paste refusal and a submit refusal (785e1eed P2-F)', async () => {
    // Composed as the warrant form composes it: inside a labelled form under
    // an h1, controlled by a parent that owns the rows. Audited in the states
    // the owner meets at the sitting - filled from the packet, a paste the
    // field refuses, a submit refusal - and disabled, which is how it reads
    // while a published profile is chosen.
    const user = userEvent.setup();
    const packet: CeilingRuleRow[] = [
      { key: 1, resourceType: 'task', selectorForm: 'all-in-project', selectorIds: '12345678-1234-4abc-8def-123456789abc', verbs: ['read', 'write'] },
      { key: 2, resourceType: 'report', selectorForm: 'all-of-type', selectorIds: '', verbs: ['read'] },
    ];
    const Harness = ({ disabled }: { disabled: boolean }) => {
      const [rows, setRows] = useState<CeilingRuleRow[]>(packet);
      return (
        <main>
          <h1>Access manager</h1>
          <form aria-label="Create a warrant">
            <CeilingRulesField
              idPrefix="axm-w-rules"
              rows={rows}
              onRowsChange={setRows}
              disabled={disabled}
              problems={['Rule 2: choose at least one verb.']}
            />
          </form>
        </main>
      );
    };
    const { container, rerender } = render(<Harness disabled={false} />);
    expect(screen.getByRole('group', { name: 'Rule 1' })).toBeTruthy();
    expect(screen.getAllByLabelText('Resource type')).toHaveLength(2);
    expect(describeViolations(await auditOf(container))).toBe('');

    await user.click(screen.getByRole('button', { name: 'Paste rules JSON' }));
    await user.click(screen.getByLabelText(/^Rules JSON/));
    await user.paste('{"not": "an array"}');
    await user.click(screen.getByRole('button', { name: 'Fill rows from JSON' }));
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(describeViolations(await auditOf(container))).toBe('');

    rerender(<Harness disabled />);
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the Tasks board Phase filter — "Search phases", Project groups and the scope notice — is axe-clean and keyboard-ordered (096fda30)', async () => {
    // Card 096fda30 (owner E67). Composed as the board composes it: the real
    // FilterBar under a page h1, with Phases of two Projects and no Project
    // selected, so the list renders GROUPED — the structure this card adds —
    // and with the scope notice the board shows after clearing a Phase.
    const user = userEvent.setup();
    const projects = [
      { id: '11111111-1111-4111-8111-111111111111', name: 'RelayHall' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Storefront' },
    ];
    const phases = [
      { id: 'phase-rh-1', name: '01 · Authored knowledge', position: 10, projectId: projects[0].id },
      { id: 'phase-shop-1', name: 'Shop launch', position: 1, projectId: projects[1].id },
    ];
    const Harness = () => {
      const [filters, setFilters] = useState<TaskFilters>({
        searchQuery: '', priorities: [], tags: [], projects: [], phases: [], statuses: [],
      });
      return (
        <main>
          <h1>Tasks</h1>
          <FilterBar
            tasks={[]}
            filters={filters}
            onFiltersChange={setFilters}
            availableProjects={['RelayHall', 'Storefront']}
            availablePhases={phases}
            phaseProjects={projects}
            phaseScopeNotice='Phase filter "#10 01 · Authored knowledge" was cleared: it is not in the selected projects.'
            onDismissPhaseScopeNotice={() => undefined}
          />
        </main>
      );
    };
    const { container } = render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Phase' }));
    const search = screen.getByRole('textbox', { name: 'Search phases' });
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(screen.getByRole('group', { name: 'RelayHall' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Storefront' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('was cleared');
    expect(describeViolations(await auditOf(container))).toBe('');

    // Typing narrows the list and reveals the clear control; focus then moves
    // box -> clear -> backlog -> the first matching Phase, as in the Project search.
    await user.type(search, 'launch');
    expect(screen.queryByRole('group', { name: 'RelayHall' })).toBeNull();
    expect(describeViolations(await auditOf(container))).toBe('');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Clear phase search' }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Backlog (no phase)' }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: '#1 Shop launch' }));
  });

  // Owner ruling E395: every list filter leads with a named "Selected" group,
  // carries an x beside its button while it has a selection, and a "Clear"
  // inside its dropdown; each clear control is named for its filter. Audited
  // with every dropdown open in turn, at desktop width and at 375 px with the
  // filter bar's own stylesheets resolved at that width.
  const e395Projects = [
    { id: '11111111-1111-4111-8111-111111111111', name: 'RelayHall' },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Storefront' },
  ];
  const e395Phases = [
    { id: 'phase-rh-1', name: '01 · Authored knowledge', position: 10, projectId: e395Projects[0].id },
    { id: 'phase-shop-1', name: 'Shop launch', position: 1, projectId: e395Projects[1].id },
  ];
  const E395Harness = () => {
    const [filters, setFilters] = useState<TaskFilters>({
      searchQuery: '', priorities: ['high'], tags: ['beta'], projects: ['Storefront'], phases: ['phase-shop-1'], statuses: ['review'],
    });
    return (
      <main>
        <h1>Tasks</h1>
        <FilterBar
          tasks={[]}
          filters={filters}
          onFiltersChange={setFilters}
          availableTags={['alpha', 'beta']}
          availableProjects={['RelayHall', 'Storefront']}
          availablePhases={e395Phases}
          phaseProjects={e395Projects}
        />
      </main>
    );
  };
  const E395_FILTERS = ['Priority', 'Status', 'Tags', 'Project', 'Phase'];

  test('board filters lead with a named Selected group and carry a named clear control each, axe-clean with every dropdown open (E395)', async () => {
    const user = userEvent.setup();
    const { container } = render(<E395Harness />);
    for (const name of E395_FILTERS) {
      expect(screen.getByRole('button', { name: `Clear ${name} filter` })).toBeTruthy();
    }
    expect(describeViolations(await auditOf(container))).toBe('');
    for (const name of E395_FILTERS) {
      await user.click(screen.getByRole('button', { name: new RegExp(`^${name}\\b`) }));
      const menu = container.querySelector<HTMLElement>('.filter-dropdown-menu')!;
      expect(within(menu).getByRole('group', { name: 'Selected' })).toBeTruthy();
      expect(within(menu).getByRole('button', { name: `Clear ${name} filter` })).toBeTruthy();
      expect(describeViolations(await auditOf(container)), `${name} open`).toBe('');
    }
    // After a clear: the x has gone and focus is on the filter button.
    await user.click(screen.getAllByRole('button', { name: 'Clear Phase filter' })[0]);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Phase\b/ }));
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('at 375 px the expanded filter bar keeps each clear control a touch target and stays axe-clean (E395)', async () => {
    const width = 375;
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'components/Button.css', 'components/ui/IconButton.css',
      'components/tasks/FilterBar.css']);
    document.head.appendChild(style);
    try {
      const user = userEvent.setup();
      const { container } = render(<E395Harness />);
      const filters = container.querySelector<HTMLElement>('.filter-bar-filters')!;
      // Collapsed behind the phone disclosure until asked for.
      expect(getComputedStyle(filters).display).toBe('none');
      await user.click(screen.getByRole('button', { name: /^Filters/ }));
      expect(getComputedStyle(filters).display).toBe('flex');
      for (const name of E395_FILTERS) {
        const x = screen.getByRole('button', { name: `Clear ${name} filter` });
        expect(getComputedStyle(x).minHeight, name).toBe('44px');
        expect(getComputedStyle(x).minWidth, name).toBe('44px');
      }
      expect(describeViolations(await auditOf(container))).toBe('');
      await user.click(screen.getByRole('button', { name: /^Project\b/ }));
      const menu = container.querySelector<HTMLElement>('.filter-dropdown-menu')!;
      expect(getComputedStyle(menu).position).toBe('fixed');
      expect(within(menu).getByRole('group', { name: 'Selected' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test('the notification centre\'s tablist with the Approvals tab open: the hub populated, an item\'s drawer open, then an item expanded (e2dd52b8)', async () => {
    // Card e2dd52b8 Part A (owner E84). The page under its own h1, the three
    // tabs as a tablist, and the Approvals panel rendering the real hub with
    // two grouped items: first with one item's drawer open by its deep link,
    // then with the drawer closed and a decidable item expanded. The network
    // answers below are this case's alone; every other read falls through to
    // this file's mock, which is restored afterwards.
    const id = '99999999-9999-4999-8999-999999999993';
    const hubItem = (itemId: string, handle: string, over: Record<string, unknown>) => ({
      id: itemId, kind: 'agent-mint', status: 'pending', requesterPrincipalId: connection.principalId, requesterHandle: handle,
      targetTaskId: task.id, targetTaskTitle: task.title, requestedScopes: ['tasks:read'], requestedRules: [],
      approvedScopes: null, lapseReason: null, denialReason: null,
      requestedAt: '2026-10-10T08:00:00.000Z', pendingExpiresAt: '2026-10-17T08:00:00.000Z', collectExpiresAt: null,
      refs: { task: { id: task.id, title: task.title }, phase: null, project: { id: 'pr-1', title: 'Relay project' } },
      deciders: { rule: 'Root, or the Account that owns the requesting connector, with step-up.', stepUp: true },
      decideVia: {},
      ...over,
    });
    const items = [
      hubItem(id, 'connector-laptop', {
        ownership: { class: 'group', groups: [{ id: 'g1', name: 'Alpha team' }], ownerHandle: null, ownerIsViewer: false },
        decidable: true,
      }),
      hubItem('99999999-9999-4999-8999-999999999994', 'connector-desktop', {
        ownership: { class: 'board', groups: [], ownerHandle: null, ownerIsViewer: false }, decidable: false,
      }),
    ];
    const respond = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const fetchMock = vi.mocked(authenticatedFetch);
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return respond({ success: true, principal: { id: 'p-owner', handle: 'owner', kind: 'human', status: 'active', role: 'admin' }, scopes: ['root'] });
      }
      if (/\/principals(\?[^/]*)?$/.test(url)) return respond({ success: true, principals: [] });
      if (url.endsWith(`/approvals/${id}`)) {
        return respond({ success: true, approval: items[0], events: [
          { id: 1, occurredAt: '2026-10-10T08:00:00.000Z', approvalId: id, action: 'approval.requested',
            actorPrincipalId: connection.principalId, actorHandle: 'connector-laptop', metadata: {} },
        ] });
      }
      if (url.includes('/approvals?')) return respond({ success: true, view: 'hub', approvals: items });
      return fallback(input, init);
    });
    try {
      const user = userEvent.setup();
      const { container } = render(
        <MemoryRouter initialEntries={[`/notifications?tab=approvals&approval=${id}`]}>
          <main><NotificationsPage /></main>
        </MemoryRouter>,
      );
      const panel = await screen.findByRole('tabpanel', { name: 'Approvals' });
      expect(within(screen.getByRole('tablist', { name: 'Action Center view' })).getAllByRole('tab')).toHaveLength(5);
      expect(await within(panel).findByText('connector-desktop')).toBeTruthy();
      expect(within(panel).getByRole('heading', { name: /Group: Alpha team/ })).toBeTruthy();
      const drawer = await screen.findByRole('dialog', { name: 'Approval history' });
      await waitFor(() => expect(drawer.textContent).toContain('Who did what'));
      expect(describeViolations(await auditOf(container))).toBe('');

      await user.click(screen.getByRole('button', { name: 'Close approval history' }));
      // The deep link expanded its item, and it stays expanded with the drawer
      // closed; the item someone else decides is expanded by hand.
      const mine = within(panel).getByText('connector-laptop').closest('li')!;
      expect(within(mine).getByRole('button', { name: 'Approve' })).toBeTruthy();
      const theirs = within(panel).getByText('connector-desktop').closest('li')!;
      await user.click(within(theirs).getByRole('button', { name: 'Review' }));
      expect(within(theirs).getByText('Waiting on someone else')).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      fetchMock.mockImplementation(fallback);
    }
  });

  test('a credential request in the approvals queue is axe-clean, expanded with its narrowing controls (785e1eed P1-B-2)', async () => {
    // Composed as the Access manager mounts it: under the page h1, the queue's
    // own h2, the item expanded by its deep link so the held credentials, the
    // scope checkboxes, the pin select, the date field and the fenced reason
    // are all in the audited tree.
    approvalsFixture = { approval: credentialRequest, decision: credentialDecision };
    const { container } = render(
      <MemoryRouter>
        <main>
          <h1>Access manager</h1>
          <ApprovalsQueue
            mount="access-manager"
            principalById={new Map()}
            deepLinkApprovalId={credentialRequest.id}
            requestStepUp={() => undefined}
            surface={() => undefined}
          />
        </main>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Laptop credential')).toBeTruthy();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.getByLabelText(/Transport pin/)).toBeTruthy();
    expect(screen.getByLabelText(/Approve until/)).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  test('the Access grants form is axe-clean, and after a create keeps its values under a named status (21787b03)', async () => {
    // Card 21787b03. Audited in the two states the owner meets: the form over
    // a listed grant, with the copy saying what the form keeps, and the form
    // after a create, with the status naming what was created and Resource
    // type and the resource ID still holding what was entered.
    grantsFixture = {
      me: { id: '12121212-1212-4212-8212-121212121212', handle: 'owner', displayName: 'Owner', kind: 'human', status: 'active', role: 'admin' },
      principals: [grantsHolder],
      grants: [{
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', granteeType: 'principal', granteeId: grantsHolder.id,
        resourceType: 'phase', resourceId: null, verb: 'read', grantedByPrincipalId: null, expiresAt: null,
        createdAt: '2026-08-13T12:00:00.000Z', grantedBy: null,
        grantee: { id: grantsHolder.id, handle: 'tester', displayName: 'Focused Tester', kind: 'human', status: 'active', compatibility: false },
      }],
    };
    const user = userEvent.setup();
    const { container } = render(<main><GrantsPage /></main>);
    expect(await screen.findByText('Every resource of this type')).toBeTruthy();
    expect(screen.getByText(/The form keeps every field after a grant is created/)).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');

    const target = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';
    await user.selectOptions(screen.getByLabelText('Resource type'), 'service');
    await user.type(screen.getByLabelText(/Specific resource ID/), target);
    await user.click(screen.getByRole('button', { name: 'Create grant' }));
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain(`read · service · ${target} · no expiry, for Focused Tester (tester)`);
    expect((screen.getByLabelText('Resource type') as HTMLSelectElement).value).toBe('service');
    expect((screen.getByLabelText(/Specific resource ID/) as HTMLInputElement).value).toBe(target);
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  // Card ff410dc4 (owner ruling E407 item 1): the Current grants list as the
  // owner meets it - the default hand-made view with the hidden-origin note,
  // a system-made, an unknown-origin and a Group row, every filter, the
  // Edit/Revoke pair and Load more - axe-clean at desktop width and at 375px,
  // where the pair must stay two equal controls side by side.
  test.each([1280, 375])('the Access grants list with origins, filters and the Edit and Revoke pair is axe-clean at %ipx (ff410dc4)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/GrantsPage.css']);
    document.head.appendChild(style);
    const holder = { id: grantsHolder.id, handle: 'tester', displayName: 'Focused Tester', kind: 'human', status: 'active', compatibility: false };
    const connector = { id: 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd', handle: 'pc-connector', displayName: null, kind: 'service', status: 'active', compatibility: false };
    const row = (id: string, extra: Record<string, unknown>) => ({
      id, granteeType: 'principal', granteeId: holder.id, resourceType: 'task', resourceId: '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a', verb: 'read',
      grantedByPrincipalId: null, expiresAt: null, createdAt: '2026-10-20T12:00:00.000Z', origin: 'manual', grantee: holder, grantedBy: null,
      target: { label: 'Quarterly review', status: 'todo', state: 'live' }, ...extra,
    });
    grantsFixture = {
      me: { id: '12121212-1212-4212-8212-121212121212', handle: 'owner', displayName: 'Owner', kind: 'human', status: 'active', role: 'admin' },
      principals: [grantsHolder],
      grants: [
        row('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', { madeBy: { class: 'hand', via: 'direct', evidence: 'audit' }, grantedBy: holder }),
        row('b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2', { verb: 'write', madeBy: { class: 'system', via: 'task-creator', evidence: 'audit' }, grantedBy: connector,
          target: { label: 'An archived Task with a long title that has to wrap at a narrow width', status: 'archived', state: 'archived' } }),
        row('b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3', { resourceType: 'report', resourceId: null, madeBy: { class: 'unknown', via: null, evidence: 'none' }, target: { label: null, status: null, state: 'wildcard' } }),
        row('b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4', { granteeType: 'group', granteeId: '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e', grantee: null,
          granteeGroup: { id: '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e', name: 'Operators' }, resourceType: 'project',
          madeBy: { class: 'system', via: 'project-default', evidence: 'column' } }),
      ],
      pagination: { limit: 50, sort: '-created', returned: 4, total: 120, hasMore: true, nextCursor: 'gc1.next' },
      madeCounts: { hand: 1, system: 3900, unknown: 7 },
    };
    try {
      const { container } = render(<main style={{ width: `${width}px` }}><GrantsPage /></main>);
      const table = await screen.findByRole('table', { name: 'Current access grants' });
      expect(within(table).getByText('Hand-made')).toBeTruthy();
      expect(within(table).getAllByText('System-made')).toHaveLength(2);
      expect(within(table).getByText('Unknown origin')).toBeTruthy();
      expect(within(table).getByText('Group Operators')).toBeTruthy();
      expect(screen.getByText(/Hidden by the Origin filter: 3900 system-made, 7 of unknown origin/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Load more grants' })).toBeTruthy();
      const pairs = Array.from(container.querySelectorAll<HTMLElement>('.grants-actions'));
      expect(pairs).toHaveLength(4);
      for (const pair of pairs) {
        expect(pair.getAttribute('role')).toBe('group');
        const tracks = getComputedStyle(pair);
        expect([tracks.display, tracks.gridTemplateColumns]).toEqual(['grid', 'repeat(2, minmax(0, 1fr))']);
        const [edit, revoke] = Array.from(pair.querySelectorAll<HTMLElement>('button'));
        expect([edit.textContent, revoke.textContent]).toEqual(['Edit', 'Revoke']);
        // The pair is EQUAL: the box each control draws is the same.
        const box = (el: HTMLElement) => {
          const c = getComputedStyle(el);
          return [c.width, c.minHeight, c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft, c.borderTopWidth, c.fontSize, c.fontWeight, c.display];
        };
        expect(box(revoke)).toEqual(box(edit));
        expect(box(edit)[0]).toBe('100%');
      }
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  // Owner ruling E413: the clean-up of redundant grants beside the paging, as
  // the owner meets it after a dry run (counts by verdict, a sample of each
  // kind, the first batch offered) and with the batch's step-up open,
  // axe-clean at desktop width and at 375px.
  test.each([1280, 375])('the redundant-grant clean-up dry run and its step-up are axe-clean at %ipx (E413)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/GrantsPage.css']);
    document.head.appendChild(style);
    const holder = { id: grantsHolder.id, handle: 'tester', displayName: 'Focused Tester', kind: 'human', status: 'active', compatibility: false };
    const ids = ['c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1', 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2', 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3'];
    grantsFixture = {
      me: { id: '12121212-1212-4212-8212-121212121212', handle: 'owner', displayName: 'Owner', kind: 'human', status: 'active', role: 'admin' },
      principals: [grantsHolder],
      grants: ids.map((id) => ({
        id, granteeType: 'principal', granteeId: holder.id, resourceType: 'task', resourceId: '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a', verb: 'read',
        grantedByPrincipalId: null, expiresAt: null, createdAt: '2026-10-20T12:00:00.000Z', origin: 'manual', grantee: holder, grantedBy: null,
        madeBy: { class: 'system', via: 'task-creator', evidence: 'audit' }, target: { label: 'Quarterly review', status: 'todo', state: 'live' },
      })),
      pagination: { limit: 200, sort: '-created', returned: 3, total: 3, hasMore: false, nextCursor: null },
      bulkRevoke: {
        success: true, dryRun: true, removed: 0, rolledBack: false, wouldRollBack: false, redundantIdSetHash: 'grant-ids-v1:smoke',
        results: [
          { id: ids[0], verdict: 'redundant', reason: 'the engine answers all 10 questions the same without it', grant: { granteeId: holder.id, resourceType: 'task', resourceId: '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a', verb: 'read' } },
          { id: ids[1], verdict: 'effective', reason: 'removing it changes 1 of 10 answers (first: self read on task)' },
          { id: ids[2], verdict: 'assignment', reason: "carries an assignment's access (GRANT_CARRIES_ASSIGNMENT): unassign the Task or revoke the Warrant" },
        ],
      },
    };
    try {
      const user = userEvent.setup();
      const { container } = render(<main style={{ width: `${width}px` }}><GrantsPage /></main>);
      await screen.findByRole('table', { name: 'Current access grants' });
      await user.click(screen.getByRole('button', { name: 'Clean up redundant grants' }));
      await user.click(screen.getByRole('button', { name: 'Check this view (dry run)' }));
      expect(await screen.findByRole('heading', { name: 'Dry run: 3 grants checked' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Sample of grants to revoke' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
      await user.click(screen.getByRole('button', { name: 'Revoke batch 1 of 1 (1 grant)' }));
      expect(await screen.findByRole('dialog')).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });

  test('an identity opened from the Identities list is axe-clean, with every fact read and the role action chosen (caea70ef)', async () => {
    // Card caea70ef. The detail page as an administrator meets it: the
    // directory facts, a Connector with a credential and its scopes, a grant,
    // the audit rows, and the role action with a role chosen and explained.
    const owner = { id: '12121212-1212-4212-8212-121212121212', handle: 'owner', displayName: 'Owner', kind: 'human', status: 'active', role: 'admin' };
    const connector = {
      id: 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd', handle: 'tester-laptop', displayName: null, kind: 'service',
      status: 'active', role: null, parentPrincipalId: grantsHolder.id,
    };
    grantsFixture = {
      me: owner,
      principals: [owner, grantsHolder, connector],
      grants: [{
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', granteeType: 'principal', granteeId: grantsHolder.id,
        resourceType: 'phase', resourceId: null, verb: 'read', grantedByPrincipalId: null, expiresAt: null,
        createdAt: '2026-08-13T12:00:00.000Z', origin: 'manual',
      }],
      credentials: [{
        id: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1', keyId: 'k1smoke', label: 'laptop', scopes: ['tasks:read', 'tasks:write'],
        createdAt: '2026-08-13T12:00:00.000Z', expiresAt: null, revokedAt: null, lastUsedAt: null, graceUntil: null, transport: 'mcp',
      }],
    };
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter initialEntries={[`/settings/principals?identity=${grantsHolder.id}`]}>
        <main>
          <Routes><Route path="/settings/principals" element={<PrincipalsPage />} /></Routes>
        </main>
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'tester' })).toBeTruthy();
    expect((await screen.findAllByText('k1smoke')).length).toBeGreaterThan(0);
    expect(await screen.findByText('read on every phase')).toBeTruthy();
    await user.selectOptions(await screen.findByLabelText(/New role/), 'editor');
    expect(describeViolations(await auditOf(container))).toBe('');
  });

  // Card 0ac41d40. The Agent sessions page with its new controls in use: the
  // "Show N short sessions" toggle PRESSED (a toggle button names its state
  // through aria-pressed and its rule through aria-describedby), a Reporter
  // and a Product chosen in the labelled selects, and "Load more" shown.
  test('the Agent sessions page is axe-clean with the short-session toggle pressed, a filter set and Load more shown (0ac41d40)', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/sessions']}>
          <main><SessionsPage /></main>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const toggle = await screen.findByRole('button', { name: 'Show 2 short sessions' });
    expect(describeViolations(await auditOf(container))).toBe('');

    await user.click(toggle);
    expect((await screen.findByRole('button', { name: 'Show 2 short sessions', pressed: true }))
      .getAttribute('aria-describedby')).toBe('telemetry-short-definition');
    await user.selectOptions(screen.getByLabelText('Reporter'), sessionsSourceFixture.connectorId);
    await user.click(within(screen.getByRole('group', { name: 'Reporting channel filters' })).getByRole('button', { name: /^Claude Code\b/i }));
    expect((screen.getByLabelText('Reporter') as HTMLSelectElement).value).toBe(sessionsSourceFixture.connectorId);
    expect(await screen.findByRole('button', { name: /Load more sessions/ })).toBeTruthy();
    expect(describeViolations(await auditOf(container))).toBe('');
  });


  // Card 1fd5de08, line 1 (E428): the Knowledge search console as a reader meets it -
  // a narrowed source selection with its compartments, a partial answer with
  // an unavailable source, two results with their source and score, one
  // explain view open, and the shared side-panel reader open on a cited
  // revision - axe-clean at desktop width and at 375 px.
  test.each([1280, 375])('the Knowledge search console with results, an explain view and the reader open is axe-clean at %ipx (F14)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/knowledge/KnowledgeReader.css']);
    document.head.appendChild(style);
    const notes = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const files = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    knowledgeFixture = {
      sources: [
        { id: notes, name: 'Team notes', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
        { id: files, name: 'Design files', slug: 'design-files', claimsMode: 'asserted', compartments: ['design'] },
      ],
      answer: {
        coverage: {
          consulted: [notes, files], answered: [notes], timedOut: [], unavailable: [{ id: files, reason: 'transport' }],
          refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [],
          searchedCategories: [{ id: notes, categories: ['relaybrain:note'] }, { id: files, categories: 'all' }],
          archive: { included: false, declaredBy: [] },
        },
        groups: [{ sourceId: notes, sourceSlug: 'team-notes', results: [
          { handle: 'kh.one', title: 'Release gate decision', snippet: 'The release gate is fast CI plus a rehearsal.', contentKind: 'docs',
            category: 'relaybrain:note', compartment: { id: 'c-1', label: 'Shared' }, score: 0.82, updatedAt: '2026-10-20T08:00:00.000Z' },
          { handle: 'kh.two', title: 'A second note with a much longer title that has to wrap at a narrow width', snippet: 'Unrelated words.',
            contentKind: 'docs', category: 'relaybrain:note', compartment: { id: 'c-1', label: 'Shared' }, score: 0.4, parentHandle: 'kh.parent' },
        ] }],
        auditRef: 'ka_' + 'b'.repeat(32),
      },
      content: {
        protocol_version: 2, status: 'content', content_base64: btoa('# Release gate. Fast CI plus a rehearsal.'),
        sha256: 'c'.repeat(64), offset: 0, byteLength: 40, totalBytes: 40, truncated: false,
        provenance: { sourceId: notes, compartment: { id: 'c-1', label: 'Shared' }, contentKind: 'docs', category: 'relaybrain:note' },
        retrieval: { status: 'complete', reasons: [] }, auditRef: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      },
    };
    const user = userEvent.setup();
    try {
      const { container } = render(<MemoryRouter initialEntries={['/knowledge']}><KnowledgePage /></MemoryRouter>);
      await screen.findByText(/^Searching /);
      await user.click(screen.getByRole('button', { name: /^Sources:/ }));
      await user.click(screen.getByLabelText('All authorized'));
      expect(screen.getByText('Compartments: design')).toBeTruthy();
      await user.click(screen.getByLabelText('Team notes'));
      await user.click(screen.getByLabelText('Design files'));
      await user.type(screen.getByLabelText('Search knowledge'), 'release gate');
      await user.click(screen.getByRole('button', { name: 'Search' }));
      const coverage = await screen.findByLabelText('Search coverage');
      expect(coverage.textContent).toContain('Design files: unavailable (transport');
      expect(screen.getAllByText('Rank 1')).toHaveLength(1);
      await user.click(screen.getByRole('button', { name: 'Why this matched: Release gate decision' }));
      expect(screen.getByText(/Found in the title or snippet/)).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
      await user.click(screen.getByRole('button', { name: 'Release gate decision' }));
      const reader = await screen.findByRole('dialog', { name: 'Release gate decision' });
      await within(reader).findByText(/Fast CI plus a rehearsal/);
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
  // E583: the compact Search tab - one search row, the filter chips, a chip popover
  // open with its Request a change footer, the info tip shown and Source status
  // opened - axe-clean at desktop width and at 375 px.
  test.each([1280, 375])('the compact Knowledge Search tab with a chip popover, the info tip and Source status open is axe-clean at %ipx (E583)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/ui/ChipPopover.css', 'components/knowledge/KnowledgeStatus.css']);
    document.head.appendChild(style);
    const notes = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const files = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    knowledgeFixture = {
      sources: [
        { id: notes, name: 'Team notes with a long name that has to wrap at a narrow width', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
        { id: files, name: 'Design files', slug: 'design-files', claimsMode: 'asserted', compartments: ['design'] },
      ],
      answer: {}, content: {},
    };
    const user = userEvent.setup();
    try {
      const { container } = render(<MemoryRouter initialEntries={['/knowledge']}><KnowledgePage /></MemoryRouter>);
      await screen.findByText(/^Searching /);
      expect(describeViolations(await auditOf(container))).toBe('');
      await user.click(screen.getByRole('button', { name: 'Include archive' }));
      await user.click(screen.getByRole('button', { name: 'Source status' }));
      await user.click(screen.getByRole('button', { name: 'Where this query goes' }));
      expect(screen.getByRole('tooltip').hidden).toBe(false);
      await user.click(screen.getByRole('button', { name: /^Sources:/ }));
      await user.click(screen.getByLabelText('All authorized'));
      expect(screen.getByRole('dialog', { name: 'Sources' })).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
  // F14 line 3 (E497, slice F14-3a): the Knowledge Sources tab as an administrator
  // meets it - a source registered by hand and one registered through Services,
  // the settings the core holds as names, the registration state with its
  // fingerprint caveat, reachability in words and the plugin line - axe-clean at
  // desktop width and at 375 px, and the same tab as an ordinary person meets it.
  test.each([[1280, true], [375, true], [1280, false], [375, false]])('the Knowledge Sources tab at %ipx (administrator: %s) is axe-clean (F14 line 3)', async (width, administrator) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/knowledge/KnowledgeSources.css']);
    document.head.appendChild(style);
    const hand = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const registered = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    const owner = (slug: string) => ({
      queryEndpoint: `https://${slug}.example.org/knowledge/search`, getEndpoint: `https://${slug}.example.org/knowledge/get`, writeEndpoint: null,
      credentialReference: `knowledge-source/${slug}`, credentialResolves: slug === 'team-notes', claimsMode: 'asserted', subjectMode: 'pairwise',
      relevantGroups: [], allowedNetworks: ['100.64.0.0/24'],
    });
    knowledgeFixture = {
      sources: [
        { id: hand, name: 'Team notes with a long name that has to wrap at a narrow width', slug: 'team-notes', description: 'Notes kept by the team.', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
      ],
      administration: administrator ? [
        { id: hand, slug: 'team-notes', name: 'Team notes with a long name that has to wrap at a narrow width', description: 'Notes kept by the team.', inProcess: false,
          registrationOrigin: 'by-hand', protocolVersion: 2, compartmentMode: 'dynamic-opaque', categories: ['relaybrain:note'], classes: [], compartments: [],
          ownerPlane: owner('team-notes'), registration: null },
        { id: registered, slug: 'design-files', name: 'Design files', description: '', inProcess: false,
          registrationOrigin: 'services', protocolVersion: 2, compartmentMode: 'dynamic-opaque', categories: ['relaybrain:note'], classes: [], compartments: [],
          ownerPlane: owner('design-files'),
          registration: {
            fingerprint: { display: 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89', confirmation: 'typed', confirmedAt: '2026-10-20T08:00:00.000Z' },
            channel: { resolves: false }, operatorSteps: [{ id: 'place-channel-bearer', done: false, text: 'x' }],
            lifecycleExport: { configured: true, keyRecorded: false },
          } },
      ] : undefined,
      answer: {}, content: {},
      status: {
        schemaVersion: 'rh.knowledge-source.status/1', sourceId: hand, audience: administrator ? 'estate' : 'own', windowDays: 7,
        windowStart: '2026-10-18T00:00:00.000Z', recordedBy: 'As recorded by the core; a search whose audit write failed is not counted.',
        reached: { searches: 5, gets: 2, lastAt: '2026-10-24T10:00:00.000Z' }, sourceFailure: { searches: 1, gets: 0, lastAt: '2026-10-23T09:00:00.000Z' },
        refusedForCaller: { searches: 2, gets: 0, lastAt: null },
      },
    };
    const user = userEvent.setup();
    try {
      const { container } = render(<MemoryRouter initialEntries={['/knowledge']}><KnowledgePage /></MemoryRouter>);
      await screen.findByText(/^Searching /);
      await user.click(screen.getByRole('tab', { name: 'Sources' }));
      // Owner ruling E622: a person who is not an administrator reads "Sources I can use", with why and Request access.
      expect(await screen.findByRole('heading', { name: administrator ? 'Sources' : 'Sources I can use' })).toBeTruthy();
      expect((await screen.findAllByText('5 searches and 2 reads')).length).toBeGreaterThan(0);
      if (!administrator) expect(screen.getAllByRole('button', { name: /^Request access to / }).length).toBeGreaterThan(0);
      if (administrator) {
        expect(screen.getByText('Registered by hand')).toBeTruthy();
        expect(screen.getByText(/Checked by a person at registration, not at each connection/)).toBeTruthy();
      }
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
  // F14 line 3 (E497, slice F14-3c): the status panel's recorded figures, opened,
  // as an administrator (every caller's searches) and as anybody else (their
  // own) meets them - the seven-day table, a source with a share and a refusal,
  // a source nobody asked and a long name - axe-clean at desktop width and at
  // 375 px.
  test.each([[1280, 'estate'], [375, 'estate'], [1280, 'own'], [375, 'own']])('the Knowledge recorded figures at %ipx (audience: %s) are axe-clean (F14 line 3)', async (width, audience) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/knowledge/KnowledgeStatus.css']);
    document.head.appendChild(style);
    const notes = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const files = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    const long = 'Team notes with a long name that has to wrap at a narrow width';
    const zero = { searches: 0, gets: 0 };
    knowledgeFixture = {
      sources: [
        { id: notes, name: long, slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
        { id: files, name: 'Design files', slug: 'design-files', claimsMode: 'asserted', compartments: ['design'] },
      ],
      answer: {}, content: {},
      statistics: {
        success: true, schemaVersion: 'rh.knowledge.statistics/1', audience, windowDays: 7, timeZone: 'UTC',
        windowStart: '2026-10-21T00:00:00.000Z', recordedBy: 'As recorded by the core; a search whose audit write failed is not counted.',
        days: ['2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27']
          .map((date, i) => ({ date, queries: [0, 3, 12, 0, 1, 140, 7][i] })),
        sources: [
          { sourceId: notes, name: long, inProcess: false, reached: { searches: 120, gets: 30 }, sourceFailure: { searches: 9, gets: 1 },
            refusedForCaller: { searches: 4, gets: 0 }, shareReached: 0.9375 },
          { sourceId: files, name: 'Design files', inProcess: false, reached: zero, sourceFailure: zero, refusedForCaller: zero, shareReached: null },
        ],
      },
    };
    try {
      const { container } = render(<MemoryRouter initialEntries={['/knowledge']}><KnowledgePage /></MemoryRouter>);
      await screen.findByText(/^Searching /);
      fireEvent.click(await screen.findByRole('button', { name: 'Source status' }));
      const panel = await screen.findByRole('region', { name: 'Source status' });
      fireEvent.click(within(panel).getByRole('button', { name: 'Show recorded figures' }));
      expect(await within(panel).findByRole('table')).toBeTruthy();
      expect(within(panel).getByText('Queries per day: 163 in 7 days')).toBeTruthy();
      expect(within(panel).getByText('Not asked in 7 days.')).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
  // F14 line 3 (E497, slice F14-3b): the Knowledge Access tab as an administrator
  // meets it - two sources to choose from, a stale snapshot, a delivered and an
  // undelivered grant, a Project outside the export, the consent count and the
  // shared-writer panel - and as a Project owner meets it, axe-clean at desktop
  // width and at 375 px.
  test.each([[1280, true], [375, true], [1280, false], [375, false]])('the Knowledge Access tab at %ipx (administrator: %s) is axe-clean (F14 line 3)', async (width, administrator) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/knowledge/KnowledgeSources.css', 'components/knowledge/KnowledgeAccess.css']);
    document.head.appendChild(style);
    const notes = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const design = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    const long = 'Team notes with a long name that has to wrap at a narrow width';
    knowledgeFixture = {
      sources: [], answer: {}, content: {},
      administration: [
        { id: notes, slug: 'team-notes', name: long, inProcess: false, registrationOrigin: 'by-hand', ownerPlane: null, registration: null },
        { id: design, slug: 'design-files', name: 'Design files', inProcess: false, registrationOrigin: 'services', ownerPlane: null, registration: null },
      ],
    };
    sharedWritersFixture = {
      success: true, source: { id: notes, slug: 'team-notes', name: long }, scope: 'organisation', youCanWrite: false,
      writers: [{ accountId: 'p-grace', label: 'Grace Hopper', active: true, addedBy: { id: 'me', label: 'Ada' }, addedAt: '2026-10-16T09:00:00.000Z',
        reason: 'Maintains the organisation runbooks.', expiresAt: null, approvalId: null, origin: 'direct' }],
    };
    const grant = (label: string, delivered: boolean) => (administrator
      ? { subject: { type: 'account', id: `id-${label}`, label }, operation: 'read', addedBy: { kind: 'person', id: 'me', label: 'Ada' },
        addedAt: '2026-10-20T10:00:00.000Z', expiresAt: '2026-12-20T10:00:00.000Z',
        approval: { id: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3', export: delivered ? 'applied' : 'stalled', generation: delivered ? 7 : null },
        delivered, notDeliveredReason: delivered ? null : 'subject-not-exported' }
      : { subject: { type: 'account', label }, operation: 'read', addedBy: 'person', expiresAt: null, approvalId: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3' });
    knowledgeAccessFixture = {
      success: true, schemaVersion: 'rh.knowledge-source.access/1', sourceId: notes, viewer: administrator ? 'administrator' : 'owner',
      export: { live: true, recordedAt: '2026-10-26T10:00:00.000Z', stale: true, staleAfterSeconds: 60, projectSelection: 'explicit',
        ...(administrator ? { accountSelection: { mode: 'explicit', count: 3 } } : {}) },
      projects: [
        { id: 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4', name: 'Launch plan for the autumn release, a long Project name', active: true, exported: true,
          grants: [grant('Grace Hopper', true), grant('Alan Turing', false)] },
        { id: 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5', name: 'Archive', active: false, exported: false, grants: [] },
      ],
      truncated: false,
      ...(administrator ? { personalConsents: { count: 2 } } : {}),
      sharedWriters: { scope: 'organisation', writers: [{ accountId: 'p-grace', label: 'Grace Hopper' }] },
    };
    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/knowledge']}>
          <main className="knowledge-page">
            <h1>Knowledge</h1>
            <KnowledgeAccess viewer={administrator ? 'administrator' : 'owner'} sources={[{ id: notes, name: long }, { id: design, name: 'Design files' }]} />
          </main>
        </MemoryRouter>,
      );
      expect(await screen.findByRole('heading', { name: 'Launch plan for the autumn release, a long Project name' })).toBeTruthy();
      if (administrator) {
        expect(screen.getByText('Delivered: no, the Account is not exported')).toBeTruthy();
        expect(await screen.findByRole('list', { name: 'Accounts that can write the shared area' })).toBeTruthy();
      } else {
        expect(screen.getByRole('region', { name: 'Shared-area writers' })).toBeTruthy();
      }
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      sharedWritersFixture = null;
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
  // Card 1fd5de08, line 2 (E428, E124): the Knowledge status panel after one
  // partial search - the totals, a source that answered with one dated and one
  // undated result, a source that was unavailable, and the "Not shown here"
  // list of figures the core never receives - axe-clean at desktop width and
  // at 375 px.
  test.each([1280, 375])('the Knowledge status panel after a partial search is axe-clean at %ipx (F14 line 2)', async (width) => {
    const restoreWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: mediaMatches(query, width), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
    const style = document.createElement('style');
    style.textContent = cardStylesAt(width, ['index.css', 'pages/KnowledgePage.css', 'components/knowledge/KnowledgeStatus.css']);
    document.head.appendChild(style);
    const notes = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const files = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    knowledgeFixture = {
      sources: [
        { id: notes, name: 'Team notes with a long name that has to wrap at a narrow width', slug: 'team-notes', claimsMode: 'asserted', protocol_version: 2, compartment_mode: 'dynamic-opaque', categories: ['relaybrain:note'] },
        { id: files, name: 'Design files', slug: 'design-files', claimsMode: 'asserted', compartments: ['design'] },
      ],
      answer: {
        coverage: {
          consulted: [notes, files], answered: [notes], timedOut: [], unavailable: [{ id: files, reason: 'transport' }],
          refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [],
          searchedCategories: [{ id: notes, categories: 'all' }, { id: files, categories: 'all' }],
          archive: { included: false, declaredBy: [] },
        },
        groups: [{ sourceId: notes, sourceSlug: 'team-notes', results: [
          { handle: 'kh.one', title: 'Release gate decision', snippet: 'Fast CI plus a rehearsal.', contentKind: 'docs',
            compartment: { id: 'c-1', label: 'Shared' }, score: 0.82, updatedAt: '2026-10-20T08:00:00.000Z' },
          { handle: 'kh.two', title: 'Undated note', snippet: 'No update time.', contentKind: 'docs', compartment: 'c-2', score: 0.4 },
        ] }],
        auditRef: 'ka_' + 'b'.repeat(32),
      },
      content: {},
    };
    try {
      const { container } = render(<MemoryRouter initialEntries={['/knowledge']}><KnowledgePage /></MemoryRouter>);
      await screen.findByText(/^Searching /);
      fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'release gate' } });
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      await screen.findByLabelText('Search coverage');
      fireEvent.click(screen.getByRole('button', { name: 'Source status' }));
      const panel = screen.getByRole('region', { name: 'Source status' });
      expect(within(panel).getByText('Unavailable (transport).')).toBeTruthy();
      expect(within(panel).getByText('Not shown here')).toBeTruthy();
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      style.remove();
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: restoreWidth });
    }
  });
});

describe('the CLI hand-off confirmation page (CLI step-up design section 4.2, slice CS-3)', () => {
  const id = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
  const grantId = '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e';
  const handoff = {
    id, kind: 'act', act: 'grant.revoke', method: 'DELETE', route: `/grants/${grantId}`, state: 'pending',
    expiresAt: '2026-11-02T10:05:00.000Z', request: {}, bodyDigest: '0123456789abcdef',
    stepUp: { action: 'grant.revoke', targetId: grantId }, pairingPhrase: 'amber falcon river', typedBack: true,
    requestedBy: {
      principalId: 'c0ffee00-0000-4000-8000-000000000001', handle: 'conn-terminal', displayName: null,
      credentialId: 'c0ffee00-0000-4000-8000-000000000002', credentialLabel: 'laptop key', requesterFlagSince: null,
      sourceIp: '203.0.113.9', clientVersion: '1.0.0', clientLabelAsDescribed: null,
    },
    requesterIsFiler: false,
  };
  const target = { status: 'found', renderer: 'grant-revoke', view: { results: [
    { id: grantId, verdict: 'effective', reason: 'gives access', grant: { granteeId: 'c0ffee00-0000-4000-8000-000000000003', resourceType: 'task', resourceId: null, verb: 'read' } },
  ], idSetHash: 'grant-ids-v1:00' } };

  test('pending, with the step-up dialog open', async () => {
    const mocked = vi.mocked(authenticatedFetch);
    const original = mocked.getMockImplementation();
    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/auth/cli-handoffs/${id}`)) return new Response(JSON.stringify({ success: true, handoff, target }), { status: 200 });
      if (url.endsWith('/auth/step-up/methods')) return new Response(JSON.stringify({ methods: ['password'] }), { status: 200 });
      return new Response('{}', { status: 404 });
    });
    try {
      const { container } = render(
        <MemoryRouter initialEntries={[`/cli-handoff/${id}`]}>
          <Routes><Route path="/cli-handoff/:id" element={<CliHandoffPage />} /></Routes>
        </MemoryRouter>,
      );
      await screen.findByRole('heading', { name: 'Confirm a request from your terminal' });
      expect(describeViolations(await auditOf(container))).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      await screen.findByLabelText('Password');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });
});

// Card c3853d59 (owner ruling E832): the Phases list with its reorder controls.
describe('the Phases list with reorder controls (c3853d59)', () => {
  test('is axe-clean with the drag handles and Move up / Move down shown, and after a keyboard move', async () => {
    const mocked = vi.mocked(authenticatedFetch);
    const original = mocked.getMockImplementation();
    const phases = ['Substrate', 'Gate', 'Release'].map((name, index) => ({
      id: `c3853d59-0000-4000-8000-00000000000${index}`, projectId: 'p1', name, goal: index === 0 ? 'One predicate' : null,
      status: 'todo', position: index, revision: `rev-${index}`, createdAt: '2026-11-11T00:00:00Z', updatedAt: '2026-11-11T00:00:00Z',
    }));
    mocked.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/projects/p1/phases/reorder')) {
        const order: string[] = JSON.parse(String(init?.body)).order;
        return new Response(JSON.stringify({ success: true, projectId: 'p1', order, moved: order,
          phases: order.map((id, index) => ({ ...phases.find(phase => phase.id === id)!, position: index })) }), { status: 200 });
      }
      if (url.includes('/projects/p1/phases')) return new Response(JSON.stringify({ success: true, phases, viewer: { canReorder: true } }), { status: 200 });
      if (url.endsWith('/projects/p1')) return new Response(JSON.stringify({ success: true, project: { id: 'p1', name: 'Fixture' } }), { status: 200 });
      return new Response('{}', { status: 404 });
    });
    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/projects/p1/phases']}>
          <Routes><Route path="/projects/:id/phases" element={<PhasesPage />} /></Routes>
        </MemoryRouter>,
      );
      await screen.findByRole('button', { name: 'Move Substrate down' });
      expect(describeViolations(await auditOf(container))).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'Move Substrate down' }));
      await waitFor(() => expect((screen.getByRole('button', { name: 'Move Substrate down' }) as HTMLButtonElement).disabled).toBe(false));
      expect(container.querySelector('[aria-live="polite"][aria-atomic="true"]')?.textContent).toBe('Moved Substrate to position 2 of 3.');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });
});


describe('the local knowledge graph page (slice G5, backlinks and graph design v1 section 3.7)', () => {
  test('is axe-clean in both the SVG canvas view and the one-tab accessible list view', async () => {
    const mocked = vi.mocked(authenticatedFetch);
    const original = mocked.getMockImplementation();
    const srcId = '00000000-0000-4000-8000-00000000a119';
    const shared = { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' };
    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/knowledge-sources')) {
        return new Response(JSON.stringify({
          sources: [{ id: srcId, name: 'Vault', claimsMode: 'asserted', notes: { protocol_version: 1, neighbourhood: true, edges: true } }],
        }), { status: 200 });
      }
      if (url.includes('/knowledge-contents/neighbourhood')) {
        return new Response(JSON.stringify({
          sourceId: srcId,
          start: { handle: 'kh.seed', noteId: 'nid-seed', title: 'Seed Hub', contentKind: 'docs', category: 'relaybrain:note-moc', compartment: shared },
          nodes: [
            { handle: 'kh.peer', noteId: 'nid-peer', title: 'Linked Decision', contentKind: 'docs', category: 'relaybrain:note-decision', compartment: shared, depth: 1, linked: true, backlinked: false },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }), { status: 200 });
      }
      if (url.includes('/knowledge-contents/edges')) {
        return new Response(JSON.stringify({
          sourceId: srcId,
          edges: [{ from: 'kh.seed', to: 'kh.peer' }],
          retrieval: { status: 'complete', reasons: [] },
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const createWorker = () => {
      const w = {
        onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
        onerror: null as ((event: ErrorEvent) => void) | null,
        postMessage(msg: { seq: number; input: Parameters<typeof computeKnowledgeGraphLayout>[0] }) {
          queueMicrotask(() => {
            w.onmessage?.({ data: { seq: msg.seq, ok: true, result: computeKnowledgeGraphLayout(msg.input) } } as MessageEvent);
          });
        },
        terminate() {},
      };
      return w;
    };

    try {
      const { container } = render(
        <MemoryRouter initialEntries={[`/knowledge/graph?s=${srcId}&h=kh.seed`]}>
          <Routes>
            <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={createWorker} />} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByText('2 notes · 1 link shown');
      expect(describeViolations(await auditOf(container))).toBe('');
      fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
      await screen.findByLabelText('Accessible graph list view');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });
});


describe('Blueprint delete confirmation dialog (E1026)', () => {
  test('is axe-clean on BlueprintsPage and with the delete dialog open', async () => {
    const mocked = vi.mocked(authenticatedFetch);
    const original = mocked.getMockImplementation();
    const draftBp = {
      id: '00000000-0000-4000-8000-00000000b100',
      key: 'unused-draft',
      version: 1,
      name: 'Unused Draft',
      summary: 'Draft summary',
      tags: ['draft'],
      status: 'draft',
      canDelete: true,
      deleteBlockedReason: null,
      instantiationCount: 0,
      parameters: [],
      references: [],
      target: { mode: 'new-project', project: { name: 'Draft Project' } },
      counts: { phases: 0, tasks: 1, humanGates: 0 },
      projection: 'read',
      availableActions: ['edit', 'submit', 'delete'],
      document: {
        schemaVersion: 'rh.blueprint/1.0',
        blueprint: { key: 'unused-draft', version: 1, name: 'Unused Draft', summary: 'Draft summary', tags: ['draft'], provenance: 'human-authored' },
        target: { mode: 'new-project', project: { name: 'Draft Project' } },
        parameters: [],
        references: [],
        phases: [],
        tasks: [{ key: 't1', title: 'Task 1', status: 'ideas', priority: 'normal', roles: {} }],
        humanGates: [],
        reports: [],
        dependencies: [],
      },
    };
    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/blueprints')) {
        return new Response(JSON.stringify({ success: true, blueprints: [draftBp] }), { status: 200 });
      }
      if (url.includes(`/blueprints/${draftBp.id}`)) {
        return new Response(JSON.stringify({ success: true, blueprint: draftBp }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/blueprints']}>
          <Routes>
            <Route path="/blueprints" element={<BlueprintsPage />} />
          </Routes>
        </MemoryRouter>,
      );
      const deleteBtn = await screen.findByRole('button', { name: 'Delete Unused Draft' });
      expect(describeViolations(await auditOf(container))).toBe('');
      fireEvent.click(deleteBtn);
      const dialog = screen.getByRole('dialog');
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(describeViolations(await auditOf(document.body))).toBe('');
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });
});

describe('F9 Tool Registry pages (ToolsPage & AdminToolsPage)', () => {
  test('ToolsPage with built-ins, connectors, detail drawer, and AdminToolsPage are axe-clean', async () => {
    const mocked = vi.mocked(authenticatedFetch);
    const original = mocked.getMockImplementation();
    const SVC_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
    const sampleTools = {
      success: true,
      builtins: [{
        origin: 'builtin_operation',
        id: 'relayhall_task_list',
        name: 'relayhall_task_list',
        description: 'Read board tasks',
        plane: 'introspection',
        effect: 'read',
        requiredScope: 'tasks:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
        isEnabled: true,
        linkedSkills: [],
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
        isEnabled: false,
        hasSettingsRow: true,
        ownerPrincipalId: null,
        revision: 'r1',
        units: [{
          unitRef: 'deploy-web',
          kind: 'template',
          title: 'Deploy Web',
          description: 'Deploy web service',
          version: '1.0.0',
          tags: ['prod'],
          roles: ['implementer'],
          inputs: [{ name: 'env', type: 'string', required: true, description: 'Target env' }],
          schemaOrigin: 'declared',
          linkedSkills: [],
        }],
        legacyListedTools: [{ name: 'old-tool', description: 'Legacy', status: 'listed_not_runnable' }],
      }],
    };
    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return new Response(JSON.stringify({ success: true, principal: { id: 'u1', role: 'admin', handle: 'ada' }, scopes: ['root'] }), { status: 200 });
      }
      if (url.endsWith('/tools/settings/manager-group')) {
        return new Response(JSON.stringify({ success: true, settings: { managerGroupPrincipalId: null, managerGroupName: null, revision: 'r1', updatedByPrincipalId: null, updatedAt: '2026-11-27T00:00:00.000Z' } }), { status: 200 });
      }
      if (url.includes('/tools/connector%3Asem-prod%3Adeploy-web')) {
        return new Response(JSON.stringify({ success: true, origin: 'connector_unit', connector: sampleTools.connectors[0], unit: sampleTools.connectors[0].units[0] }), { status: 200 });
      }
      if (url.includes('/tools')) {
        return new Response(JSON.stringify(sampleTools), { status: 200 });
      }
      if (url.endsWith('/groups')) {
        return new Response(JSON.stringify({ success: true, groups: [] }), { status: 200 });
      }
      if (url.endsWith('/principals')) {
        return new Response(JSON.stringify({ success: true, principals: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/tools']}>
          <main>
            <Routes>
              <Route path="/tools" element={<ToolsPage />} />
              <Route path="/tools/:idOrSlug" element={<ToolDetailPage />} />
            </Routes>
          </main>
        </MemoryRouter>,
      );
      await screen.findByText('Deploy Web');
      expect(describeViolations(await auditOf(container))).toBe('');
      fireEvent.click(screen.getByRole('button', { name: /Add tool/i }));
      await screen.findByRole('dialog');
      expect(describeViolations(await auditOf(document.body))).toBe('');
      fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
      fireEvent.click(screen.getByRole('link', { name: 'Deploy Web' }));
      await screen.findByRole('heading', { name: 'Deploy Web' });
      expect(describeViolations(await auditOf(container))).toBe('');
      cleanup();

      const adminView = render(
        <MemoryRouter initialEntries={['/admin/tools']}>
          <main>
            <Routes>
              <Route path="/admin/tools" element={<AdminToolsPage />} />
            </Routes>
          </main>
        </MemoryRouter>,
      );
      await screen.findByRole('heading', { name: 'Tools' });
      expect(describeViolations(await auditOf(adminView.container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });


  test('AM2-3: AccessMapPage pipeline canvas and category controls pass axe-core structural checks', async () => {
    const original = vi.mocked(authenticatedFetch).getMockImplementation();
    const mocked = vi.mocked(authenticatedFetch);
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Ada', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };
    const taskNode = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Audit Access', status: 'todo', attrs: {} };

    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return new Response(JSON.stringify({ success: true, principal: { id: '11111111-1111-4111-8111-111111111111', role: 'admin', handle: 'ada', displayName: 'Ada' }, scopes: ['root'] }), { status: 200 });
      }
      if (url.endsWith('/principals')) {
        return new Response(JSON.stringify({ success: true, principals: [] }), { status: 200 });
      }
      if (url.includes('/access-map/categories')) {
        return new Response(JSON.stringify({
          success: true,
          node: aliceNode,
          categories: [{ category: 'member-of', edgeKind: 'member-of', label: 'Groups', nodeKinds: ['group'], count: 1, truncatedCount: false }],
          projection: 'root',
          evaluatedAt: '2026-12-02T04:15:00Z',
          semantics: 'Active-only map',
        }), { status: 200 });
      }
      if (url.includes('/access-map/neighbours')) {
        return new Response(JSON.stringify({
          success: true,
          node: aliceNode,
          nodes: [grpNode, taskNode],
          edges: [
            { id: 'member-of:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
            { id: 'owns:a->t', kind: 'owns', from: aliceNode.id, to: taskNode.id, attrs: {} },
          ],
          nextCursor: null,
          projection: 'root',
          evaluatedAt: '2026-12-02T04:15:00Z',
          semantics: 'Active-only map',
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/admin/access-map?view=canvas']}>
          <main>
            <Routes>
              <Route path="/admin/access-map" element={<AccessMapPage />} />
            </Routes>
          </main>
        </MemoryRouter>,
      );
      await screen.findByText(/Directional map:/);
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });

  test('AM2-8: AccessMapPage active simulation canvas (banner, summary card, dotted links, greyed gained category & ghost tiles) passes axe-core checks', async () => {
    const original = vi.mocked(authenticatedFetch).getMockImplementation();
    const mocked = vi.mocked(authenticatedFetch);
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Ada', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };

    mocked.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/principals/me')) {
        return new Response(JSON.stringify({ success: true, principal: { id: '11111111-1111-4111-8111-111111111111', role: 'admin', handle: 'ada', displayName: 'Ada' }, scopes: ['root'] }), { status: 200 });
      }
      if (url.endsWith('/principals')) {
        return new Response(JSON.stringify({ success: true, principals: [] }), { status: 200 });
      }
      if (url.includes('/access-map/categories')) {
        return new Response(JSON.stringify({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-02T10:00:00Z', semantics: 'Active-only map' }), { status: 200 });
      }
      if (url.includes('/access-map/neighbours')) {
        return new Response(JSON.stringify({
          success: true,
          node: aliceNode,
          nodes: [grpNode],
          edges: [{ id: 'member-of:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} }],
          nextCursor: null,
          projection: 'root',
          evaluatedAt: '2026-12-02T10:00:00Z',
          semantics: 'Active-only map',
        }), { status: 200 });
      }
      if (url.includes('/access-map/simulate/summary')) {
        return new Response(JSON.stringify({
          success: true,
          change: {
            kind: 'membership',
            group: { groupId: '22222222-2222-4222-8222-222222222222', name: 'Core Eng' },
            tier: 'use',
            candidate: { principalId: '11111111-1111-4111-8111-111111111111', label: 'Ada', template: 'account' },
          },
          mode: 'delta',
          canApply: true,
          numbersOnly: false,
          perType: [{ type: 'task', count: 1 }],
          actions: ['read'],
          semantics: 'Active-only map',
          evaluatedAt: '2026-12-02T10:00:00Z',
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/admin/access-map?view=canvas']}>
          <main>
            <Routes>
              <Route path="/admin/access-map" element={<AccessMapPage />} />
            </Routes>
          </main>
        </MemoryRouter>,
      );
      await screen.findByText('Core Eng');
      fireEvent.click(container.querySelector('article[data-node-id="group:22222222-2222-4222-8222-222222222222"]')!);
      fireEvent.change(screen.getByLabelText('Candidate Account UUID (optional)'), { target: { value: '11111111-1111-4111-8111-111111111111' } });
      fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }));
      await screen.findByTestId('access-map-simulation-banner');
      expect(describeViolations(await auditOf(container))).toBe('');
    } finally {
      if (original) mocked.mockImplementation(original);
    }
  });
});
