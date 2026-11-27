#!/usr/bin/env node
/**
 * Pre-switch narrowing seed script (E697, E717, §2.4, §7 row S3, drill d8).
 *
 * Usage:
 *   node scripts/seed-main-narrowing.js --dry-run
 *   node scripts/seed-main-narrowing.js --apply
 *
 * Calls the shared seed helper (AuthorityEditExecutor.seedAllAppointedMainCredentials)
 * over every appointed Main Connector:
 *   - transport = 'mcp', a holds:write key or an OAuth-issued token: untouched
 *     (an mcp key derives in full; an OAuth token follows its transition receipt).
 *   - any other live key, rotation grace included: narrowed_scopes = the
 *     Account role's delegable set minus its stored scopes, so it keeps its
 *     stored list at switch-on, and metadata.narrowed_scopes_seeded_at is stamped.
 *   - a key whose narrowing was already decided (the stamp, written by a seed,
 *     by the narrowing of a new key or by an edit; or a narrowing beyond what a
 *     role promotion added) is never overwritten, so a re-run never undoes a
 *     scope the owner lifted. A key whose only narrowing is a promotion's is seeded.
 */
const path = require('path');

async function loadExecutor() {
  try {
    return require('../dist/services/AuthorityEditExecutor').authorityEditExecutor;
  } catch {
    require('ts-node/register/transpile-only');
    return require(path.join(__dirname, '../src/services/AuthorityEditExecutor')).authorityEditExecutor;
  }
}

async function runSeedMainNarrowing(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const dryRun = !apply || argv.includes('--dry-run');
  const executor = await loadExecutor();
  const result = await executor.seedAllAppointedMainCredentials({
    seed: 'E697',
    dryRun,
  });
  return result;
}

if (require.main === module) {
  runSeedMainNarrowing()
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      process.exit(0);
    })
    .catch((err) => {
      process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n');
      process.exit(1);
    });
}

module.exports = { runSeedMainNarrowing };
