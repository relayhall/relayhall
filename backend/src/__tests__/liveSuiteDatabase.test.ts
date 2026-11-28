import { liveDatabaseAccepted, liveDatabaseRequested, requireLiveDatabase } from './support/liveSuiteDatabase';

const CI = { CI: 'true' };
const SECRET = 'pw-must-not-be-printed';

describe('live suite database rule', () => {
  it('accepts the CI service database only on the CI host with CI=true, and a local test database', () => {
    expect(liveDatabaseAccepted('postgres://u:p@postgres:5432/relayhall_ci', CI)).toBe(true);
    expect(liveDatabaseAccepted('postgres://u:p@postgres:5432/relayhall_ci', {})).toBe(false);
    expect(liveDatabaseAccepted('postgres://u:p@elsewhere:5432/relayhall_ci', CI)).toBe(false);
    expect(liveDatabaseAccepted('postgres://u:p@127.0.0.1:5433/relayhall_x_test', {})).toBe(true);
    expect(liveDatabaseAccepted('postgres://u:p@db.example:5432/relayhall_x_test', {})).toBe(false);
  });

  it('never accepts a named environment or a non-PostgreSQL URL', () => {
    for (const name of ['relayhall', 'relayhall_dev', 'relayhall_tst', 'relayhall_prod']) {
      expect(liveDatabaseAccepted(`postgres://u:p@postgres:5432/${name}`, CI)).toBe(false);
      expect(liveDatabaseAccepted(`postgres://u:p@localhost:5432/${name}`, CI)).toBe(false);
    }
    expect(liveDatabaseAccepted('mysql://u:p@localhost:3306/relayhall_test', {})).toBe(false);
    expect(liveDatabaseAccepted('', {})).toBe(false);
    expect(liveDatabaseAccepted(undefined, {})).toBe(false);
  });

  it('skips only when nothing live was asked for', () => {
    expect(liveDatabaseRequested({})).toBe(false);
    expect(requireLiveDatabase('x', undefined, {})).toBe(false);
    expect(requireLiveDatabase('x', 'postgres://u:p@db.example/other_test', {})).toBe(false);
  });

  it('fails, never skips, when the full tier flag asks and the database is missing or unusable', () => {
    const asked = { ...CI, RELAYHALL_LIVE_REQUIRED: 'true' };
    expect(liveDatabaseRequested(asked)).toBe(true);
    expect(() => requireLiveDatabase('suiteX', undefined, asked)).toThrow(/suiteX .*was given none/);
    expect(() => requireLiveDatabase('suiteX', 'postgres://u:p@postgres:5432/relayhall', asked)).toThrow(/refuses the target named "relayhall"/);
    expect(requireLiveDatabase('suiteX', 'postgres://u:p@postgres:5432/relayhall_ci', asked)).toBe(true);
  });

  it('fails when an explicit RELAYHALL_TEST_DB_URL cannot be used', () => {
    const explicit = { RELAYHALL_TEST_DB_URL: `postgres://u:${SECRET}@db.example:5432/other_test` };
    expect(() => requireLiveDatabase('suiteX', explicit.RELAYHALL_TEST_DB_URL, explicit)).toThrow(/refuses/);
  });

  it('prints the database name only: no URL, host or password', () => {
    const asked = { RELAYHALL_LIVE_REQUIRED: 'true' };
    let message = '';
    try { requireLiveDatabase('suiteX', `postgres://admin:${SECRET}@db.example:5432/shared`, asked); } catch (e) { message = String((e as Error).message); }
    expect(message).toContain('"shared"');
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('db.example');
    expect(message).not.toContain('admin');
    expect(message).not.toMatch(/postgres(ql)?:\/\//);
  });
});
