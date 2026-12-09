// ProjectStatsService.ts - Calculate project statistics from the task database
//
// ── CARD 72258a60, THE CENSUS ARM ───────────────────────────────────────────
//
// Every method here counts Tasks, and none of them used to ask who was
// counting: \GET /projects?includeStats=true\, \GET /projects/{id}/stats\ and
// \GET /projects/stats/distribution\ reported totals, per-status counts and
// recent-activity counts over the whole estate to any caller with
// \projects:read\. It is the same disclosure the dashboard summary was
// reported for — a count over rows the caller may not read — on three more
// surfaces, and \stats/distribution\ did it without even the Project ceiling,
// naming every Project and how much work sits in it.
//
// The narrowing is a REQUIRED first parameter rather than something each
// method remembers to do: these count in JS over rows already fetched, so the
// row-form narrowing is honest here (nothing is paginated and no total is
// computed in SQL), and a caller that forgets it fails to compile.
import { taskManagerDB as taskManager } from './TaskManagerDB';
import { projectService } from './ProjectService';
import type { AuthorizedTaskNarrowing } from '../middleware/sharedAuthorization';
import { canonicalRuntimeSignalService } from './CanonicalRuntimeSignalService';
import { logCaughtWarning } from '../utils/secretSafeLog';

export interface ProjectStats {
  total_tasks: number;
  completed_tasks: number;
  in_progress_tasks: number;
  active_agents: number;
  last_activity: string | null;
  archived_tasks?: number;
  stuck_tasks?: number;
}

export class ProjectStatsService {
  async getStatsByName(visible: AuthorizedTaskNarrowing, projectName: string): Promise<ProjectStats> {
    const tasks = await visible(
      await taskManager.queryTasks({ project: projectName, includeArchived: true }),
      (task) => task.id,
    );

    const activeTasks = tasks.filter(t => t.status !== 'archived');
    const archivedCompleted = tasks.filter(
      t => t.status === 'archived' && t.archiveDisposition !== 'abandoned',
    ).length;
    const completed = activeTasks.filter(t => t.status === 'completed').length + archivedCompleted;
    const total = activeTasks.length + archivedCompleted;
    const inProgress = activeTasks.filter(t => t.status === 'in-progress').length;
    const stuck = activeTasks.filter(t => t.status === 'stuck').length;
    let signals: Awaited<ReturnType<typeof canonicalRuntimeSignalService.listTaskSignalsForTasks>> = [];
    try {
      signals = await canonicalRuntimeSignalService.listTaskSignalsForTasks(activeTasks.map(task => task.id));
    } catch (err) {
      logCaughtWarning('[ProjectStatsService] Failed to read runtime signals for project stats:', err);
    }
    const activeAgents = new Set(signals.filter(signal => signal.state === 'active').map(signal => signal.attemptId)).size;

    let lastActivity: string | null = null;
    for (const t of tasks) {
      const ts = t.completedAt || t.startedAt || t.updated || t.created;
      if (ts && (!lastActivity || ts > lastActivity)) {
        lastActivity = ts;
      }
    }

    return {
      total_tasks: total,
      completed_tasks: completed,
      in_progress_tasks: inProgress,
      active_agents: activeAgents,
      last_activity: lastActivity,
      archived_tasks: archivedCompleted,
      stuck_tasks: stuck,
    };
  }

  async getAllStats(
    visible: AuthorizedTaskNarrowing,
    projectsList?: ReadonlyArray<{ id: string; name: string }>,
  ): Promise<Map<string, ProjectStats>> {
    const projects = projectsList ?? await projectService.list();
    const statsMap = new Map<string, ProjectStats>();
    const settled = await Promise.allSettled(
      projects.map(async (project) => [project.id, await this.getStatsByName(visible, project.name)] as const),
    );
    for (const entry of settled) {
      if (entry.status === 'fulfilled') {
        statsMap.set(entry.value[0], entry.value[1]);
      } else {
        logCaughtWarning('[ProjectStatsService] Failed to compute stats for project:', entry.reason);
      }
    }

    return statsMap;
  }

  async getRecentActivity(visible: AuthorizedTaskNarrowing, projectName: string, days: number = 7): Promise<{
    tasks_created: number;
    tasks_updated: number;
    tasks_completed: number;
  }> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString();

    const tasks = await visible(
      await taskManager.queryTasks({ project: projectName }),
      (task) => task.id,
    );

    return {
      tasks_created: tasks.filter(t => t.created && t.created >= cutoffStr).length,
      tasks_updated: tasks.filter(t => t.updated && t.updated >= cutoffStr).length,
      tasks_completed: tasks.filter(t => t.status === 'completed' && t.completedAt && t.completedAt >= cutoffStr).length,
    };
  }

  async getTaskDistribution(visible: AuthorizedTaskNarrowing): Promise<Array<{ project_name: string; task_count: number }>> {
    const allTasks = await visible(await taskManager.getAllTasks(), (task) => task.id);
    const dist: Record<string, number> = {};
    for (const t of allTasks) {
      const name = t.project || '(unassigned)';
      dist[name] = (dist[name] || 0) + 1;
    }
    return Object.entries(dist)
      .map(([project_name, task_count]) => ({ project_name, task_count }))
      .sort((a, b) => b.task_count - a.task_count);
  }
}

export const projectStatsService = new ProjectStatsService();
