import fs from 'fs';
import path from 'path';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const FILE = '225_task_list_read_indexes.sql';

describe('225_task_list_read_indexes.sql contract (card 0a0c9ef6 Option B)', () => {
  const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, FILE), 'utf8');
  const sql = raw
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('--');
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join('\n');

  it('creates all four additive partial indexes on tasks and performs no destructive DDL/DML', () => {
    for (const name of [
      'idx_tasks_active_created_id',
      'idx_tasks_active_status_created_id',
      'idx_tasks_active_priority_created_id',
      'idx_tasks_active_project_created_id',
    ]) {
      expect(sql).toContain(`CREATE INDEX IF NOT EXISTS ${name}`);
    }
    expect(sql.match(/WHERE status <> 'archived'/g)?.length).toBe(4);
    expect(sql).not.toMatch(/\b(DROP|ALTER|TRUNCATE|DELETE|UPDATE|INSERT|COMMIT)\b/i);
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('is reserved in RESERVED and absent from BASELINE and RETIRED manifests', () => {
    const reserved = fs.readFileSync(path.join(MIGRATIONS_DIR, 'RESERVED'), 'utf8');
    expect(reserved).toMatch(/^225\s+\S+\s+0a0c9ef6$/m);
    expect(fs.readFileSync(path.join(MIGRATIONS_DIR, 'BASELINE'), 'utf8')).not.toContain(FILE);
    expect(fs.readFileSync(path.join(MIGRATIONS_DIR, 'RETIRED'), 'utf8')).not.toContain(FILE);
  });
});
