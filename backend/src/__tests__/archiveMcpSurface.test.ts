import { toolByName } from '../mcp/registry';

describe('dedicated Task archive MCP surface', () => {
  test('publishes single and completed-only bulk archive plus bulk unarchive beside existing move and restore', () => {
    expect(toolByName('relayhall_task_archive')).toBeDefined();
    expect(toolByName('relayhall_task_archive_bulk')).toBeDefined();
    expect(toolByName('relayhall_task_move')).toBeDefined();
    expect(toolByName('relayhall_task_restore')).toBeDefined();
    expect(toolByName('relayhall_task_unarchive_bulk')).toBeDefined();
  });

  test('rejects malformed archive and bulk-unarchive arguments before dispatch', async () => {
    const single = toolByName('relayhall_task_archive')!;
    const bulk = toolByName('relayhall_task_archive_bulk')!;
    const unarchiveBulk = toolByName('relayhall_task_unarchive_bulk')!;
    const ctx = {} as Parameters<typeof single.handler>[1];
    const id = '11111111-1111-4111-8111-111111111111';
    await expect(single.handler({ task: 'short', idempotencyKey: 'archive-fixture-token-1' }, ctx))
      .rejects.toThrow('complete Task UUID');
    await expect(single.handler({ task: id, idempotencyKey: 'short' }, ctx))
      .rejects.toThrow('16–128');
    await expect(single.handler({ task: id, reason: '  ', idempotencyKey: 'archive-fixture-token-2' }, ctx))
      .rejects.toThrow('non-empty string');
    const idempotencyKey = 'archive-bulk-fixture-token';
    for (const tool of [bulk, unarchiveBulk]) {
      // Card 2bc7b303 (E960 item 3 / Gap C): the key is required and read first.
      await expect(tool.handler({ taskIds: [id] }, ctx)).rejects.toThrow('idempotencyKey');
      await expect(tool.handler({ taskIds: [id], idempotencyKey: 'short' }, ctx)).rejects.toThrow('16–128');
      await expect(tool.handler({ taskIds: [], idempotencyKey }, ctx)).rejects.toThrow('1–200');
      await expect(tool.handler({ taskIds: Array(201).fill(id), idempotencyKey }, ctx)).rejects.toThrow('1–200');
      await expect(tool.handler({ taskIds: [id, 'short'], idempotencyKey }, ctx)).rejects.toThrow('taskIds[1]');
      await expect(tool.handler({ taskIds: [id], reason: '  ', idempotencyKey }, ctx)).rejects.toThrow('non-empty string');
    }
  });
});
