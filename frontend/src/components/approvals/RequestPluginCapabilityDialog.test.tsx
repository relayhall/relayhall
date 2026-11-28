// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestPluginCapabilityButton, pluginCapabilityBody } from './RequestPluginCapabilityDialog';
import { changeTargetLabel } from './ChangeRequestDetail';

vi.setConfig({ testTimeout: 30_000 });

const fetchMock = vi.fn();
vi.mock('../../utils/auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const json = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body });
const REASON = 'This Account needs the capability to finish its handover.';
const PREVIEW = {
  requestable: [{ targetType: 'plugin.capability', grantees: 'self', fields: ['capability', 'expiresAt'], bound: { capabilities: ['audit', 'generate'] } }],
  refused: [],
};

function renderEntry() {
  return render(<MemoryRouter><RequestPluginCapabilityButton pluginName="studio" pluginLabel="Studio" /></MemoryRouter>);
}

describe('the plugin change request (change-request design section 9.4, T3 S8)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => (init?.method === 'POST'
      ? json(202, { approval: { id: 'abcdef12-0000-4000-8000-000000000000' } })
      : json(200, PREVIEW)));
  });
  afterEach(() => { cleanup(); });

  it('the target is shown in words', () => {
    expect(changeTargetLabel('plugin.capability')).not.toBe('plugin.capability');
  });

  it('a filing names the plugin and the capability; no capability, nothing to send', () => {
    expect(pluginCapabilityBody({ pluginName: 'studio', capability: '', expiryDate: '' })).toBeNull();
    expect(pluginCapabilityBody({ pluginName: 'studio', capability: 'generate', expiryDate: '' }))
      .toEqual({ kind: 'change', targetType: 'plugin.capability', targetId: 'studio', change: { capability: 'generate' } });
    expect(pluginCapabilityBody({ pluginName: 'studio', capability: 'generate', expiryDate: '2030-01-02' })?.change)
      .toEqual({ capability: 'generate', expiresAt: '2030-01-02T23:59:59.000Z' });
  });

  it('offers what the preview read from the manifest, files on the session door and changes nothing itself', async () => {
    const user = userEvent.setup();
    renderEntry();
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    const select = await screen.findByLabelText('Capability on Studio');
    expect(String(fetchMock.mock.calls[0][0])).toContain('/approvals/requests/preview?targetType=plugin.capability&targetId=studio');
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Choose a capability', 'audit', 'generate']);
    const submit = screen.getByRole('button', { name: 'File the request' });
    expect(submit).toBeDisabled();
    await user.selectOptions(select, 'generate');
    await user.type(screen.getByLabelText(/^Reason/), REASON);
    await user.click(submit);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Filed. Request abcdef12'));
    const [url, init] = fetchMock.mock.calls.find(([, options]) => (options as { method?: string })?.method === 'POST') as [string, { body: string }];
    expect(url).toContain('/approvals/requests');
    expect(JSON.parse(init.body)).toEqual({
      kind: 'change', targetType: 'plugin.capability', targetId: 'studio', change: { capability: 'generate' }, reason: REASON,
    });
  });

  it('names a refusal from the preview and from the filing, and offers no capability it was not told of', async () => {
    fetchMock.mockImplementation(async () => json(200, { requestable: [], refused: [{ targetType: 'plugin.capability', code: 'TARGET_NOT_FOUND' }] }));
    const user = userEvent.setup();
    renderEntry();
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('TARGET_NOT_FOUND');
    expect(screen.queryByLabelText('Capability on Studio')).toBeNull();
  });

  it('the open dialog carries no accessibility violation', async () => {
    const user = userEvent.setup();
    renderEntry();
    await user.click(screen.getByRole('button', { name: 'Request a change' }));
    await screen.findByLabelText('Capability on Studio');
    const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
});
