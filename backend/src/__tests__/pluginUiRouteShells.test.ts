/**
 * A PLUGIN UI ROUTE MAY NOT CLAIM A DASHBOARD SHELL (card 5f1e5cdb, slice
 * ADM-S1; design section 7.1 S1 and correction K11).
 *
 * The dashboard mounts plugin UI routes at `${route.path}/*` beside its own
 * routes, and React Router matches case-insensitively, so a manifest that
 * claims `/admin/...` or `/settings/...` would sit beside the Administration
 * or Settings shell and reach neither shell's guard. `validateManifest` was
 * checking `api.base_path` only; it now refuses such a `ui.routes[].path`,
 * one case per prefix, with a fixed refusal code. The SK-S2 follow-up made
 * the Skills pages (`/skills`, `/skills/new`, `/skills/<id>`) a third shell,
 * refused with the same code as `/admin` (last describe below).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PluginLoader, pluginUiRouteShellClaim } from '../services/PluginLoader';
import { PLUGIN_CONTRACT_REFUSALS, PluginContractError, pluginLoadRefusalReason, pluginPublicBasePath } from '../services/PluginHostContract';

describe('pluginUiRouteShellClaim', () => {
  it.each([
    ['/admin', '/admin'], ['/admin/', '/admin'], ['/admin/tools', '/admin'], ['/ADMIN/x', '/admin'], ['/Admin', '/admin'],
    ['admin/x', '/admin'], ['//admin', '/admin'],
    ['/settings', '/settings'], ['/settings/', '/settings'], ['/settings/agents', '/settings'], ['/Settings/Plugins', '/settings'],
    ['settings', '/settings'],
  ])('%s claims %s', (route, shell) => {
    expect(pluginUiRouteShellClaim(route)).toBe(shell);
  });

  // Segment prefix, never substring: `/ui/settings` (a live settings path on
  // the test environment) and `/api/admin` (a live allow rule) claim nothing.
  it.each(['/administration', '/admins/x', '/settingsx', '/settings-x', '/admin-tools', '/my-settings', '/tools',
    '/plugins/admin', '/content-engine', '/ui/settings', '/api/admin', '/ui/admin/settings',
    '/skillset', '/skills-x', '/my-skills', '/ui/skills', '/plugins/skills'])(
    '%s claims no shell', (route) => {
      expect(pluginUiRouteShellClaim(route)).toBeNull();
    },
  );
});

describe('PluginLoader.validateManifest refuses a shell route', () => {
  let directory: string;
  let logs: jest.SpyInstance[];
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-ui-shell-test-'));
    logs = ['log', 'warn', 'error'].map((name) => jest.spyOn(console, name as 'log').mockImplementation(() => {}));
  });
  afterEach(() => {
    for (const spy of logs) spy.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function load(routePath: string, patch: (manifest: any) => void = () => {}): Promise<PluginLoader> {
    const name = 'sample-plugin';
    const source = path.join(directory, name);
    fs.mkdirSync(source);
    const manifest: any = {
      schema_version: 'rh.plugin/1', name, version: '1.0.0', description: 'fixture',
      docker: { image: 'fixture:1', ports: {} },
      api: { base_path: pluginPublicBasePath(name), internal_port: 8080, health: '/health' },
      relayhall: { api_version: 1, trust: 'installed', capabilities: [] },
      ui: { enabled: true, routes: [{ path: routePath, proxy_to: '/ui' }] },
    };
    patch(manifest);
    fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify(manifest));
    const config = path.join(directory, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ plugins: [{ name, source, enabled: true }] }));
    const loader = new PluginLoader(config, 3_600_000);
    // Health is not under test; the probe would reach for a host that does not exist.
    jest.spyOn(loader as any, 'checkAllHealth').mockResolvedValue(undefined);
    await loader.initialize();
    loader.stop();
    return loader;
  }

  it.each(['/admin', '/admin/tools', '/Admin/Tools'])('refuses %s, with its own refusal code', async (routePath) => {
    const loader = await load(routePath);
    const plugin = loader.getPlugin('sample-plugin');
    expect(plugin?.healthy).toBe(false);
    expect(plugin?.error ?? '').not.toBe('');
    expect(loader.getPlugin('sample-plugin')?.manifest).toBeFalsy();
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.some((line) => line.includes('reason=PLUGIN_UI_ROUTE_RESERVED'))).toBe(true);
  });

  it.each(['/settings', '/settings/agents', '/settings/plugins/extra'])('refuses %s, with its own refusal code', async (routePath) => {
    const loader = await load(routePath);
    expect(loader.getPlugin('sample-plugin')?.healthy).toBe(false);
    expect(loader.getPlugin('sample-plugin')?.manifest).toBeFalsy();
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.some((line) => line.includes('reason=PLUGIN_UI_ROUTE_RESERVED'))).toBe(true);
  });

  /**
   * ONLY `ui.routes[].path` IS CHECKED. These are the fields the dashboard
   * mounts as its own routes (`${path}/*` beside the shells). A settings
   * entry's `path` and an `api.allow` rule's `path` are plugin-internal paths
   * behind the plugin's own namespace, and the live test environment has one of
   * each that a wider check would refuse (manifest read, 22 Nov).
   */
  it('admits plugin-internal paths: ui.settings[].path and api.allow[].path are not dashboard routes', async () => {
    const loader = await load('/content-engine', (manifest) => {
      manifest.api.allow = [
        { path: '/', methods: ['GET'], capability: 'view' },
        { path: '/ui/settings', methods: ['GET'], match: 'exact', capability: 'manage' },
        { path: '/api/admin', methods: ['GET'], match: 'prefix', capability: 'manage' },
        { path: '/settings', methods: ['GET'], match: 'exact', capability: 'manage' },
        { path: '/admin', methods: ['GET'], match: 'exact', capability: 'manage' },
      ];
      manifest.ui.settings = [
        { id: 'shared-options', label: 'Shared options', scope: 'deployment', path: '/ui/settings', capability: 'manage' },
        { id: 'plain-settings', label: 'Plain settings', scope: 'deployment', path: '/settings', capability: 'manage' },
        { id: 'plain-admin', label: 'Plain admin', scope: 'deployment', path: '/admin', capability: 'manage' },
      ];
    });
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.filter((line) => line.includes('plugin load failed'))).toEqual([]);
    const loaded = loader.getPlugin('sample-plugin')?.manifest;
    expect(loaded?.ui?.settings?.map((entry) => entry.path)).toEqual(['/ui/settings', '/settings', '/admin']);
    expect(loaded?.api?.allow?.map((rule: { path: string }) => rule.path)).toContain('/api/admin');
  });

  it.each(['/ui/settings', '/api/admin'])('admits the UI route %s: a segment prefix, never a substring', async (routePath) => {
    const loader = await load(routePath);
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.filter((line) => line.includes('plugin load failed'))).toEqual([]);
    expect(loader.getPlugin('sample-plugin')?.manifest?.ui?.routes?.map((route) => route.path)).toEqual([routePath]);
  });

  it('admits an ordinary route (the refusal is not a blanket one)', async () => {
    const loader = await load('/content-engine');
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.some((line) => line.includes('plugin load failed'))).toBe(false);
    expect(loader.getPlugin('sample-plugin')?.manifest?.ui?.routes?.map((route) => route.path)).toEqual(['/content-engine']);
  });

  it('the refusal code is in the closed set and classifies', () => {
    expect(PLUGIN_CONTRACT_REFUSALS).toContain('PLUGIN_UI_ROUTE_RESERVED');
    expect(pluginLoadRefusalReason(new Error('x'))).toBe('PLUGIN_LOAD_UNCLASSIFIED');
  });

  /**
   * THE SKILLS PAGES ARE A SHELL TOO (SK-S2 follow-up, K11). The dashboard
   * mounts `/skills`, `/skills/new` and the Skill detail pages; a plugin UI
   * route at or under `/skills` would sit beside them. It is refused at load
   * exactly as `/admin` is: the same error class, refusal code and message.
   */
  it('a /skills UI route is a shell claim, a segment prefix', () => {
    for (const route of ['/skills', '/skills/', '/skills/new', '/Skills/Terraform-Review', 'skills/x', '//skills']) {
      expect(pluginUiRouteShellClaim(route)).toBe('/skills');
    }
  });

  it('a plugin declaring a /skills route is refused at load with the same error as /admin', async () => {
    const refusal = (routePath: string): unknown => {
      const manifest: any = {
        schema_version: 'rh.plugin/1', name: 'sample-plugin', version: '1.0.0', description: 'fixture',
        docker: { image: 'fixture:1', ports: {} },
        api: { base_path: pluginPublicBasePath('sample-plugin'), internal_port: 8080, health: '/health' },
        relayhall: { api_version: 1, trust: 'installed', capabilities: [] },
        ui: { enabled: true, routes: [{ path: routePath, proxy_to: '/ui' }] },
      };
      try { (new PluginLoader(path.join(directory, 'unused.json'), 3_600_000) as any).validateManifest(manifest); }
      catch (err) { return err; }
      return null;
    };
    const admin = refusal('/admin/tools');
    expect(admin).toBeInstanceOf(PluginContractError);
    for (const routePath of ['/skills', '/skills/new', '/Skills/Terraform-Review']) {
      const skills = refusal(routePath);
      expect(skills).toBeInstanceOf(PluginContractError);
      expect(pluginLoadRefusalReason(skills)).toBe('PLUGIN_UI_ROUTE_RESERVED');
      expect(pluginLoadRefusalReason(skills)).toBe(pluginLoadRefusalReason(admin));
      expect((skills as Error).message).toBe((admin as Error).message);
    }

    // And through the whole load: refused, no manifest served, the same logged code.
    const loader = await load('/skills/terraform-review');
    expect(loader.getPlugin('sample-plugin')?.healthy).toBe(false);
    expect(loader.getPlugin('sample-plugin')?.manifest).toBeFalsy();
    const logged = logs.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')));
    expect(logged.some((line) => line.includes('reason=PLUGIN_UI_ROUTE_RESERVED'))).toBe(true);
  });
});
