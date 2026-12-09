// Scenarios simulating signed-in human browser sessions and agents.
// Standard Node 20 ESM, stdlib only.
// Derived directly from frontend/src at SHA 19fd74c9.
// Zero secrets are recorded or logged.
import { performance } from 'node:perf_hooks';
import { every, jitter, pick, sleep } from './lib.mjs';

/**
 * Simulates one human browser session navigating SPA pages and running real pollers.
 */
function computePageStatus(settledResults, fallbackStatus = 200) {
  let has429 = false;
  for (const r of settledResults) {
    const s = r.value?.status;
    if (typeof s === 'number') {
      if (s === 429) has429 = true;
      else if (s >= 400 && s !== 404) return 500;
    } else if (r.status === 'rejected') {
      return 500;
    }
  }
  if (has429) return 429;
  return fallbackStatus;
}

export async function simulatePerson({
  client,
  account,
  password,
  taskIdPool = [],
  signal,
  stageRef,
  onActivity,
}) {
  const pageTimers = [];
  const cleanup = () => {
    client.stopped = true;
    for (const stop of pageTimers) {
      try { stop(); } catch {}
    }
  };

  if (signal) signal.addEventListener('abort', cleanup, { once: true });

  try {
    // 1. Authenticate if account/password provided and no session cookie
    if (account && password && !client.cookies.has('relayhall_session')) {
      const loginRes = await client.request('POST', '/api/auth/session', {
        body: { account, password },
        record: true,
        label: 'POST /api/auth/session',
      });
      if (loginRes.status !== 200) {
        // Fallback: try break-glass password login if session disabled
        await client.request('POST', '/api/auth/login', {
          body: { password },
          record: true,
          label: 'POST /api/auth/login',
        });
      }
    }

    if (client.stopped) return;

    // 2. SPA Shell Boot (mounted on every page load)
    const shellStart = performance.now();
    await Promise.allSettled([
      client.request('GET', '/api/', { label: 'GET /api/' }),
      client.request('GET', '/api/principals/me', { label: 'GET /api/principals/me' }),
      client.request('GET', '/api/plugins', { label: 'GET /api/plugins' }),
      client.request('GET', '/api/notifications/actions', { label: 'GET /api/notifications/actions' }),
      client.request('GET', '/api/config', { label: 'GET /api/config' }),
      client.request('GET', '/api/appearance', { label: 'GET /api/appearance' }),
    ]);
    client.recorder.add('page', 'shell_boot', performance.now() - shellStart, 200, stageRef.stage);

    // 3. Persistent Shell Pollers
    // Notifications actions poller (polledResource 30s)
    pageTimers.push(every(client, 30_000, async () => {
      await client.request('GET', '/api/notifications/actions', { label: 'GET /api/notifications/actions' });
    }));

    // Plugin list poller (PluginContext 60s)
    pageTimers.push(every(client, 60_000, async () => {
      await client.request('GET', '/api/plugins', { label: 'GET /api/plugins' });
    }));

    // 4. Page Navigation Loop
    const pages = ['dashboard', 'board', 'task_detail', 'stats', 'sessions', 'knowledge', 'tools', 'notifications'];

    while (!client.stopped && (!signal || !signal.aborted)) {
      const page = pick(pages);
      const pageStart = performance.now();
      let pageStatus = 200;

      switch (page) {
        case 'dashboard': {
          const calls = [
            client.request('GET', '/api/dashboard/summary', { label: 'GET /api/dashboard/summary' }),
            client.request('GET', '/api/approvals?view=hub&status=pending', { label: 'GET /api/approvals' }),
            client.request('GET', '/api/dashboard/active', { label: 'GET /api/dashboard/active' }),
            client.request('GET', '/api/reports?limit=3&offset=0', { label: 'GET /api/reports' }),
            client.request('GET', '/api/tasks', { label: 'GET /api/tasks' }),
            client.request('GET', '/api/health', { label: 'GET /api/health' }),
            client.request('GET', '/api/notifications/timeline?limit=8', { label: 'GET /api/notifications/timeline' }),
            client.request('GET', '/api/principals/me/connectors', { label: 'GET /api/principals/me/connectors' }),
            client.request('GET', '/api/telemetry/stats', { label: 'GET /api/telemetry/stats' }),
          ];
          if (taskIdPool.length > 0) {
            const idList = taskIdPool.slice(0, 50).join(',');
            calls.push(client.request('GET', `/api/tasks/agent-writes?ids=${idList}`, { label: 'GET /api/tasks/agent-writes' }));
          }
          const res = await Promise.allSettled(calls);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'board': {
          const calls = [
            client.request('GET', '/api/tasks/filter-options?includeArchived=true', { label: 'GET /api/tasks/filter-options' }),
            client.request('GET', '/api/phases', { label: 'GET /api/phases' }),
            client.request('GET', '/api/projects?includeHidden=true&includeArchived=true', { label: 'GET /api/projects' }),
            client.request('GET', '/api/principals', { label: 'GET /api/principals' }),
            client.request('GET', '/api/tasks/board?statuses=ideas,todo,in-progress,review,stuck,completed&perColumn=50&includeArchived=false', { label: 'GET /api/tasks/board' }),
          ];
          if (taskIdPool.length > 0) {
            const idList = taskIdPool.slice(0, 50).join(',');
            calls.push(client.request('GET', `/api/tasks/agent-writes?ids=${idList}`, { label: 'GET /api/tasks/agent-writes' }));
            calls.push(client.request('GET', `/api/tasks/session-activity?ids=${idList}`, { label: 'GET /api/tasks/session-activity' }));
          }
          const res = await Promise.allSettled(calls);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'task_detail': {
          const taskId = taskIdPool.length > 0 ? pick(taskIdPool) : null;
          if (taskId) {
            const res = await Promise.allSettled([
              client.request('GET', `/api/tasks/${taskId}`, { label: 'GET /api/tasks/:id' }),
              client.request('GET', '/api/personalities', { label: 'GET /api/personalities' }),
              client.request('GET', '/api/projects?includeHidden=true&includeArchived=true', { label: 'GET /api/projects' }),
              client.request('GET', `/api/tasks/${taskId}/dependencies`, { label: 'GET /api/tasks/:id/dependencies' }),
              client.request('GET', `/api/tasks/${taskId}/assignment-access`, { label: 'GET /api/tasks/:id/assignment-access' }),
              client.request('GET', `/api/tasks/${taskId}/timeline?filter=all&limit=50`, { label: 'GET /api/tasks/:id/timeline' }),
              client.request('GET', `/api/tasks/${taskId}/native-reviews`, { label: 'GET /api/tasks/:id/native-reviews' }),
              client.request('GET', `/api/tasks/${taskId}/native-executions`, { label: 'GET /api/tasks/:id/native-executions' }),
              client.request('GET', `/api/tasks/${taskId}/sessions?includeFinished=true`, { label: 'GET /api/tasks/:id/sessions' }),
            ]);
            pageStatus = computePageStatus(res);

            // Occasional note write (15% chance)
            if (Math.random() < 0.15) {
              const writeRes = await client.request('PATCH', `/api/tasks/${taskId}`, {
                body: { notes: `Load test note ${Date.now()}` },
                label: 'PATCH /api/tasks/:id',
              });
              if (writeRes.status === 429) pageStatus = 429; else if (writeRes.status >= 400) pageStatus = 500;
            }
          } else {
            await client.request('GET', '/api/tasks/board?perColumn=50', { label: 'GET /api/tasks/board' });
          }
          break;
        }

        case 'stats': {
          const res = await Promise.allSettled([
            client.request('GET', '/api/telemetry/stats', { label: 'GET /api/telemetry/stats' }),
            client.request('GET', '/api/telemetry/presence', { label: 'GET /api/telemetry/presence' }),
          ]);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'sessions': {
          const res = await Promise.allSettled([
            client.request('GET', '/api/telemetry/sessions', { label: 'GET /api/telemetry/sessions' }),
            client.request('GET', '/api/telemetry/sessions/counts', { label: 'GET /api/telemetry/sessions/counts' }),
            client.request('GET', '/api/telemetry/presence', { label: 'GET /api/telemetry/presence' }),
          ]);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'knowledge': {
          const res = await Promise.allSettled([
            client.request('GET', '/api/knowledge-sources', { label: 'GET /api/knowledge-sources' }),
          ]);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'tools': {
          const res = await Promise.allSettled([
            client.request('GET', '/api/tools', { label: 'GET /api/tools' }),
          ]);
          pageStatus = computePageStatus(res);
          break;
        }

        case 'notifications': {
          const res = await Promise.allSettled([
            client.request('GET', '/api/notifications/actions', { label: 'GET /api/notifications/actions' }),
            client.request('GET', '/api/notifications/timeline?limit=25', { label: 'GET /api/notifications/timeline' }),
          ]);
          pageStatus = computePageStatus(res);
          break;
        }
      }

      client.recorder.add('page', page, performance.now() - pageStart, pageStatus, stageRef.stage);
      if (onActivity) onActivity();

      // Dwell on page for 5 to 12 seconds
      await sleep(jitter(7000, 0.4), signal);
    }
  } finally {
    cleanup();
  }
}

/**
 * Simulates one agent VU executing tasks, sending telemetry frames and updates.
 */
export async function simulateAgent({
  client,
  taskIdPool = [],
  signal,
  stageRef,
  onActivity,
}) {
  const cleanup = () => {
    client.stopped = true;
  };

  if (signal) signal.addEventListener('abort', cleanup, { once: true });

  try {
    while (!client.stopped && (!signal || !signal.aborted)) {
      const taskId = taskIdPool.length > 0 ? pick(taskIdPool) : null;

      // 1. Agent polls board or inspects task
      if (taskId) {
        await client.request('GET', `/api/tasks/${taskId}`, { label: 'GET /api/tasks/:id' });
      } else {
        await client.request('GET', '/api/tasks/board?perColumn=50', { label: 'GET /api/tasks/board' });
      }

      // 2. Telemetry heartbeat frame
      await client.request('POST', '/api/telemetry/frames', {
        body: { kind: 'heartbeat' },
        label: 'POST /api/telemetry/frames',
      });

      // 3. Status frame if task exists (active status)
      if (taskId && Math.random() < 0.5) {
        await client.request('POST', '/api/telemetry/frames', {
          body: { kind: 'status', status: 'active', taskId },
          label: 'POST /api/telemetry/frames',
        });
      }

      // 4. Occasional stream guidance entry
      if (taskId && Math.random() < 0.3) {
        await client.request('POST', `/api/tasks/${taskId}/stream`, {
          body: { content: `Agent progress report at ${Date.now()}`, eventType: 'guidance' },
          label: 'POST /api/tasks/:id/stream',
        });
      }

      if (onActivity) onActivity();

      // Agent loop iteration delay: 3 to 8 seconds
      await sleep(jitter(5000, 0.4), signal);
    }
  } finally {
    cleanup();
  }
}
