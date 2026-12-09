/**
 * principalsMePluginAdministrator.test.ts — E1191 (R-10).
 *
 * `GET /principals/me` answers `pluginAdministrator`, so the dashboard stops
 * asking `GET /plugin-admin` on every load (a red 403 in every member's
 * console). The field must be the SAME decision the plugin-admin routes make,
 * not a second rule: for every session shape below, the field equals what
 * `GET /plugin-admin` itself answers (200 or a refusal) on the same request,
 * both driven through the real routers.
 */
jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(async () => ({ rows: [] })),
    connect: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })), release: jest.fn() })),
  },
}));
jest.mock('../services/AuditService', () => ({ auditService: { record: jest.fn(async () => undefined) } }));

import express from 'express';
import type { AddressInfo } from 'net';
import principalsRouter from '../routes/principals';
import pluginAdminRouter from '../routes/pluginAdmin';

interface Shape {
  name: string;
  authMethod: string;
  role: string;
  sessionRole?: string | null;
}

const SHAPES: Shape[] = [
  { name: 'an admin login session', authMethod: 'session', role: 'admin' },
  { name: 'an operator login session', authMethod: 'session', role: 'operator' },
  { name: 'a member login session', authMethod: 'session', role: 'user' },
  { name: 'an orchestrator login session', authMethod: 'session', role: 'orchestrator' },
  { name: 'an admin principal whose session snapshot is a member', authMethod: 'session', role: 'admin', sessionRole: 'user' },
  { name: 'a member principal whose session snapshot is admin', authMethod: 'session', role: 'user', sessionRole: 'admin' },
  { name: 'an admin bearer credential', authMethod: 'principal_api_key', role: 'admin' },
];

function app(shape: Shape) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    Object.assign(req, {
      authMethod: shape.authMethod,
      userId: 'handle-x',
      sessionRole: shape.sessionRole ?? null,
      scopes: ['tasks:read'],
      principal: { id: 'aaaaaaaa-0000-4000-8000-000000000001', kind: 'human', role: shape.role, handle: 'handle-x', displayName: 'X', status: 'active' },
    });
    next();
  });
  server.use('/principals', principalsRouter);
  server.use('/plugin-admin', pluginAdminRouter);
  return server;
}

describe('GET /principals/me answers pluginAdministrator with the plugin-admin decision (E1191)', () => {
  const seen = new Set<boolean>();
  it.each(SHAPES.map((shape) => [shape.name, shape] as const))('%s', async (_name, shape) => {
    const listener = app(shape).listen(0);
    try {
      const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
      const me = await fetch(`${base}/principals/me`);
      expect(me.status).toBe(200);
      const body = await me.json() as { pluginAdministrator?: unknown };
      expect(typeof body.pluginAdministrator).toBe('boolean');
      const probe = await fetch(`${base}/plugin-admin`);
      const admitted = probe.status !== 403;
      expect(body.pluginAdministrator).toBe(admitted);
      seen.add(admitted);
    } finally {
      await new Promise<void>((done) => listener.close(() => done()));
    }
  });

  it('the comparison is not vacuous: some shapes are admitted and some refused', () => {
    expect([...seen].sort()).toEqual([false, true]);
  });
});
