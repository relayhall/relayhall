/**
 * Regression test for card d7d86d9f:
 * Moving a Task with 0 subtasks to `in-progress` must NEVER automatically
 * inject template subtasks via TaskAnalyzer, while explicit manual
 * `breakdownTask()` (POST /tasks/:id/breakdown) remains intact.
 */
import { taskAnalyzer } from '../services/taskAnalyzer';
import { taskManagerDB, type Task } from '../services/TaskManagerDB';

describe('TaskAnalyzer automatic breakdown retirement (d7d86d9f)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers zero task.updated listeners on initialize() and never generates template subtasks on in-progress', async () => {
    const movedTask = {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Fix broken API component route bug',
      description: 'Investigate error on endpoint',
      status: 'in-progress',
      priority: 'medium',
      tags: ['api', 'component'],
      subtasks: [],
      dependencies: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as Task;

    const beforeCount = taskManagerDB.listenerCount('task.updated');
    const updateSpy = jest.spyOn(taskManagerDB, 'updateTask').mockImplementation(async () => movedTask);
    const generateSpy = jest.spyOn(taskAnalyzer, 'generateSubtasks');
    const generatedEvents: unknown[] = [];
    taskAnalyzer.on('subtask.generated', (evt) => generatedEvents.push(evt));

    taskAnalyzer.initialize();
    expect(taskManagerDB.listenerCount('task.updated')).toBe(beforeCount);

    taskManagerDB.emit('task.updated', movedTask);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(generateSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(generatedEvents).toEqual([]);
  });

  it('retains manual breakdownTask() for explicit POST /tasks/:id/breakdown requests', async () => {
    const sampleTask = {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Add component widget modal',
      description: '',
      status: 'todo',
      priority: 'medium',
      tags: ['ui'],
      subtasks: [],
      dependencies: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as Task;

    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue(sampleTask);
    const updateSpy = jest.spyOn(taskManagerDB, 'updateTask').mockImplementation(async (_id, patch: any) => ({
      ...sampleTask,
      subtasks: patch.subtasks,
    }));

    const result = await taskAnalyzer.breakdownTask(sampleTask.id);
    expect(result).not.toBeNull();
    expect(result!.subtasks.length).toBeGreaterThan(0);
    expect(updateSpy).toHaveBeenCalledWith(sampleTask.id, expect.objectContaining({ subtasks: expect.any(Array) }));
  });

  it('createSubtask emits empty string id so TaskManagerDB inserts new subtasks instead of rejecting unknown UUIDs (2085333)', async () => {
    const fs = require('fs');
    const path = require('path');
    const sampleTask = {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Fix broken API component route bug',
      description: 'Investigate error on endpoint',
      status: 'todo',
      priority: 'medium',
      tags: ['api', 'component'],
      subtasks: [],
      dependencies: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as Task;
    const feedActor = { principalId: '44444444-4444-4444-8444-444444444444', handle: 'tester' };

    jest.spyOn(taskManagerDB, 'getTask').mockResolvedValue(sampleTask);
    const updateSpy = jest.spyOn(taskManagerDB, 'updateTask').mockImplementation(async (_id, patch: any) => ({
      ...sampleTask,
      subtasks: (patch.subtasks ?? []).map((s: any, idx: number) => ({ ...s, id: String(100 + idx) })),
    }));

    const result = await taskAnalyzer.breakdownTask(sampleTask.id, feedActor);
    expect(result).not.toBeNull();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const sentSubtasks = (updateSpy.mock.calls[0][1] as any).subtasks as Array<{ id: string }>;
    expect(sentSubtasks.length).toBeGreaterThan(0);
    for (const s of sentSubtasks) expect(s.id).toBe('');
    expect(updateSpy.mock.calls[0][7]).toEqual(feedActor);
    expect(updateSpy.mock.calls[0][8]).toEqual(feedActor);
    expect(result!.subtasks.map((s) => s.id)).toEqual(sentSubtasks.map((_s, idx) => String(100 + idx)));

    // Contract pin against TaskManagerDB: non-empty unknown ID throws, empty string inserts.
    const dbSource = fs.readFileSync(path.join(__dirname, '../services/TaskManagerDB.ts'), 'utf8');
    expect(dbSource).toContain('if (stableId) throw new Error(`Subtask id does not belong to this Task: ${stableId}`);');
    expect(dbSource).toContain('INSERT INTO subtasks (task_id, index, title, status, note, completed_at)');
  });
});
