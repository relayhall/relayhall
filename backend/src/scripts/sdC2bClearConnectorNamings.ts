/**
 * Manual operator CLI for SD-C2b (card 664044f6, Amendment 1 E1381, E1337/E1338).
 *
 * Defaults strictly to `--dry-run` (preflight counts + run-in-progress list).
 * Mutates ONLY when invoked explicitly with:
 *   --execute --confirm-owner-word CLEAR_CONNECTOR_NAMINGS_ON_OWNER_WORD_E1337_E1338
 * Optional `--only-task <uuid>` (repeatable) clears specific Tasks after their runs finish.
 */
import { pool } from '../db/connection';
import {
  connectorSelectabilityClearingService,
  SD_C2B_CONFIRM_TOKEN,
} from '../services/ConnectorSelectabilityClearingService';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const confirmIdx = args.indexOf('--confirm-owner-word');
  const confirmToken = confirmIdx >= 0 ? (args[confirmIdx + 1] ?? '') : '';
  const onlyTaskIds: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--only-task' && args[i + 1]) {
      onlyTaskIds.push(args[i + 1]);
    }
  }

  if (!execute) {
    const report = await connectorSelectabilityClearingService.preflightConnectorClearing(pool);
    console.log(JSON.stringify({ mode: 'dry-run', ...report }, null, 2));
    return;
  }

  if (confirmToken !== SD_C2B_CONFIRM_TOKEN) {
    throw new Error(`--confirm-owner-word must equal ${SD_C2B_CONFIRM_TOKEN}`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await connectorSelectabilityClearingService.executeConnectorClearing(client, {
      actor: { handle: 'owner-clearing-e1337', authMethod: 'system' },
      confirmExplicitWord: confirmToken,
      onlyTaskIds: onlyTaskIds.length > 0 ? onlyTaskIds : undefined,
    });
    await client.query('COMMIT');
    console.log(JSON.stringify({ mode: 'execute', ...result }, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

main()
  .catch(() => {
    console.error('SD-C2b clearing failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => undefined);
  });
