jest.mock('../services/TaskManagerDB',()=>({taskManagerDB:{queryTasks:jest.fn()}}));
jest.mock('../services/ProjectService',()=>({projectService:{list:jest.fn()}}));
jest.mock('../services/CanonicalRuntimeSignalService',()=>({canonicalRuntimeSignalService:{listTaskSignalsForTasks:jest.fn()}}));
import {ProjectStatsService} from '../services/ProjectStatsService';
import {projectService} from '../services/ProjectService';
import {taskManagerDB} from '../services/TaskManagerDB';
import {canonicalRuntimeSignalService} from '../services/CanonicalRuntimeSignalService';

beforeEach(() => {
  jest.clearAllMocks();
});

test('active-agent statistics query only already-authorized Task ids and deduplicate actual active attempts',async()=>{
  (taskManagerDB.queryTasks as jest.Mock).mockResolvedValue([
    {id:'visible',status:'in-progress',updated:'2026-10-13T00:00:00Z'},
    {id:'hidden',status:'in-progress',activeAgent:{name:'forged'}},
  ]);
  const visible=jest.fn(async(rows:any[])=>rows.filter(row=>row.id==='visible'));
  (canonicalRuntimeSignalService.listTaskSignalsForTasks as jest.Mock).mockResolvedValue([
    {state:'active',attemptId:'actual'}, {state:'active',attemptId:'actual'},
    {state:'idle',attemptId:'ended'},
  ]);
  const result=await new ProjectStatsService().getStatsByName(visible,'fixture');
  expect(taskManagerDB.queryTasks).toHaveBeenCalledWith({ project: 'fixture', includeArchived: true });
  expect(canonicalRuntimeSignalService.listTaskSignalsForTasks).toHaveBeenLastCalledWith(['visible']);
  expect(result).toMatchObject({total_tasks:1,in_progress_tasks:1,active_agents:1,last_activity:'2026-10-13T00:00:00Z',archived_tasks:0,stuck_tasks:0});
});

test('a readable Task status or forged retired agent field cannot manufacture an active agent',async()=>{
  (taskManagerDB.queryTasks as jest.Mock).mockResolvedValue([{id:'visible',status:'in-progress',activeAgent:{name:'forged'}}]);
  (canonicalRuntimeSignalService.listTaskSignalsForTasks as jest.Mock).mockResolvedValue([]);
  expect((await new ProjectStatsService().getStatsByName(async rows=>rows,'fixture')).active_agents).toBe(0);
});

test('includes archived completed tasks in total and completed while excluding abandoned archived tasks and keeping signals active-only', async () => {
  (taskManagerDB.queryTasks as jest.Mock).mockResolvedValue([
    { id: 't-completed', status: 'completed', completedAt: '2026-11-01T10:00:00Z' },
    { id: 't-in-progress', status: 'in-progress', startedAt: '2026-11-02T10:00:00Z' },
    { id: 't-stuck', status: 'stuck', updated: '2026-11-03T10:00:00Z' },
    { id: 't-todo', status: 'todo', created: '2026-11-01T09:00:00Z' },
    { id: 't-arch-completed', status: 'archived', archiveDisposition: 'completed', completedAt: '2026-11-04T10:00:00Z' },
    { id: 't-arch-legacy', status: 'archived', archiveDisposition: null, updated: '2026-10-20T10:00:00Z' },
    { id: 't-arch-abandoned', status: 'archived', archiveDisposition: 'abandoned', updated: '2026-11-05T10:00:00Z' },
    { id: 't-hidden-arch', status: 'archived', archiveDisposition: 'completed', updated: '2026-11-06T10:00:00Z' },
  ]);
  const visible = jest.fn(async (rows: any[]) => rows.filter(r => r.id !== 't-hidden-arch'));
  (canonicalRuntimeSignalService.listTaskSignalsForTasks as jest.Mock).mockResolvedValue([
    { state: 'active', attemptId: 'att-1' },
  ]);

  const result = await new ProjectStatsService().getStatsByName(visible, 'fixture');

  expect(taskManagerDB.queryTasks).toHaveBeenCalledWith({ project: 'fixture', includeArchived: true });
  expect(canonicalRuntimeSignalService.listTaskSignalsForTasks).toHaveBeenCalledWith([
    't-completed',
    't-in-progress',
    't-stuck',
    't-todo',
  ]);
  expect(result).toEqual({
    total_tasks: 6, // 4 active + 2 archived completed/legacy; abandoned & hidden excluded
    completed_tasks: 3, // 1 active completed + 2 archived completed/legacy
    in_progress_tasks: 1,
    active_agents: 1,
    last_activity: '2026-11-05T10:00:00Z',
    archived_tasks: 2,
    stuck_tasks: 1,
  });
});

it('degrades gracefully when canonicalRuntimeSignalService fails and isolates per-project errors in getAllStats (5c0d309d)', async () => {
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const listSpy = jest.spyOn(projectService, 'list').mockResolvedValue([]);

  (taskManagerDB.queryTasks as jest.Mock).mockImplementation(async ({ project }: { project: string }) => {
    if (project === 'broken') throw new Error('simulated query failure for broken project');
    return [
      { id: 't-1', status: 'in-progress', updated: '2026-12-08T10:00:00Z' },
      { id: 't-2', status: 'completed', completedAt: '2026-12-08T09:00:00Z' },
    ];
  });
  (canonicalRuntimeSignalService.listTaskSignalsForTasks as jest.Mock).mockRejectedValue(
    new Error('telemetry signal table unavailable'),
  );

  const svc = new ProjectStatsService();
  const single = await svc.getStatsByName(async (rows) => rows, 'healthy');
  expect(single).toEqual({
    total_tasks: 2,
    completed_tasks: 1,
    in_progress_tasks: 1,
    active_agents: 0,
    last_activity: '2026-12-08T10:00:00Z',
    archived_tasks: 0,
    stuck_tasks: 0,
  });

  const statsMap = await svc.getAllStats(async (rows) => rows, [
    { id: 'p-ok', name: 'healthy' },
    { id: 'p-bad', name: 'broken' },
  ]);
  expect(listSpy).not.toHaveBeenCalled();
  expect(statsMap.get('p-ok')?.total_tasks).toBe(2);
  expect(statsMap.has('p-bad')).toBe(false);
  expect(warnSpy).toHaveBeenCalled();
  for (const call of warnSpy.mock.calls) {
    expect(String(call[0])).not.toContain('telemetry signal table unavailable');
    expect(String(call[0])).not.toContain('simulated query failure for broken project');
  }
  warnSpy.mockRestore();
  listSpy.mockRestore();
});
