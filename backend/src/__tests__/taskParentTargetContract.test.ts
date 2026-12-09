/**
 * Card 1aeae416 (V-92): parent-Task target decision & delete cleanup contract.
 *
 * Proves structural properties of TaskManagerDB.createTask, updateTask, and
 * deleteTaskWithin that cannot be observed from outside SQL alone:
 *  1. Resolved parentId reaches INSERT / UPDATE (parsed from SQL, never slot index).
 *  2. Refused parentTarget throws ParentTargetNotFoundFault before INSERT / UPDATE.
 *  3. Omitting parentTarget when setting non-null parentId fails closed (403 PARENT_TARGET_REQUIRED).
 *  4. Malformed parentId throws INVALID_PARENT_ID without consulting parentTarget.
 *  5. Omitting or passing parentId: null never consults parentTarget and writes null.
 *  6. Self-parent and ancestor cycles are refused before UPDATE.
 *  7. deleteTaskWithin clears child parent_id before DELETE FROM tasks.
 *  8. Both POST /tasks and PATCH /tasks/:id pass authorizedParentTaskTarget.
 */
import fs from 'fs';
import path from 'path';
import { TaskManagerDB } from '../services/TaskManagerDB';

const ACTOR = { principalId: null, handle: 'parent-target-contract', role: 'orchestrator' };
const TASK_ID = '11111111-2222-4333-8444-555555555555';
const PARENT_ID = '99999999-8888-4777-8666-555555555555';
const CHILD_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

type Recorder = { statements: Array<{ sql: string; params: unknown[] }> };

function harness(ancestorMap: Record<string, string | null> = {}): { manager: TaskManagerDB; recorder: Recorder } {
  const recorder: Recorder = { statements: [] };
  const client = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      recorder.statements.push({ sql: String(sql), params });
      const text = String(sql).trim();
      if (/^INSERT INTO tasks/i.test(text)) {
        throw new Error(`INSERT_REACHED:${JSON.stringify(params)}`);
      }
      if (/^UPDATE tasks SET parent_id = NULL WHERE parent_id = \$1/i.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^UPDATE tasks SET/i.test(text)) {
        throw new Error(`UPDATE_REACHED:${JSON.stringify(params)}`);
      }
      if (/^SELECT parent_id::text AS parent_id FROM tasks WHERE id = \$1/i.test(text)) {
        const lookup = String(params[0] ?? '').toLowerCase();
        return { rows: lookup in ancestorMap ? [{ parent_id: ancestorMap[lookup] }] : [] };
      }
      if (/^SELECT \* FROM tasks WHERE id = \$1/i.test(text) || /^SELECT id, status, updated_at, project_id, owner_principal_id FROM tasks WHERE id = \$1/i.test(text)) {
        return { rows: [{ id: TASK_ID, status: 'todo', priority: 'normal', notes: null, project_id: null, owner_principal_id: null }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  const pool = { connect: jest.fn(async () => client) } as any;
  return { manager: new TaskManagerDB(pool), recorder };
}

const wrote = (recorder: Recorder, matcher: RegExp): boolean =>
  recorder.statements.some((statement) => matcher.test(statement.sql.trim()));

const find = (recorder: Recorder, matcher: RegExp): { sql: string; params: unknown[] } => {
  const statement = recorder.statements.find((candidate) => matcher.test(candidate.sql.trim()));
  if (!statement) throw new Error(`no statement matched ${String(matcher)}`);
  return statement;
};

function boundToColumn(sql: string, params: unknown[], columnName: string): unknown {
  const shape = /INSERT INTO tasks\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(sql);
  if (!shape) throw new Error('INSERT shape unreadable');
  const columns = shape[1].split(',').map((column) => column.trim()).filter(Boolean);
  const values = shape[2].split(',').map((value) => value.trim()).filter(Boolean);
  if (columns.length !== values.length) throw new Error('arity mismatch');
  const seen = new Set<string>();
  for (const value of values) {
    if (!/^\$\d+$/.test(value)) throw new Error(`non-placeholder value: ${value}`);
    if (seen.has(value)) throw new Error(`duplicate placeholder: ${value}`);
    seen.add(value);
  }
  const at = columns.indexOf(columnName);
  if (at < 0) throw new Error(`missing column ${columnName}`);
  return params[Number(values[at].slice(1)) - 1];
}

function updatedColumn(sql: string, params: unknown[], columnName: string): unknown {
  const shape = /UPDATE tasks SET ([\s\S]*?)\s+WHERE\b/i.exec(sql);
  if (!shape) throw new Error('UPDATE shape unreadable');
  const assignments = shape[1].split(',').map((clause) => clause.trim()).filter(Boolean);
  const matches = assignments.filter((clause) => new RegExp(`^${columnName}\\s*=`).test(clause));
  if (matches.length !== 1) throw new Error(`${columnName} assigned ${matches.length} times`);
  const placeholder = new RegExp(`^${columnName}\\s*=\\s*(\\$\\d+)$`).exec(matches[0]);
  if (!placeholder) throw new Error(`${columnName} not bound by placeholder`);
  return params[Number(placeholder[1].slice(1)) - 1];
}

describe('createTask parentId integrity contract', () => {
  it('writes the resolved parentId returned by parentTarget', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.createTask(
        { title: 'child', parentId: PARENT_ID.toUpperCase() } as any,
        ACTOR as any,
        async () => null,
        undefined,
        undefined,
        undefined,
        async (candidate) => candidate.toLowerCase(),
      ),
    ).rejects.toThrow(/^INSERT_REACHED:/);
    const insert = find(recorder, /^INSERT INTO tasks/i);
    expect(boundToColumn(insert.sql, insert.params, 'parent_id')).toBe(PARENT_ID);
  });

  it('fails closed when parentTarget is omitted for a non-null parentId', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.createTask({ title: 'child', parentId: PARENT_ID } as any, ACTOR as any, async () => null),
    ).rejects.toMatchObject({ code: 'PARENT_TARGET_REQUIRED', status: 403 });
    expect(wrote(recorder, /^INSERT INTO tasks/i)).toBe(false);
    expect(wrote(recorder, /^ROLLBACK/i)).toBe(true);
  });

  it('refuses a parent rejected by parentTarget with 404 PARENT_TASK_NOT_FOUND before INSERT', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.createTask(
        { title: 'child', parentId: PARENT_ID } as any,
        ACTOR as any,
        async () => null,
        undefined,
        undefined,
        undefined,
        async () => null,
      ),
    ).rejects.toMatchObject({ code: 'PARENT_TASK_NOT_FOUND', status: 404 });
    expect(wrote(recorder, /^INSERT INTO tasks/i)).toBe(false);
  });

  it('rejects malformed parentId with INVALID_PARENT_ID without consulting parentTarget', async () => {
    const { manager, recorder } = harness();
    const target = jest.fn(async () => PARENT_ID);
    for (const bad of ['', 'not-a-uuid', `{${PARENT_ID}}`]) {
      await expect(
        manager.createTask({ title: 'child', parentId: bad } as any, ACTOR as any, async () => null, undefined, undefined, undefined, target),
      ).rejects.toMatchObject({ code: 'INVALID_PARENT_ID' });
    }
    expect(target).not.toHaveBeenCalled();
    expect(wrote(recorder, /^INSERT INTO tasks/i)).toBe(false);
  });

  it('omitting or sending null parentId never consults parentTarget and writes null', async () => {
    for (const payload of [{ title: 'orphan' }, { title: 'explicit-null', parentId: null }]) {
      const { manager, recorder } = harness();
      const target = jest.fn(async () => PARENT_ID);
      await expect(
        manager.createTask(payload as any, ACTOR as any, async () => null, undefined, undefined, undefined, target),
      ).rejects.toThrow(/^INSERT_REACHED:/);
      expect(target).not.toHaveBeenCalled();
      const insert = find(recorder, /^INSERT INTO tasks/i);
      expect(boundToColumn(insert.sql, insert.params, 'parent_id')).toBeNull();
    }
  });
});

describe('updateTask parentId integrity contract', () => {
  it('writes the resolved parentId returned by parentTarget', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.updateTask(
        TASK_ID,
        { parentId: PARENT_ID.toUpperCase() } as any,
        ACTOR as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async (candidate) => candidate.toLowerCase(),
      ),
    ).rejects.toThrow(/^UPDATE_REACHED:/);
    const update = find(recorder, /^UPDATE tasks SET/i);
    expect(updatedColumn(update.sql, update.params, 'parent_id')).toBe(PARENT_ID);
  });

  it('omitting parentTarget fails closed with 403 PARENT_TARGET_REQUIRED', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.updateTask(TASK_ID, { parentId: PARENT_ID } as any, ACTOR as any),
    ).rejects.toMatchObject({ code: 'PARENT_TARGET_REQUIRED', status: 403 });
    expect(wrote(recorder, /^UPDATE tasks SET/i)).toBe(false);
  });

  it('refuses an unreadable/missing parent with 404 PARENT_TASK_NOT_FOUND before UPDATE', async () => {
    const { manager, recorder } = harness();
    await expect(
      manager.updateTask(
        TASK_ID,
        { parentId: PARENT_ID } as any,
        ACTOR as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => null,
      ),
    ).rejects.toMatchObject({ code: 'PARENT_TASK_NOT_FOUND', status: 404 });
    expect(wrote(recorder, /^UPDATE tasks SET/i)).toBe(false);
  });

  it('clearing parentId to null writes null without consulting parentTarget', async () => {
    const { manager, recorder } = harness();
    const target = jest.fn(async () => PARENT_ID);
    await expect(
      manager.updateTask(
        TASK_ID,
        { parentId: null } as any,
        ACTOR as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        target,
      ),
    ).rejects.toThrow(/^UPDATE_REACHED:/);
    expect(target).not.toHaveBeenCalled();
    const update = find(recorder, /^UPDATE tasks SET/i);
    expect(updatedColumn(update.sql, update.params, 'parent_id')).toBeNull();
  });

  it('refuses self-parent and ancestor cycles before UPDATE', async () => {
    const { manager, recorder } = harness({ [CHILD_ID]: TASK_ID });
    await expect(
      manager.updateTask(
        TASK_ID,
        { parentId: TASK_ID.toUpperCase() } as any,
        ACTOR as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async (id) => id.toLowerCase(),
      ),
    ).rejects.toMatchObject({ code: 'SELF_PARENT', status: 400 });

    await expect(
      manager.updateTask(
        TASK_ID,
        { parentId: CHILD_ID } as any,
        ACTOR as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async (id) => id.toLowerCase(),
      ),
    ).rejects.toMatchObject({ code: 'CIRCULAR_PARENT', status: 400 });
    expect(wrote(recorder, /^UPDATE tasks SET/i)).toBe(false);
  });
});

describe('delete cleanup and route wiring contract', () => {
  it('deleteTaskWithin clears child parent_id before DELETE FROM tasks', async () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/services/TaskManagerDB.ts'), 'utf8');
    const fnStart = source.indexOf('async deleteTaskWithin(');
    const fnEnd = source.indexOf('async deleteTask(', fnStart);
    const body = source.slice(fnStart, fnEnd);
    const clearIdx = body.indexOf('UPDATE tasks SET parent_id = NULL WHERE parent_id = $1');
    const deleteIdx = body.indexOf('DELETE FROM tasks WHERE id = $1');
    expect(clearIdx).toBeGreaterThan(-1);
    expect(deleteIdx).toBeGreaterThan(clearIdx);
  });

  it('both POST /tasks and PATCH /tasks/:id wire authorizedParentTaskTarget', () => {
    const routes = fs.readFileSync(path.join(process.cwd(), 'src/routes/tasks.ts'), 'utf8');
    const calls = routes.split('authorizedParentTaskTarget(req as AuthRequest)').length - 1;
    expect(`tasks.ts call sites: ${calls}`).toBe('tasks.ts call sites: 2');
  });
});
