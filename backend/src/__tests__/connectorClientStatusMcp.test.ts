import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { dispatchInProcess } from '../mcp/inProcess';
import { MCP_TOOLS } from '../mcp/registry';
import { ConnectorClientDistributionService } from '../services/ConnectorClientDistributionService';

jest.mock('../mcp/inProcess', () => ({ dispatchInProcess: jest.fn() }));

test('connector client MCP status exposes every missing prerequisite even with zero platforms', async () => {
  const tool = MCP_TOOLS.find((candidate) => candidate.name === 'relayhall_connector_client_get')!;
  const dispatch = jest.mocked(dispatchInProcess);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-client-status-'));
  try {
    const status = new ConnectorClientDistributionService({
      signingKeyEnv: '',
      publisherKeyPath: path.join(tmpDir, 'absent'),
      bundlesDir: tmpDir,
    }).getStatus('windows-x64');
    dispatch.mockResolvedValue({ status: 200, body: status, headers: {} } as never);
    const ctx = { authorization: 'Bearer test', toolName: tool.name };
    const args = { platform: 'windows-x64' };
    const text = await tool.handler(args, ctx);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/connectors/client/status', query: args });
    expect(text).toMatch(/no signing key is set/i);
    expect(text).toMatch(/publisher verification key/i);
    expect(text).toMatch(/missing or incomplete client bundles.*windows-x64/i);
    expect(text).not.toContain('linux-x64');
    expect(text).not.toContain(tmpDir);
    expect(JSON.parse(await tool.handler({ ...args, response_format: 'detailed' }, ctx))).toEqual(status);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
