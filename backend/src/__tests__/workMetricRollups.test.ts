/**
 * Stats v2 slice S3 (card 529a9c61), fast tier: the day plan of the freeze,
 * the gap rule, and the shape of migration 231 read from its own bytes.
 * The behaviour on a real database is `workMetricRollupsLive.test.ts`.
 */
import fs from 'fs';
import path from 'path';
import {
  WORK_FREEZE_MAX_DAYS_PER_RUN,
  WORK_METRICS,
  WORK_MCP_METRICS,
  addDays,
  dayRange,
  isUtcDay,
  mcpActionGapDay,
  planFreezeDays,
} from '../services/WorkMetricRollupService';

const MIGRATIONS = path.resolve(__dirname, '../migrations');
const SQL = fs.readFileSync(path.join(MIGRATIONS, '231_work_metric_rollups.sql'), 'utf8');
/** The statements, comments removed. */
const CODE = SQL.replace(/--[^\n]*/g, '');

describe('planFreezeDays: the closed days one freeze run writes', () => {
  const now = new Date('2037-03-12T00:30:00.000Z');

  it('writes yesterday alone on the first run, never today', () => {
    expect(planFreezeDays(null, now)).toEqual(['2037-03-11']);
    expect(planFreezeDays(null, new Date('2037-03-12T23:59:59.999Z'))).toEqual(['2037-03-11']);
  });

  it('writes EVERY day after frozen_through (a missed night is caught up), up to yesterday', () => {
    expect(planFreezeDays('2037-03-08', now)).toEqual(['2037-03-09', '2037-03-10', '2037-03-11']);
  });

  it('writes nothing when frozen_through is already yesterday (or later)', () => {
    expect(planFreezeDays('2037-03-11', now)).toEqual([]);
    expect(planFreezeDays('2037-03-12', now)).toEqual([]);
  });

  it('caps one run; the next run continues from the new frozen_through', () => {
    const first = planFreezeDays('2036-12-31', now);
    expect(first).toHaveLength(WORK_FREEZE_MAX_DAYS_PER_RUN);
    expect(first[0]).toBe('2037-01-01');
    expect(planFreezeDays(first[first.length - 1], now)[0]).toBe(addDays(first[first.length - 1], 1));
  });

  it('crosses month and leap-day boundaries in UTC', () => {
    expect(planFreezeDays('2036-02-27', new Date('2036-03-01T05:00:00.000Z'))).toEqual(['2036-02-28', '2036-02-29']);
  });
});

describe('day helpers and the MCP gap rule', () => {
  it('accepts only real UTC days written YYYY-MM-DD', () => {
    expect(isUtcDay('2037-03-09')).toBe(true);
    expect(isUtcDay('2037-02-30')).toBe(false);
    expect(isUtcDay('2037-3-9')).toBe(false);
    expect(isUtcDay(20370309)).toBe(false);
    expect(dayRange('2037-03-09', '2037-03-11')).toEqual(['2037-03-09', '2037-03-10', '2037-03-11']);
    expect(dayRange('2037-03-11', '2037-03-09')).toEqual([]);
  });

  it('marks a day as a gap when any part of it is before the retention cutoff', () => {
    const now = new Date('2037-06-01T00:30:00.000Z');
    // cutoff = 2037-03-03T00:30Z with 90 days
    expect(mcpActionGapDay('2037-03-02', now, 90)).toBe(true);
    expect(mcpActionGapDay('2037-03-03', now, 90)).toBe(true); // starts 30 minutes before the cutoff
    expect(mcpActionGapDay('2037-03-04', now, 90)).toBe(false);
    expect(WORK_MCP_METRICS).toEqual(['mcp_action', 'mcp_action_error']);
  });
});

describe('migration 231: additive, replay-safe, reserved', () => {
  it('is reserved in RESERVED (230 stays reserved for OL-3)', () => {
    const reserved = fs.readFileSync(path.join(MIGRATIONS, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^230 \S+ e8abb985$/m);
    expect(reserved).toMatch(/^231 \S+ 529a9c61$/m);
  });

  it('changes nothing that exists: no DROP, ALTER, UPDATE, DELETE, TRIGGER, FUNCTION or transaction control', () => {
    expect(CODE).not.toMatch(/\b(DROP|ALTER|TRUNCATE|GRANT|REVOKE)\b/i);
    expect(CODE).not.toMatch(/(^|;)\s*(UPDATE|DELETE)\b/i);
    expect(CODE).not.toMatch(/\bCREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|FUNCTION|PROCEDURE|RULE|VIEW)\b/i);
    expect(CODE).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im);
    expect(CODE).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('guards every CREATE with IF NOT EXISTS and its one seed INSERT with ON CONFLICT DO NOTHING', () => {
    const creates = CODE.match(/\bCREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\b[^;]*/gi) ?? [];
    expect(creates.length).toBe(8);
    for (const c of creates) expect(c).toMatch(/IF NOT EXISTS/i);
    const inserts = CODE.match(/\bINSERT\s+INTO[^;]*/gi) ?? [];
    expect(inserts).toEqual([expect.stringMatching(/^INSERT INTO work_metric_state \(id\) VALUES \(1\) ON CONFLICT \(id\) DO NOTHING$/)]);
  });

  it('touches exactly two existing tables, each with one secondary index', () => {
    const onExisting = (CODE.match(/\bCREATE INDEX IF NOT EXISTS (\w+)\s+ON (\w+)/gi) ?? [])
      .map((s) => s.replace(/\s+/g, ' '))
      .filter((s) => !/ ON work_metric_/i.test(s));
    expect(onExisting).toEqual([
      'CREATE INDEX IF NOT EXISTS idx_task_stream_entries_created_at ON task_stream_entries',
      'CREATE INDEX IF NOT EXISTS idx_tasks_completed_at ON tasks',
    ]);
    expect(CODE).toMatch(/ON tasks \(completed_at\) WHERE completed_at IS NOT NULL;/);
  });

  it('closes the metric column on exactly the service catalogue (W1-W10 split as written)', () => {
    const check = /metric\s+TEXT NOT NULL CHECK \(metric IN \(([^)]*)\)\)/.exec(CODE);
    expect(check).not.toBeNull();
    const listed = check![1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    expect(listed).toEqual([...WORK_METRICS]);
  });
});

describe('the freeze is wired into the hourly retention tick before the sweep', () => {
  it('server.ts calls the freeze, then the retention sweep, under the retention lock', () => {
    const server = fs.readFileSync(path.resolve(__dirname, '../server.ts'), 'utf8');
    const start = server.indexOf("withPgAdvisoryLock('relayhall.sweeper.telemetryRetention'");
    expect(start).toBeGreaterThan(0);
    const body = server.slice(start, server.indexOf('}),', start));
    const freeze = body.indexOf('await workMetricRollupService.freeze();');
    const sweep = body.indexOf('await telemetryRetentionService.sweep();');
    expect(freeze).toBeGreaterThan(0);
    expect(sweep).toBeGreaterThan(freeze);
  });
});
