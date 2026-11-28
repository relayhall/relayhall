/**
 * The CLI hand-off page's fail-closed model (CLI step-up design section 6.1,
 * N4; slice CS-3), pinned against the board's own registry text so the two
 * cannot drift: a kind or change target the board renders is one this page
 * renders, and one it does not is refused on both sides by name.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_DECISION_FIELDS, HANDOFF_ACT_WORDS, READ_HANDOFF_ACT, RENDERABLE_APPROVAL_KINDS, RENDERABLE_CHANGE_TARGET_TYPES,
  approvalRenderable, loopbackRedirect, targetVerdict,
} from './cliHandoff';

const HERE = dirname(fileURLToPath(import.meta.url));
const REGISTRY = readFileSync(join(HERE, '../../../../backend/src/utils/cliHandoffActs.ts'), 'utf-8');

/** The string literals of one `export const NAME = [ ... ] as const;` in the board's registry. */
function boardList(name: string): string[] {
  const match = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`).exec(REGISTRY);
  if (!match) throw new Error(`the board's registry no longer defines ${name}`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

describe('the page renders exactly what the board renders (section 6.1)', () => {
  it('the approval kinds are the board’s', () => {
    expect([...RENDERABLE_APPROVAL_KINDS]).toEqual(boardList('RENDERABLE_APPROVAL_KINDS'));
  });
  it('the change target types are the board’s', () => {
    expect([...RENDERABLE_CHANGE_TARGET_TYPES]).toEqual(boardList('RENDERABLE_CHANGE_TARGET_TYPES'));
  });
  it('no unrendered change target type is rendered', () => {
    const unrendered = boardList('UNRENDERED_CHANGE_TARGET_TYPES');
    expect(unrendered.length).toBeGreaterThan(0);
    for (const type of unrendered) expect(approvalRenderable({ kind: 'change', change: { targetType: type } }).ok).toBe(false);
  });
  it('the decision fields are the drawer’s, as the board lists them', () => {
    expect([...APPROVAL_DECISION_FIELDS]).toEqual(boardList('APPROVAL_APPROVE_FIELDS'));
  });
  it('every registry act and the read hand-off have words', () => {
    const acts = [...REGISTRY.matchAll(/name: '([a-z._-]+)', method:/g)].map((m) => m[1]);
    expect(acts.length).toBeGreaterThan(0);
    for (const act of [...acts, READ_HANDOFF_ACT]) expect(HANDOFF_ACT_WORDS[act], act).toBeTruthy();
  });
});

describe('targetVerdict fails closed', () => {
  const approval = { kind: 'grant', requestedScopes: [], requestedRules: [], accessRequest: {} };
  it('renders a known renderer and a renderable approval', () => {
    expect(targetVerdict({ status: 'found', renderer: 'approval-decision', view: { approval } }, 'act').show).toBe('render');
  });
  it.each([
    ['an unknown kind', { status: 'found', renderer: 'approval-decision', view: { approval: { ...approval, kind: 'hold' } } }, 'dashboard_only'],
    ['no approval at all', { status: 'found', renderer: 'approval-decision', view: {} }, 'dashboard_only'],
    ['an unknown renderer', { status: 'found', renderer: 'something-new', view: {} }, 'dashboard_only'],
    ['the read renderer on an act', { status: 'found', renderer: 'approvals-read', view: {} }, 'dashboard_only'],
    ['not renderable', { status: 'not_renderable', kind: 'x' }, 'dashboard_only'],
    ['not found', { status: 'not_found' }, 'not_found'],
    ['no target', null, 'not_found'],
    ['an unknown status', { status: 'odd' }, 'dashboard_only'],
  ])('%s', (_name, target, show) => {
    expect(targetVerdict(target as never, 'act').show).toBe(show);
  });
});

describe('loopbackRedirect follows only the accepted shape (section 4.1)', () => {
  const id = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  it.each([
    `http://127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    `http://[::1]:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
  ])('follows %s', (url) => {
    expect(loopbackRedirect(url, id)).toBe(url);
  });
  it.each([
    `https://127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    `http://localhost:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    `http://127.0.0.2:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    `http://127.0.0.1/relayhall-cli/callback?code=abc&handoff=${id}`,
    `http://127.0.0.1:4100/relayhall-cli/callback/x?code=abc&handoff=${id}`,
    `http://127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=${id}&next=x`,
    'http://127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=other',
    `http://u:p@127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    `javascript:alert(1)//127.0.0.1:4100/relayhall-cli/callback?code=abc&handoff=${id}`,
    42,
  ])('refuses %s', (url) => {
    expect(loopbackRedirect(url, id)).toBeNull();
  });
});
