/**
 * NO PANEL IS MOUNTED ON TWO PAGES (card 94e78d19, slice ADM-S3; design "One
 * Administration area" v3, section 7.1 S3, "checked by a census of panel
 * component imports across pages").
 *
 * The Access manager was one page holding every access panel. Split, each
 * panel has exactly ONE home (design 3.2). This reads the whole frontend
 * source tree — every `.ts`/`.tsx` file outside tests and test fixtures — and
 * finds, for each panel the split moved, every file that MOUNTS it (a JSX
 * `<Panel`) and every page that IMPORTS it. Each must be exactly its home.
 * A second mount anywhere — a page that keeps a copy, a component that embeds
 * one — is named here by file.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Panel -> the one source file that mounts it (design 3.2). */
const HOMES: Record<string, string> = {
  RolePanel: 'pages/PrincipalsPage.tsx',
  SetPasswordPanel: 'pages/PrincipalsPage.tsx',
  GroupStewardsPanel: 'pages/GroupsPage.tsx',
  IdentityProviders: 'pages/DirectoryPage.tsx',
  GroupDirectoryBindings: 'pages/DirectoryPage.tsx',
  InventoryPanel: 'pages/AccessReviewPage.tsx',
  RemediationQueues: 'pages/AccessReviewPage.tsx',
  MintAgentPanel: 'pages/AccessManagerPage.tsx',
  WarrantRegistry: 'pages/AccessManagerPage.tsx',
  RevealPanel: 'pages/AccessManagerPage.tsx',
  // The approvals queue: the hub component, which both of its hosts render.
  ApprovalsQueue: 'components/approvals/ApprovalsHub.tsx',
  // Slice ADM-S4: plugin administration left Plugin settings for its one home.
  PluginAdministrationPanel: 'pages/AdminPluginsPage.tsx',
};

/** The file that DEFINES a panel may import nothing of itself; importing pages are the homes. */
const DEFINED_IN: Record<string, string> = {
  RolePanel: 'pages/AccessManagerPage.tsx',
  SetPasswordPanel: 'components/access/SetPasswordPanel.tsx',
  GroupStewardsPanel: 'components/access/GroupStewardsPanel.tsx',
  IdentityProviders: 'pages/AccessManagerPage.tsx',
  GroupDirectoryBindings: 'pages/AccessManagerPage.tsx',
  InventoryPanel: 'pages/AccessManagerPage.tsx',
  RemediationQueues: 'pages/AccessManagerPage.tsx',
  MintAgentPanel: 'pages/AccessManagerPage.tsx',
  WarrantRegistry: 'pages/AccessManagerPage.tsx',
  RevealPanel: 'pages/AccessManagerPage.tsx',
  ApprovalsQueue: 'components/approvals/ApprovalsQueue.tsx',
  PluginAdministrationPanel: 'components/plugins/PluginAdministrationPanel.tsx',
};

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__fixtures__' || entry.name === 'node_modules') continue;
      sources(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(path.relative(SRC, full).split(path.sep).join('/'));
    }
  }
  return out;
}

const FILES = sources(SRC);
const TEXT = new Map(FILES.map((file) => [file, fs.readFileSync(path.join(SRC, file), 'utf8')]));

/** Source with block and line comments removed — prose is not a mount. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const mountPattern = (name: string) => new RegExp(`<${name}(?=[\\s/>])`);

/** Files that mount `name` as JSX. */
function mountedIn(name: string): string[] {
  return FILES.filter((file) => mountPattern(name).test(withoutComments(TEXT.get(file)!)));
}

/** Page files under `pages/` that import `name` by an import statement. */
function importingPages(name: string): string[] {
  const imported = new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from`);
  return FILES.filter((file) => file.startsWith('pages/') && imported.test(TEXT.get(file)!));
}

describe('every split panel has exactly one home', () => {
  test('the census reads the tree (not vacuous)', () => {
    expect(FILES.length).toBeGreaterThan(200);
    for (const home of new Set(Object.values(HOMES))) expect(FILES, home).toContain(home);
  });

  test.each(Object.entries(HOMES))('%s is mounted only on %s', (name, home) => {
    expect(mountedIn(name), `${name} is mounted in`).toEqual([home]);
  });

  test.each(Object.entries(HOMES))('%s is imported by no page but its home', (name, home) => {
    const expected = home.startsWith('pages/') && home !== DEFINED_IN[name] ? [home] : [];
    expect(importingPages(name), `${name} is imported by`).toEqual(expected);
  });

  test('the old page component is gone, so nothing can mount the old Access manager', () => {
    expect(mountedIn('AccessManagerPage')).toEqual([]);
    expect(TEXT.get('pages/AccessManagerPage.tsx')).not.toMatch(/export const AccessManagerPage\b/);
  });

  test('the census catches a second mount and ignores prose (synthetic sources)', () => {
    const jsx = mountPattern('RolePanel');
    expect(jsx.test(withoutComments('      {ok && <RolePanel principals={principals} />}'))).toBe(true);
    expect(jsx.test(withoutComments('      <RolePanel\n        principals={principals}'))).toBe(true);
    expect(jsx.test(withoutComments('      <RolePanels />'))).toBe(false);
    expect(jsx.test(withoutComments('/** the <RolePanel> is the bulk view */'))).toBe(false);
  });
});
