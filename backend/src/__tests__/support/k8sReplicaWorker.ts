/**
 * Isolated OS-process replica worker for `k8sMultiReplicaSmokeLive.test.ts` (card eeb383da).
 *
 * Spawned twice (`Replica A` and `Replica B`) as completely separate Node processes with zero
 * shared JS memory, each holding its own PG Pool (`DB_POOL_MAX`), `http.Server`, `WebSocketService`,
 * `PgListenNotifyTransport`, `TaskManagerDB`, and `TelemetryQuarantineService`.
 */
import express from 'express';
import http from 'node:http';
import { Pool } from 'pg';
import { mainPoolMax, pool as defaultPool, telemetryReadPool } from '../../db/connection';
import { checkSchemaConsistency, withPgAdvisoryLock } from '../../db/migrate';
import {
  createReadinessHandler,
  livezHandler,
  resetReadinessStateForTest,
  setServerDraining,
} from '../../routes/health';
import { setProjectOwnerInvalidationSink } from '../../services/ProjectOwnershipService';
import {
  PgListenNotifyTransport,
  REALTIME_CHANNEL,
  type RealtimeEnvelope,
  resolveDirectPgConfig,
  resolveRealtimeTransportMode,
} from '../../services/realtimeTransport';
import { TaskManagerDB } from '../../services/TaskManagerDB';
import { TelemetryQuarantineService, type TelemetryQuarantineAlarmSignal } from '../../services/TelemetryQuarantineService';
import { WebSocketService, wireTaskWebSocketEvents } from '../../services/websocket';
import { telemetrySchedules } from '../../utils/telemetrySchedules';
import type { AuthorizationActor } from '../../services/AuthorizationService';

type WorkerCommand =
  | {
      id: string;
      cmd: 'createTask';
      input: { title: string; status: string; project: string; priority?: string };
      actor: AuthorizationActor;
    }
  | {
      id: string;
      cmd: 'updateTask';
      taskId: string;
      patch: Record<string, unknown>;
      actor: AuthorizationActor;
    }
  | {
      id: string;
      cmd: 'deleteTask';
      taskId: string;
      actor: AuthorizationActor;
    }
  | {
      id: string;
      cmd: 'publishRawEnvelope';
      envelope: RealtimeEnvelope;
    }
  | {
      id: string;
      cmd: 'setDraining';
      draining: boolean;
    }
  | {
      id: string;
      cmd: 'publishAuthorityChanged';
      recipients: string[];
    }
  | {
      id: string;
      cmd: 'runAlarmTick';
      holdBarrier?: boolean;
      holdAfterLockMs?: number;
    }
  | { id: string; cmd: 'wsStatus' }
  | { id: string; cmd: 'shutdown' }
  | { type: 'release_alarm_lock'; id: string };

const pendingLockReleases = new Map<string, () => void>();

function waitForLockRelease(id: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingLockReleases.delete(id);
      resolve();
    }, timeoutMs);
    timer.unref();
    pendingLockReleases.set(id, () => {
      clearTimeout(timer);
      pendingLockReleases.delete(id);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  if (resolveRealtimeTransportMode(process.env) !== 'postgres') {
    throw new Error('k8sReplicaWorker requires RELAYHALL_REALTIME_TRANSPORT=postgres');
  }
  const directConfig = resolveDirectPgConfig(process.env);
  const poolMax = mainPoolMax(process.env);
  const replicaPool = new Pool({ ...directConfig, max: poolMax });
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('x-relayhall-pod', transport.podId);
    next();
  });
  app.get('/livez', livezHandler);
  app.get(
    '/readiness',
    createReadinessHandler({
      queryDb: () => replicaPool.query('SELECT 1'),
      checkSchema: () => checkSchemaConsistency(replicaPool),
      isStrictSchemaEnabled: () => process.env.RELAYHALL_STRICT_SCHEMA_READINESS === 'true',
    }),
  );
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  const httpServer = http.createServer(app);
  const wsService = new WebSocketService(httpServer, '/ws');
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const taskManager = new TaskManagerDB(replicaPool);
  const transport = new PgListenNotifyTransport({
    publisher: replicaPool,
    directConfig,
    livenessIntervalMs: 60_000,
  });
  const wiring = wireTaskWebSocketEvents({
    wsService,
    taskManager,
    realtimeTransport: transport,
  });
  setProjectOwnerInvalidationSink((recipients: string[]) => {
    wiring.publishProjectAuthorityChanged(recipients);
  });

  await transport.start();
  const quarantineService = new TelemetryQuarantineService(replicaPool);

  const sendReply = (payload: Record<string, unknown>): void => {
    if (typeof process.send === 'function') process.send(payload);
  };

  process.on('message', (msg: WorkerCommand) => {
    if (!msg || typeof msg !== 'object') return;
    if ('type' in msg && msg.type === 'release_alarm_lock') {
      pendingLockReleases.get(msg.id)?.();
      return;
    }
    if (!('cmd' in msg)) return;

    void (async () => {
      try {
        switch (msg.cmd) {
          case 'createTask': {
            const task = await taskManager.createTask(
              msg.input as never,
              msg.actor,
              async (identifier: string) => identifier,
            );
            sendReply({ id: msg.id, ok: true, result: { id: task.id, title: task.title, status: task.status } });
            break;
          }
          case 'updateTask': {
            const updated = await taskManager.updateTask(msg.taskId, msg.patch as never, msg.actor);
            sendReply({ id: msg.id, ok: true, result: updated ? { id: updated.id, title: updated.title, status: updated.status } : null });
            break;
          }
          case 'deleteTask': {
            const deleted = await taskManager.deleteTask(msg.taskId, msg.actor as never);
            sendReply({ id: msg.id, ok: true, result: deleted });
            break;
          }
          case 'publishRawEnvelope': {
            await transport.publish(REALTIME_CHANNEL, msg.envelope);
            sendReply({ id: msg.id, ok: true, result: null });
            break;
          }
          case 'setDraining': {
            setServerDraining(Boolean(msg.draining));
            sendReply({ id: msg.id, ok: true, result: { draining: Boolean(msg.draining) } });
            break;
          }
          case 'publishAuthorityChanged': {
            wiring.publishProjectAuthorityChanged(msg.recipients);
            sendReply({ id: msg.id, ok: true, result: null });
            break;
          }
          case 'wsStatus': {
            sendReply({
              id: msg.id,
              ok: true,
              result: {
                pid: process.pid,
                podId: transport.podId,
                clientCount: wsService.getClientCount(),
                connectedPrincipals: wsService.connectedPrincipalIds(),
              },
            });
            break;
          }
          case 'runAlarmTick': {
            let acquired = false;
            let signals: TelemetryQuarantineAlarmSignal[] = [];
            const emittedLines: string[] = [];
            const schedules = telemetrySchedules({
              sweepRetention: async () => undefined,
              evaluateAlarms: async () => {
                const lockRes = await withPgAdvisoryLock(
                  'relayhall.sweeper.telemetryAlarms',
                  async () => {
                    acquired = true;
                    if (msg.holdBarrier) {
                      sendReply({ type: 'alarm_lock_acquired', id: msg.id, pid: process.pid });
                      await waitForLockRelease(msg.id);
                    } else if (msg.holdAfterLockMs && msg.holdAfterLockMs > 0) {
                      await new Promise((r) => setTimeout(r, msg.holdAfterLockMs));
                    }
                    const found = await quarantineService.evaluateAlarms(new Date());
                    signals = found;
                    return found;
                  },
                  replicaPool,
                );
                return lockRes.acquired ? lockRes.result : [];
              },
              emitAlarm: (line: string) => {
                emittedLines.push(line);
              },
              onFailure: (context: string, err: unknown) => {
                throw new Error(`${context}: ${err instanceof Error ? err.message : String(err)}`);
              },
              otlpExportActive: false,
            });
            const alarmSchedule = schedules.find((entry) => entry.label === 'telemetry quarantine alarm');
            if (!alarmSchedule) {
              throw new Error('Missing telemetry quarantine alarm schedule');
            }
            await alarmSchedule.run();
            sendReply({
              id: msg.id,
              ok: true,
              result: {
                pid: process.pid,
                podId: transport.podId,
                acquired,
                emittedLines,
                signalCount: signals.length,
              },
            });
            break;
          }
          case 'shutdown': {
            resetReadinessStateForTest();
            setProjectOwnerInvalidationSink(() => undefined);
            wiring.detach();
            await transport.stop();
            wsService.shutdown();
            await new Promise<void>((resolve) => httpServer.close(() => resolve()));
            await Promise.allSettled([replicaPool.end(), defaultPool.end(), telemetryReadPool.end()]);
            sendReply({ id: msg.id, ok: true, result: null });
            process.exit(0);
          }
        }
      } catch (err) {
        sendReply({
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });

  sendReply({
    type: 'ready',
    pid: process.pid,
    port,
    podId: transport.podId,
    poolMax,
  });
}

void main().catch((err) => {
  process.stderr.write(`k8sReplicaWorker fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
