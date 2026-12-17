import crypto from 'crypto';
import express from 'express';
import http from 'http';

const mockQuery = jest.fn();
const mockConnect = jest.fn();
jest.mock('../db/connection', () => ({
  pool: { query: (...args: any[]) => mockQuery(...args), connect: (...args: any[]) => mockConnect(...args) },
}));

const mockFilterAuthorized = jest.fn();
jest.mock('../middleware/sharedAuthorization', () => {
  const actual = jest.requireActual('../middleware/sharedAuthorization');
  return {
    ...actual,
    filterAuthorizedResources: (...args: any[]) => mockFilterAuthorized(...args),
  };
});

const mockAuditRecord = jest.fn();
jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: any[]) => mockAuditRecord(...args),
  },
}));

const mockServiceList = jest.fn();
const mockServiceGet = jest.fn();
jest.mock('../services/ServiceRegistry', () => {
  const actual = jest.requireActual('../services/ServiceRegistry');
  return {
    ...actual,
    serviceRegistry: {
      ...actual.serviceRegistry,
      list: (...args: any[]) => mockServiceList(...args),
      getByIdOrSlug: (...args: any[]) => mockServiceGet(...args),
    },
  };
});

import connectorsRouter from '../routes/connectors';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import {
  ConnectorDeviceBindingService,
  sha256DeviceIdentity,
} from '../services/ConnectorDeviceBindingService';
import type { AuthRequest } from '../middleware/auth';

const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';
const SESSION_A = '33333333-3333-4333-8333-333333333333';

// 3 devices + 4 connector registrations (including repeated provider names + draft + unbound).
const CONN_CODEX_DESKTOP1 = 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SVC_CODEX_DESKTOP1 = 'bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_CODEX_LAPTOP_OFFLINE = 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SVC_CODEX_LAPTOP_OFFLINE = 'bbbb0002-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_CLAUDE_DESKTOP2 = 'aaaa0003-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SVC_CLAUDE_DESKTOP2 = 'bbbb0003-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_DRAFT_REPORTER = 'aaaa0004-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SVC_DRAFT_REPORTER = 'bbbb0004-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_UNBOUND_LEGACY = 'aaaa0005-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SVC_UNBOUND_LEGACY = 'bbbb0005-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const FP_DESKTOP1 = sha256DeviceIdentity('hw-desktop-1-alpha');
const FP_LAPTOP = sha256DeviceIdentity('hw-laptop-2-beta');
const FP_DESKTOP2 = sha256DeviceIdentity('hw-desktop-3-gamma');
const FP_CONFLICTING = sha256DeviceIdentity('hw-rogue-impostor');
const PK_INITIAL = sha256DeviceIdentity('pub-key-v1');
const PK_ROTATED = sha256DeviceIdentity('pub-key-v2');

interface SimDb {
  principals: Map<string, any>;
  services: Map<string, any>;
  credentials: Array<any>;
  devices: Map<string, any>;
  bindings: Map<string, any>;
  receipts: Array<any>;
  auditEvents: Array<any>;
  heldConnectors: Set<string>;
}

function createSimDb(): SimDb {
  const now = new Date().toISOString();
  const principals = new Map<string, any>([
    [OWNER_A, { id: OWNER_A, handle: 'owner-a', display_name: 'Owner Alpha', kind: 'human', role: 'user', status: 'active', parent_principal_id: null }],
    [OWNER_B, { id: OWNER_B, handle: 'owner-b', display_name: 'Owner Beta', kind: 'human', role: 'user', status: 'active', parent_principal_id: null }],
    [CONN_CODEX_DESKTOP1, { id: CONN_CODEX_DESKTOP1, handle: 'codex-desktop1', display_name: 'Codex', kind: 'service', role: 'service', status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: now, device_name: 'Office Tower', share_os_hostname: true }],
    [CONN_CODEX_LAPTOP_OFFLINE, { id: CONN_CODEX_LAPTOP_OFFLINE, handle: 'codex-laptop', display_name: 'Codex', kind: 'service', role: 'service', status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: now, device_name: 'Travel Laptop', share_os_hostname: true }],
    [CONN_CLAUDE_DESKTOP2, { id: CONN_CLAUDE_DESKTOP2, handle: 'claude-desktop2', display_name: 'Claude Code', kind: 'service', role: 'service', status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: now, device_name: 'Lab Desktop', share_os_hostname: true }],
    [CONN_DRAFT_REPORTER, { id: CONN_DRAFT_REPORTER, handle: 'antigravity-draft', display_name: 'Antigravity Draft', kind: 'service', role: 'service', status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: now, device_name: 'Lab Desktop', share_os_hostname: true }],
    [CONN_UNBOUND_LEGACY, { id: CONN_UNBOUND_LEGACY, handle: 'legacy-codex', display_name: 'Codex Legacy', kind: 'service', role: 'service', status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: now, device_name: 'Legacy Advisory Label', share_os_hostname: true }],
  ]);

  const services = new Map<string, any>([
    [SVC_CODEX_DESKTOP1, { id: SVC_CODEX_DESKTOP1, slug: 'codex-desktop1', name: 'Codex', kind: 'connector', status: 'published', delivery_mode: 'webhook', selectability: 'shared', organization_key: 'org-alpha', principal_id: CONN_CODEX_DESKTOP1 }],
    [SVC_CODEX_LAPTOP_OFFLINE, { id: SVC_CODEX_LAPTOP_OFFLINE, slug: 'codex-laptop', name: 'Codex', kind: 'connector', status: 'published', delivery_mode: 'webhook', selectability: 'personal', organization_key: 'org-alpha', principal_id: CONN_CODEX_LAPTOP_OFFLINE }],
    [SVC_CLAUDE_DESKTOP2, { id: SVC_CLAUDE_DESKTOP2, slug: 'claude-desktop2', name: 'Claude Code', kind: 'connector', status: 'published', delivery_mode: 'poll', selectability: 'on_approval', organization_key: 'org-beta', principal_id: CONN_CLAUDE_DESKTOP2 }],
    [SVC_DRAFT_REPORTER, { id: SVC_DRAFT_REPORTER, slug: 'antigravity-draft', name: 'Antigravity', kind: 'connector', status: 'draft', delivery_mode: 'none', selectability: 'personal', organization_key: 'org-alpha', principal_id: CONN_DRAFT_REPORTER }],
    [SVC_UNBOUND_LEGACY, { id: SVC_UNBOUND_LEGACY, slug: 'legacy-codex', name: 'Codex Legacy', kind: 'connector', status: 'published', delivery_mode: 'poll', selectability: 'personal', organization_key: 'org-alpha', principal_id: CONN_UNBOUND_LEGACY }],
  ]);

  const credentials = [
    CONN_CODEX_DESKTOP1,
    CONN_CODEX_LAPTOP_OFFLINE,
    CONN_CLAUDE_DESKTOP2,
    CONN_DRAFT_REPORTER,
    CONN_UNBOUND_LEGACY,
  ].map((pid, idx) => ({
    id: `cccc000${idx + 1}-cccc-4ccc-8ccc-cccccccccccc`,
    principal_id: pid,
    credential_type: 'api_key',
    revoked_at: null,
    expires_at: null,
  }));

  return {
    principals,
    services,
    credentials,
    devices: new Map(),
    bindings: new Map(),
    receipts: [],
    auditEvents: [],
    heldConnectors: new Set(),
  };
}

function wireDb(db: SimDb) {
  const exec = async (sql: string, params: unknown[] = []): Promise<{ rows: any[] }> => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(q)) return { rows: [] };
    if (q.includes('FROM auth_sessions WHERE id = $1')) {
      return { rows: params[0] === SESSION_A ? [{ id: SESSION_A }] : [] };
    }
    if (q.includes('FROM principals p') && q.includes('LEFT JOIN LATERAL') && q.includes('connector_device_bindings') && !q.includes('WHERE (p.id = $1 OR s.id = $1)')) {
      // listInventory query
      const items: any[] = [];
      for (const p of db.principals.values()) {
        if (p.kind !== 'service' || !p.parent_principal_id) continue;
        const svc = [...db.services.values()].find((s) => s.principal_id === p.id) ?? null;
        if (q.includes('p.parent_principal_id = $') && !q.includes('s.id = ANY')) {
          const acctParam = params[0];
          if (p.parent_principal_id !== acctParam) continue;
        }
        if (q.includes('s.id = ANY')) {
          const svcList = params[0] as string[];
          if (!svc || !svcList.includes(svc.id)) continue;
        }
        if (q.includes('(p.id = $') && q.includes('OR s.id = $')) {
          const idParam = params[params.length - 1];
          if (p.id !== idParam && svc?.id !== idParam) continue;
        }
        if (q.includes("s.status <> 'retired'") && svc?.status === 'retired') continue;
        if (q.includes("s.status = 'published'") && svc?.status !== 'published') continue;

        const matchingBindings = [...db.bindings.values()]
          .filter((b) => b.connector_principal_id === p.id)
          .sort((a, b) => {
            const aActive = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(a.binding_state) && !a.revoked_at ? 0 : 1;
            const bActive = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(b.binding_state) && !b.revoked_at ? 0 : 1;
            if (aActive !== bActive) return aActive - bActive;
            return b.updated_at.localeCompare(a.updated_at);
          });
        const cdb = matchingBindings[0] ?? null;
        const cd = cdb?.device_id ? db.devices.get(cdb.device_id) ?? null : null;
        if (q.includes('lower(COALESCE(cdb.organization_key')) {
          const orgParam = String(params.find((v) => typeof v === 'string' && v.startsWith('org-')) ?? '');
          const effOrg = String(cdb?.organization_key ?? svc?.organization_key ?? 'default').toLowerCase();
          if (orgParam && effOrg !== orgParam.toLowerCase()) continue;
        }
        const owner = db.principals.get(p.parent_principal_id);
        const activeCreds = db.credentials.filter((c) => c.principal_id === p.id && !c.revoked_at);
        const activeCredCount = activeCreds.length;
        const activeTransports = Array.from(new Set(activeCreds.map((c) => c.transport).filter(Boolean)));
        const activeScopes = Array.from(new Set(activeCreds.flatMap((c) => (Array.isArray(c.scopes) ? c.scopes : []))));
        items.push({
          connector_principal_id: p.id,
          principal_handle: p.handle,
          principal_display_name: p.display_name,
          principal_status: p.status,
          principal_last_seen_at: p.last_seen_at,
          principal_device_name: p.device_name,
          share_os_hostname: p.share_os_hostname,
          owner_account_id: p.parent_principal_id,
          owner_handle: owner?.handle ?? null,
          service_id: svc?.id ?? null,
          service_slug: svc?.slug ?? null,
          service_name: svc?.name ?? null,
          service_status: svc?.status ?? null,
          delivery_mode: svc?.delivery_mode ?? 'none',
          selectability: svc?.selectability ?? 'personal',
          service_org_key: svc?.organization_key ?? 'default',
          binding_id: cdb?.id ?? null,
          device_id: cdb?.device_id ?? null,
          binding_org_key: cdb?.organization_key ?? null,
          binding_state: cdb?.binding_state ?? null,
          binding_generation: cdb?.binding_generation ?? null,
          confirmed_at: cdb?.confirmed_at ?? null,
          enabled_capabilities: cdb?.enabled_capabilities ?? [],
          adapter_qualification: cdb?.adapter_qualification ?? 'manual_only',
          working_location: cdb?.working_location ?? null,
          conflict_reason: cdb?.conflict_reason ?? null,
          stale_reason: cdb?.stale_reason ?? null,
          revoked_reason: cdb?.revoked_reason ?? null,
          device_fingerprint_sha256: cd?.device_fingerprint_sha256 ?? null,
          display_alias: cd?.display_alias ?? null,
          platform: cd?.platform ?? null,
          client_version: cd?.client_version ?? null,
          install_epoch: cd?.install_epoch ?? null,
          device_availability: cd?.availability ?? null,
          last_contact_at: cd?.last_contact_at ?? null,
          last_report_at: cd?.last_report_at ?? null,
          device_lost_at: cd?.lost_at ?? null,
          device_retired_at: cd?.retired_at ?? null,
          is_held: db.heldConnectors.has(p.id),
          active_credential_count: activeCredCount,
          active_credential_transports: activeTransports,
          active_credential_scopes: activeScopes,
          service_telemetry_tier: svc?.telemetry_tier ?? 'none',
          client_reported_at: cd?.last_report_at ?? p.last_seen_at,
          client_installed_version: cd?.client_version ?? null,
          client_platform: cd?.platform ?? null,
        });
      }
      return { rows: items };
    }
    if (q.startsWith('SELECT p.id AS connector_principal_id') && q.includes('WHERE (p.id = $1 OR s.id = $1)')) {
      const target = String(params[0]);
      const svcMatch = [...db.services.values()].find((s) => s.id === target || s.principal_id === target) ?? null;
      const p = db.principals.get(svcMatch?.principal_id ?? target);
      if (!p || p.kind !== 'service') return { rows: [] };
      const cdb = [...db.bindings.values()]
        .filter((b) => b.connector_principal_id === p.id)
        .sort((a, b) => {
          const aActive = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(a.binding_state) && !a.revoked_at ? 0 : 1;
          const bActive = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(b.binding_state) && !b.revoked_at ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          return b.updated_at.localeCompare(a.updated_at);
        })[0] ?? null;
      const cd = cdb?.device_id ? db.devices.get(cdb.device_id) ?? null : null;
      return {
        rows: [{
          connector_principal_id: p.id,
          principal_handle: p.handle,
          principal_display_name: p.display_name,
          principal_status: p.status,
          owner_account_id: p.parent_principal_id,
          service_id: svcMatch?.id ?? null,
          service_name: svcMatch?.name ?? null,
          service_status: svcMatch?.status ?? null,
          delivery_mode: svcMatch?.delivery_mode ?? 'none',
          organization_key: svcMatch?.organization_key ?? 'default',
          service_org_key: svcMatch?.organization_key ?? 'default',
          is_held: db.heldConnectors.has(p.id),
          binding_id: cdb?.id ?? null,
          device_id: cdb?.device_id ?? null,
          binding_org_key: cdb?.organization_key ?? null,
          binding_state: cdb?.binding_state ?? null,
          adapter_qualification: cdb?.adapter_qualification ?? null,
          availability: cd?.availability ?? null,
          lost_at: cd?.lost_at ?? null,
          retired_at: cd?.retired_at ?? null,
        }],
      };
    }
    if (q.startsWith('SELECT id, lost_at, retired_at FROM connector_devices')) {
      const [acct, org, fp] = params as string[];
      const match = [...db.devices.values()].find(
        (d) => d.owner_account_id === acct && d.organization_key.toLowerCase() === org.toLowerCase() && d.device_fingerprint_sha256 === fp && !d.retired_at,
      );
      return { rows: match ? [match] : [] };
    }
    if (q.startsWith('SELECT id FROM connector_devices WHERE owner_account_id = $1')) {
      const [acct, org, fp] = params as string[];
      const match = [...db.devices.values()].find(
        (d) => d.owner_account_id === acct && d.organization_key.toLowerCase() === org.toLowerCase() && d.device_fingerprint_sha256 === fp && !d.retired_at,
      );
      return { rows: match ? [{ id: match.id }] : [] };
    }
    if (q.startsWith('INSERT INTO connector_devices')) {
      const id = crypto.randomUUID();
      if (params.length === 9) {
        const [owner, org, fp, pk, alias, platform, cv, avail, lastContact] = params as any[];
        db.devices.set(id, {
          id,
          owner_account_id: owner,
          organization_key: org,
          device_fingerprint_sha256: fp,
          device_public_key_sha256: pk,
          display_alias: alias,
          platform,
          client_version: cv,
          install_epoch: 1,
          availability: avail,
          last_contact_at: lastContact,
          last_report_at: lastContact,
          lost_at: null,
          retired_at: null,
        });
      } else {
        const [owner, org, fp, pk, alias] = params as any[];
        db.devices.set(id, {
          id,
          owner_account_id: owner,
          organization_key: org,
          device_fingerprint_sha256: fp,
          device_public_key_sha256: pk,
          display_alias: alias,
          platform: null,
          client_version: null,
          install_epoch: 1,
          availability: 'unknown',
          last_contact_at: null,
          last_report_at: null,
          lost_at: null,
          retired_at: null,
        });
      }
      return { rows: [{ id }] };
    }
    if (q.startsWith('UPDATE connector_devices SET display_alias = $2, device_public_key_sha256')) {
      const [id, alias, pk, platform, cv, avail] = params as any[];
      const d = db.devices.get(id);
      if (d) {
        d.display_alias = alias;
        if (pk) d.device_public_key_sha256 = pk;
        if (platform) d.platform = platform;
        if (cv) d.client_version = cv;
        if (avail !== 'unknown') d.availability = avail;
        if (avail === 'online') d.last_contact_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, device_id, binding_state, binding_generation FROM connector_device_bindings')) {
      const cid = String(params[0]);
      const match = [...db.bindings.values()].find(
        (b) => b.connector_principal_id === cid && ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(b.binding_state) && !b.revoked_at,
      );
      return { rows: match ? [match] : [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'revoked\'')) {
      const b = db.bindings.get(String(params[0]));
      if (b) {
        b.binding_state = 'revoked';
        b.revoked_at = new Date().toISOString();
        b.revoked_reason = params.length > 1 ? String(params[1]) : 'superseded_by_pairing';
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO connector_device_bindings')) {
      const id = crypto.randomUUID();
      if (params.length === 12) {
        const [svcId, connId, devId, owner, org, state, confirmedAt, confirmedBy, gen, caps, qual, loc] = params as any[];
        db.bindings.set(id, {
          id,
          service_id: svcId,
          connector_principal_id: connId,
          device_id: devId,
          owner_account_id: owner,
          organization_key: org,
          binding_state: state,
          confirmed_at: confirmedAt,
          confirmed_by_principal_id: confirmedBy,
          binding_generation: gen,
          enabled_capabilities: JSON.parse(caps),
          adapter_qualification: qual,
          working_location: loc,
          conflict_reason: null,
          stale_reason: null,
          revoked_at: null,
          revoked_reason: null,
          replaced_by_binding_id: null,
          updated_at: new Date().toISOString(),
        });
      } else {
        const [svcId, connId, devId, owner, org, gen, caps, qual, loc] = params as any[];
        db.bindings.set(id, {
          id,
          service_id: svcId,
          connector_principal_id: connId,
          device_id: devId,
          owner_account_id: owner,
          organization_key: org,
          binding_state: 'pending_confirmation',
          confirmed_at: null,
          confirmed_by_principal_id: null,
          binding_generation: gen,
          enabled_capabilities: JSON.parse(caps),
          adapter_qualification: qual,
          working_location: loc,
          conflict_reason: null,
          stale_reason: null,
          revoked_at: null,
          revoked_reason: null,
          replaced_by_binding_id: null,
          updated_at: new Date().toISOString(),
        });
      }
      return { rows: [{ id }] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET replaced_by_binding_id = $2')) {
      const b = db.bindings.get(String(params[0]));
      if (b) b.replaced_by_binding_id = params[1];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE services SET organization_key = $2')) {
      const s = db.services.get(String(params[0]));
      if (s) s.organization_key = params[1];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE principals SET parent_principal_id = $2')) {
      const p = db.principals.get(String(params[0]));
      if (p) {
        p.parent_principal_id = params[1];
        p.owner_control_account_id = params[1];
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT b.*, d.device_fingerprint_sha256') && q.includes('WHERE b.id = $1 AND b.connector_principal_id = $2')) {
      const [bid, cid] = params as string[];
      const b = db.bindings.get(bid);
      if (!b || b.connector_principal_id !== cid) return { rows: [] };
      const d = b.device_id ? db.devices.get(b.device_id) : null;
      return {
        rows: [{
          ...b,
          device_fingerprint_sha256: d?.device_fingerprint_sha256 ?? null,
          device_public_key_sha256: d?.device_public_key_sha256 ?? null,
          display_alias: d?.display_alias ?? null,
          install_epoch: d?.install_epoch ?? 1,
          lost_at: d?.lost_at ?? null,
          retired_at: d?.retired_at ?? null,
        }],
      };
    }
    if (q.startsWith('SELECT b.*, d.device_fingerprint_sha256') && q.includes('WHERE b.connector_principal_id = $1')) {
      const cid = String(params[0]);
      const b = [...db.bindings.values()]
        .filter((item) => item.connector_principal_id === cid)
        .sort((a, bb) => {
          const aAct = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(a.binding_state) && !a.revoked_at ? 0 : 1;
          const bAct = ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(bb.binding_state) && !bb.revoked_at ? 0 : 1;
          if (aAct !== bAct) return aAct - bAct;
          return bb.updated_at.localeCompare(a.updated_at);
        })[0];
      if (!b) return { rows: [] };
      const d = b.device_id ? db.devices.get(b.device_id) : null;
      return {
        rows: [{
          ...b,
          device_fingerprint_sha256: d?.device_fingerprint_sha256 ?? null,
          device_public_key_sha256: d?.device_public_key_sha256 ?? null,
          install_epoch: d?.install_epoch ?? 1,
          lost_at: d?.lost_at ?? null,
          retired_at: d?.retired_at ?? null,
        }],
      };
    }
    if (q.startsWith('UPDATE connector_devices SET display_alias = $2, updated_at = NOW()')) {
      const d = db.devices.get(String(params[0]));
      if (d) d.display_alias = params[1];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET working_location = $2')) {
      const b = db.bindings.get(String(params[0]));
      if (b) b.working_location = params[1];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'confirmed\'')) {
      const [id, by, loc, caps, qual] = params as any[];
      const b = db.bindings.get(id);
      if (b) {
        b.binding_state = 'confirmed';
        b.confirmed_at = b.confirmed_at ?? new Date().toISOString();
        b.confirmed_by_principal_id = by;
        b.working_location = loc;
        b.enabled_capabilities = JSON.parse(caps);
        b.adapter_qualification = qual;
        b.conflict_reason = null;
        b.stale_reason = null;
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, kind, status FROM principals WHERE id = $1')) {
      const p = db.principals.get(String(params[0]));
      return { rows: p ? [p] : [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = $2, binding_generation = binding_generation + 1')) {
      const [id, nextState, owner] = params as any[];
      const b = db.bindings.get(id);
      if (b) {
        b.binding_state = nextState;
        b.binding_generation += 1;
        b.confirmed_at = nextState === 'confirmed' ? new Date().toISOString() : null;
        b.confirmed_by_principal_id = nextState === 'confirmed' ? owner : null;
        b.conflict_reason = null;
        b.stale_reason = null;
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_devices SET device_public_key_sha256 = $2')) {
      const [id, pk, bump] = params as any[];
      const d = db.devices.get(id);
      if (d) {
        d.device_public_key_sha256 = pk;
        d.install_epoch += Number(bump);
      }
      return { rows: [{ install_epoch: d?.install_epoch ?? 1 }] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_generation = binding_generation + 1')) {
      const b = db.bindings.get(String(params[0]));
      if (b) {
        b.binding_generation += 1;
        b.updated_at = new Date().toISOString();
      }
      return { rows: [{ binding_generation: b?.binding_generation ?? 1 }] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'retired\'')) {
      const b = db.bindings.get(String(params[0]));
      if (b) {
        b.binding_state = 'retired';
        b.revoked_at = b.revoked_at ?? new Date().toISOString();
        b.revoked_reason = 'retired';
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT 1 FROM connector_device_bindings WHERE device_id = $1 AND id <> $2')) {
      const [devId, bid] = params as string[];
      const any = [...db.bindings.values()].some(
        (b) => b.device_id === devId && b.id !== bid && ['confirmed', 'pending_confirmation', 'stale', 'conflicting'].includes(b.binding_state) && !b.revoked_at,
      );
      return { rows: any ? [{ 1: 1 }] : [] };
    }
    if (q.startsWith('UPDATE connector_devices SET retired_at = NOW()')) {
      const d = db.devices.get(String(params[0]));
      if (d) { d.retired_at = new Date().toISOString(); d.availability = 'offline'; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_devices SET lost_at = COALESCE')) {
      const d = db.devices.get(String(params[0]));
      if (d) { d.lost_at = d.lost_at ?? new Date().toISOString(); d.availability = 'offline'; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'lost\'')) {
      const [devId, reason] = params as string[];
      const affected: any[] = [];
      for (const b of db.bindings.values()) {
        if (b.device_id === devId && b.binding_state !== 'retired') {
          b.binding_state = 'lost';
          b.revoked_at = b.revoked_at ?? new Date().toISOString();
          b.revoked_reason = reason;
          b.updated_at = new Date().toISOString();
          affected.push({ connector_principal_id: b.connector_principal_id });
        }
      }
      return { rows: affected };
    }
    if (q.startsWith('UPDATE principal_credentials SET revoked_at = COALESCE')) {
      const ids = Array.isArray(params[0]) ? (params[0] as string[]) : [String(params[0])];
      const revoked: any[] = [];
      for (const c of db.credentials) {
        if (ids.includes(c.principal_id) && !c.revoked_at) {
          c.revoked_at = new Date().toISOString();
          revoked.push({ id: c.id });
        }
      }
      return { rows: revoked };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'conflicting\'')) {
      const b = db.bindings.get(String(params[0]));
      if (b) {
        b.binding_state = 'conflicting';
        b.conflict_reason = 'multiple_device_fingerprints_detected';
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET binding_state = \'stale\'')) {
      const [id, reason] = params as string[];
      const b = db.bindings.get(id);
      if (b) {
        b.binding_state = 'stale';
        b.stale_reason = reason;
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_devices SET last_report_at = NOW()')) {
      const [id, cv] = params as any[];
      const d = db.devices.get(id);
      if (d) { d.last_report_at = new Date().toISOString(); if (cv) d.client_version = cv; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_devices SET availability = CASE')) {
      const [id, signalKind, avail, cv, plat] = params as any[];
      const d = db.devices.get(id);
      if (d) {
        if (signalKind !== 'telemetry_only') {
          d.availability = avail;
          d.last_contact_at = new Date().toISOString();
        }
        d.last_report_at = new Date().toISOString();
        if (cv) d.client_version = cv;
        if (plat) d.platform = plat;
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE connector_device_bindings SET enabled_capabilities = COALESCE')) {
      const [id, capsJson, qual] = params as any[];
      const b = db.bindings.get(String(id));
      if (b && b.binding_state === 'confirmed') {
        if (capsJson !== null && capsJson !== undefined) b.enabled_capabilities = JSON.parse(capsJson);
        if (qual !== null && qual !== undefined) b.adapter_qualification = qual;
        b.updated_at = new Date().toISOString();
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE principals SET last_seen_at = NOW()')) {
      const p = db.principals.get(String(params[0]));
      if (p) p.last_seen_at = new Date().toISOString();
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO connector_device_delivery_receipts')) {
      const [kind, taskId, svcId, connId, devId, bindId, org, prov, chan, outcome, reason, by, ack] = params as any[];
      const row = {
        id: crypto.randomUUID(),
        delivery_kind: kind,
        task_id: taskId,
        service_id: svcId,
        connector_principal_id: connId,
        target_device_id: devId,
        binding_id: bindId,
        organization_key: org,
        provider_name: prov,
        channel: chan,
        outcome,
        reason_code: reason,
        failover_attempted: false,
        initiated_by_principal_id: by,
        acknowledged_at: ack,
        created_at: new Date().toISOString(),
      };
      db.receipts.push(row);
      return { rows: [row] };
    }
    if (q.startsWith('SELECT r.*, p.parent_principal_id AS owner_account_id FROM connector_device_delivery_receipts')) {
      const cid = String(params[0]);
      const matching = db.receipts
        .filter((r) => r.connector_principal_id === cid || r.service_id === cid)
        .map((r) => ({ ...r, owner_account_id: db.principals.get(r.connector_principal_id)?.parent_principal_id }))
        .reverse();
      return { rows: matching };
    }
    return { rows: [] };
  };

  mockQuery.mockImplementation((sql: string, params: unknown[]) => exec(sql, params));
  mockConnect.mockImplementation(async () => ({ query: exec, release: () => undefined }));
}

describe('Task e40a192e — Verified connector devices, lifecycle, privacy, and three-device routing', () => {
  let db: SimDb;
  let server: http.Server;
  let baseUrl: string;
  let currentReq: Partial<AuthRequest>;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      const required = requiredScopeFor(req.method, req.path);
      const scopes = (currentReq.scopes ?? []) as string[];
      if (!scopesSatisfy(scopes, required)) {
        res.status(403).json({ error: 'Forbidden', code: 'SCOPE_DENIED', required });
        return;
      }
      Object.assign(req, currentReq);
      next();
    });
    app.use('/connectors', connectorsRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db = createSimDb();
    wireDb(db);
    mockAuditRecord.mockImplementation(async (entry) => {
      db.auditEvents.push(entry);
      return { id: 'audit-1' };
    });
    mockServiceList.mockImplementation(async () => [...db.services.values()]);
    mockServiceGet.mockImplementation(async (id: string) => db.services.get(id));
    mockFilterAuthorized.mockImplementation(async (_req, _action, items) => items);

    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['services:read', 'services:write', 'telemetry:write'],
      authorizationActor: {
        principalId: OWNER_A,
        handle: 'owner-a',
        role: 'user',
        scopes: ['services:read', 'services:write', 'telemetry:write'],
        authenticated: true,
        authMethod: 'session',
      },
    };
  });

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  it('surfaces published & draft inventory by organization, keeps unbound live registrations un-migrated, and suppresses personal IDs from other viewers', async () => {
    // Initially zero automatic migrations: all 5 live registrations start bindingState='unknown' & appear in unboundRegistrations.
    const initial = await call('GET', '/connectors/device-inventory?includeDraft=true');
    expect(initial.status).toBe(200);
    expect(initial.json.summary.total).toBe(5);
    expect(initial.json.summary.published).toBe(4);
    expect(initial.json.summary.draft).toBe(1);
    expect(initial.json.summary.confirmed).toBe(0);
    expect(initial.json.unboundRegistrations).toHaveLength(5);

    // Pair & confirm Desktop 1 (published, online, qualified) + Draft reporter (fresh telemetry, draft -> NOT launch ready).
    const pair1 = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      displayAlias: 'Owner Alpha Office Tower',
      workingLocation: 'C:\\workspace\\relayhall',
      enabledCapabilities: ['notify', 'implement', 'metrics'],
      adapterQualification: 'qualified',
      availability: 'online',
      confirmImmediately: true,
    });
    expect(pair1.status).toBe(201);
    expect(pair1.json.binding.bindingState).toBe('confirmed');

    // Draft connector paired to Desktop 2 (same owner, online, fresh reporting) stays NOT launch-ready!
    const pairDraft = await call('POST', `/connectors/${CONN_DRAFT_REPORTER}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP2,
      displayAlias: 'Owner Alpha Lab Desktop',
      enabledCapabilities: ['metrics'],
      adapterQualification: 'qualified',
      availability: 'online',
      confirmImmediately: true,
    });
    expect(pairDraft.status).toBe(201);

    const orgAlpha = await call('GET', '/connectors/device-inventory?organizationKey=org-alpha&includeDraft=true');
    expect(orgAlpha.status).toBe(200);
    const codex1 = orgAlpha.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    const draft1 = orgAlpha.json.items.find((i: any) => i.connectorPrincipalId === CONN_DRAFT_REPORTER);
    expect(codex1.displayAlias).toBe('Owner Alpha Office Tower');
    expect(codex1.workingLocation).toBe('C:\\workspace\\relayhall');
    expect(codex1.reportingFreshness).toBe('fresh');
    expect(codex1.launchReadiness).toBe('ready');
    expect(draft1.serviceStatus).toBe('draft');
    expect(draft1.reportingFreshness).toBe('fresh');
    expect(draft1.launchReadiness).toBe('not_ready');
    expect(draft1.launchBlockers).toContain('connector_draft');

    // Different viewer reading shared/on-approval registry inventory NEVER sees personal aliases, locations, or owner handles!
    currentReq = {
      principal: { id: OWNER_B, handle: 'owner-b', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['services:read'],
      authorizationActor: { principalId: OWNER_B, handle: 'owner-b', role: 'user', scopes: ['services:read'], authenticated: true, authMethod: 'session' },
    };
    const otherView = await call('GET', '/connectors/device-inventory?scope=registry&includeDraft=true');
    expect(otherView.status).toBe(200);
    const otherCodex1 = otherView.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    expect(otherCodex1.isViewerOwner).toBe(false);
    expect(otherCodex1.displayAlias).toBeNull();
    expect(otherCodex1.workingLocation).toBeNull();
    expect(otherCodex1.ownerHandle).toBeNull();
    expect(otherCodex1.deviceFingerprintShort).toBeNull();
    expect(otherCodex1.visibleDeviceLabel).toBe('Confirmed device (alias private)');
    expect(otherCodex1.launchReadiness).toBe('ready');
  });

  it('exercises three-device repeated-provider routing without failover and persists auditable delivery receipts', async () => {
    // 1. Desktop 1 -> Codex (published, online, confirmed)
    const p1 = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP1,
      displayAlias: 'Desktop Alpha',
      adapterQualification: 'qualified',
      availability: 'online',
      confirmImmediately: true,
    });
    // 2. Laptop 2 -> Codex (SAME provider name "Codex", OFFLINE, confirmed)
    const p2 = await call('POST', `/connectors/${CONN_CODEX_LAPTOP_OFFLINE}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_LAPTOP,
      displayAlias: 'Laptop Beta',
      adapterQualification: 'qualified',
      availability: 'offline',
      confirmImmediately: true,
    });
    // 3. Desktop 3 -> Claude Code (published, online, confirmed in org-beta)
    const p3 = await call('POST', `/connectors/${CONN_CLAUDE_DESKTOP2}/device-bindings/pair`, {
      organizationKey: 'org-beta',
      deviceFingerprintSha256: FP_DESKTOP2,
      displayAlias: 'Desktop Gamma',
      adapterQualification: 'qualified',
      availability: 'online',
      confirmImmediately: true,
    });
    expect(p1.status).toBe(201);
    expect(p2.status).toBe(201);
    expect(p3.status).toBe(201);

    // Send test event to offline Laptop Beta ("Codex"): MUST refuse offline & NEVER fail over to Desktop Alpha!
    const offlineDelivery = await call('POST', `/connectors/${CONN_CODEX_LAPTOP_OFFLINE}/device-bindings/test-event`, {
      expectedDeviceId: p2.json.binding.deviceId,
    });
    expect(offlineDelivery.status).toBe(409);
    expect(offlineDelivery.json.delivered).toBe(false);
    expect(offlineDelivery.json.receipt.outcome).toBe('offline');
    expect(offlineDelivery.json.receipt.reasonCode).toBe('DEVICE_OFFLINE_NO_FAILOVER');
    expect(offlineDelivery.json.receipt.failoverAttempted).toBe(false);
    expect(offlineDelivery.json.receipt.targetDeviceId).toBe(p2.json.binding.deviceId);

    // Send test event to online Desktop Alpha ("Codex"): reaches ONLY Desktop Alpha.
    const onlineDelivery = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/test-event`, {
      expectedDeviceId: p1.json.binding.deviceId,
    });
    expect(onlineDelivery.status).toBe(200);
    expect(onlineDelivery.json.delivered).toBe(true);
    expect(onlineDelivery.json.receipt.outcome).toBe('delivered');
    expect(onlineDelivery.json.receipt.targetDeviceId).toBe(p1.json.binding.deviceId);
    expect(onlineDelivery.json.receipt.failoverAttempted).toBe(false);

    // Confirm no receipts leaked to Desktop Gamma ("Claude Code") or Desktop Alpha from Laptop's attempt.
    const receiptsAlpha = await call('GET', `/connectors/${CONN_CODEX_DESKTOP1}/device-receipts`);
    expect(receiptsAlpha.json.receipts).toHaveLength(1);
    expect(receiptsAlpha.json.receipts[0].targetDeviceId).toBe(p1.json.binding.deviceId);
    const receiptsGamma = await call('GET', `/connectors/${CONN_CLAUDE_DESKTOP2}/device-receipts`);
    expect(receiptsGamma.json.receipts).toHaveLength(0);
    expect(db.auditEvents.some((e) => e.action === 'connector.device.delivery_receipt')).toBe(true);
  });

  it('handles full binding lifecycle: pairing, confirmation, rename, conflict repair, reinstall, pubkey update, org move, retire, and loss', async () => {
    // Unconfirmed pairing refuses test event.
    const paired = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      displayAlias: 'Alpha Box',
      adapterQualification: 'qualified',
      availability: 'online',
      confirmImmediately: false,
    });
    expect(paired.status).toBe(201);
    const bindingId = paired.json.binding.bindingId;
    const deviceId = paired.json.binding.deviceId;

    const unconfirmedSend = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/test-event`, {});
    expect(unconfirmedSend.status).toBe(409);
    expect(unconfirmedSend.json.receipt.outcome).toBe('unconfirmed');

    // Explicit owner confirmation enables delivery.
    const confirmed = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/confirm`, {});
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.binding.bindingState).toBe('confirmed');

    // Rename preserves stable deviceId.
    const renamed = await call('PATCH', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/alias`, {
      displayAlias: 'Alpha Workstation Renamed',
      workingLocation: 'D:\\repos\\relayhall',
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.binding.deviceId).toBe(deviceId);

    // Contact from a conflicting hardware fingerprint marks binding 'conflicting' and blocks delivery!
    const conflictContact = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_CONFLICTING,
      availability: 'online',
    });
    expect(conflictContact.status).toBe(409);
    expect(conflictContact.json.bindingState).toBe('conflicting');
    const conflictSend = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/test-event`, {});
    expect(conflictSend.status).toBe(409);
    expect(conflictSend.json.receipt.outcome).toBe('conflicting');

    // Repair resolves conflict cleanly.
    const repaired = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/repair`, {
      confirmImmediately: true,
    });
    expect(repaired.status).toBe(200);
    expect(repaired.json.binding.bindingState).toBe('confirmed');

    // Unannounced client reinstall (installEpoch 2 > 1) turns binding stale while report timestamp stays fresh.
    const reinstallContact = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_DESKTOP1,
      installEpoch: 2,
      clientVersion: '1.10.0',
    });
    expect(reinstallContact.status).toBe(409);
    expect(reinstallContact.json.bindingState).toBe('stale');
    expect(reinstallContact.json.reasonCode).toBe('REINSTALL_STALE');

    // Reconfirm + rotate key increments installEpoch & bindingGeneration cleanly.
    await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/confirm`, {});
    const rotated = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/rotate`, {
      newPublicKeySha256: PK_ROTATED,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.binding.deviceId).toBe(deviceId);
    expect(rotated.json.binding.installEpoch).toBe(2);

    // Contact with rotated key succeeds!
    const postRotateContact = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_ROTATED,
      installEpoch: 2,
      availability: 'online',
    });
    expect(postRotateContact.status).toBe(200);
    expect(postRotateContact.json.bindingState).toBe('confirmed');

    // Ownership transfer to OWNER_B revokes prior confirmation and puts new binding in pending_confirmation.
    const moved = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/move`, {
      targetOrganizationKey: 'org-beta',
      targetOwnerAccountId: OWNER_B,
    });
    expect(moved.status).toBe(200);
    expect(moved.json.binding.bindingState).toBe('pending_confirmation');
    expect(moved.json.binding.ownerAccountId).toBe(OWNER_B);

    // Old owner can no longer control transferred connector; new owner confirms, then marks lost -> credentials revoked.
    const oldOwnerDenied = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${moved.json.binding.newBindingId}/confirm`, {});
    expect(oldOwnerDenied.status).toBe(404);

    currentReq = {
      principal: { id: OWNER_B, handle: 'owner-b', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['services:read', 'services:write', 'telemetry:write'],
      authorizationActor: { principalId: OWNER_B, handle: 'owner-b', role: 'user', scopes: ['services:read', 'services:write', 'telemetry:write'], authenticated: true, authMethod: 'session' },
    };
    const newOwnerConfirmed = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${moved.json.binding.newBindingId}/confirm`, {
      displayAlias: 'Owner B Device',
    });
    expect(newOwnerConfirmed.status).toBe(200);
    // Outgoing owner credential was revoked during ownership transfer; new owner issues a fresh credential before loss test.
    expect(db.credentials.every((c) => !c.revoked_at)).toBe(false);
    db.credentials.push({ id: 'cred-b-1', principal_id: CONN_CODEX_DESKTOP1, credential_type: 'api_key', revoked_at: null, expires_at: null });

    const lost = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${moved.json.binding.newBindingId}/lost`, {
      reason: 'laptop_stolen',
    });
    expect(lost.status).toBe(200);
    expect(lost.json.binding.bindingState).toBe('lost');
    expect(lost.json.binding.revokedCredentials).toBe(1);

    // Subsequent contact & routing fail closed on lost device.
    const lostContact = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_DESKTOP1,
    });
    expect(lostContact.status).toBe(403);
    expect(lostContact.json.code).toBe('DEVICE_LOST');

    const lostSend = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/test-event`, {});
    expect(lostSend.status).toBe(409);
    expect(lostSend.json.receipt.outcome).toBe('lost');

    // Retire binding check on Laptop Beta.
    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['services:read', 'services:write', 'telemetry:write'],
      authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['services:read', 'services:write', 'telemetry:write'], authenticated: true, authMethod: 'session' },
    };
    const pairLap = await call('POST', `/connectors/${CONN_CODEX_LAPTOP_OFFLINE}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_LAPTOP,
      displayAlias: 'Laptop Beta',
      confirmImmediately: true,
    });
    const retired = await call('POST', `/connectors/${CONN_CODEX_LAPTOP_OFFLINE}/device-bindings/${pairLap.json.binding.bindingId}/retire`, {});
    expect(retired.status).toBe(200);
    expect(retired.json.binding.bindingState).toBe('retired');
  });

  it('rejects bearer token on owner-session device lifecycle mutations and supports direct service routing helper', async () => {
    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'principal_api_key',
      scopes: ['services:read', 'services:write'],
      authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['services:read', 'services:write'], authenticated: true, authMethod: 'principal_api_key' },
    };
    const bearerPair = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      deviceFingerprintSha256: FP_DESKTOP1,
      displayAlias: 'Bearer Reject',
    });
    expect(bearerPair.status).toBe(403);
    expect(bearerPair.json.code).toBe('OWNER_SESSION_REQUIRED');

    // Direct service routing helper rejects draft connector cleanly.
    const svc = new ConnectorDeviceBindingService();
    const client = { query: mockQuery } as any;
    const draftDelivery = await svc.routeAndDeliverToConfirmedDevice(client, {
      targetConnectorId: SVC_DRAFT_REPORTER,
      deliveryKind: 'task_wake',
      taskId: '99999999-9999-4999-8999-999999999999',
    });
    expect(draftDelivery.delivered).toBe(false);
    expect(draftDelivery.receipt.outcome).toBe('draft_connector');
    expect(draftDelivery.receipt.failoverAttempted).toBe(false);
  });

  it('blocks cross-owner contact spoof, invalid UUIDs, double pool release on dead sessions, and null-device repair (R1 B1/B2/B3)', async () => {
    // B1a: Invalid non-UUID connectorPrincipalId fails cleanly with 400 (never reaches PG 22P02).
    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['telemetry:write'],
      authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['telemetry:write'], authenticated: true, authMethod: 'session' },
    };
    const badUuid = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: 'not-a-uuid',
      deviceFingerprintSha256: FP_CONFLICTING,
    });
    expect(badUuid.status).toBe(400);
    expect(badUuid.json.code).toBe('INVALID_CONNECTOR_ID');

    // B1b: Non-owner with telemetry:write cannot flip another owner's confirmed binding to conflicting/stale/offline.
    const pairA = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP1,
      displayAlias: 'Desktop 1 Alpha',
      confirmImmediately: true,
    });
    expect(pairA.status).toBe(201);

    currentReq = {
      principal: { id: OWNER_B, handle: 'owner-b', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['telemetry:write'],
      authorizationActor: { principalId: OWNER_B, handle: 'owner-b', role: 'user', scopes: ['telemetry:write'], authenticated: true, authMethod: 'session' },
    };
    const crossOwnerSpoof = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_CONFLICTING,
      availability: 'offline',
    });
    expect(crossOwnerSpoof.status).toBe(404);
    expect(crossOwnerSpoof.json.code).toBe('CONNECTOR_NOT_FOUND');

    // B1c: Service principal reports heartbeat strictly for its own req.principal.id (ignoring spoofed body).
    currentReq = {
      principal: { id: CONN_CODEX_DESKTOP1, handle: 'codex-desktop1', kind: 'service', role: 'service', status: 'active' } as any,
      authMethod: 'principal_api_key',
      scopes: ['telemetry:write'],
      authorizationActor: { principalId: CONN_CODEX_DESKTOP1, handle: 'codex-desktop1', role: 'service', scopes: ['telemetry:write'], authenticated: true, authMethod: 'principal_api_key' },
    };
    const serviceContact = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: OWNER_B,
      deviceFingerprintSha256: FP_DESKTOP1,
      availability: 'online',
    });
    expect(serviceContact.status).toBe(200);
    expect(serviceContact.json.bindingState).toBe('confirmed');

    // B2: Dead/expired owner session never double-releases a pg client across lifecycle routes.
    let releaseCalls = 0;
    const prevConnectImpl = mockConnect.getMockImplementation();
    mockConnect.mockImplementation(async () => ({
      query: async (sql: string, params?: unknown[]) => mockQuery(sql, params),
      release: () => {
        releaseCalls += 1;
        if (releaseCalls > 1) throw new Error('Release called on client which has already been released to the pool');
      },
    }));
    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: '99999999-9999-4999-8999-deaddeaddead',
      scopes: ['services:read', 'services:write'],
      authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['services:read', 'services:write'], authenticated: true, authMethod: 'session' },
    };
    const deadSessionPair = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      deviceFingerprintSha256: FP_DESKTOP1,
    });
    expect(deadSessionPair.status).toBe(403);
    expect(deadSessionPair.json.code).toBe('OWNER_SESSION_REQUIRED');
    expect(releaseCalls).toBe(0);
    if (prevConnectImpl) mockConnect.mockImplementation(prevConnectImpl);

    // B3: Repairing an unbound/null-device binding without a fingerprint fails closed with 409 DEVICE_UNKNOWN.
    const nullDeviceBindingId = 'dead0000-0000-4000-8000-000000000099';
    db.bindings.set(nullDeviceBindingId, {
      id: nullDeviceBindingId,
      service_id: SVC_CODEX_DESKTOP1,
      connector_principal_id: CONN_UNBOUND_LEGACY,
      device_id: null,
      owner_account_id: OWNER_A,
      organization_key: 'org-alpha',
      binding_state: 'pending_confirmation',
      confirmed_at: null,
      confirmed_by_principal_id: null,
      binding_generation: 1,
      enabled_capabilities: ['verify'],
      adapter_qualification: 'codex_cli',
      working_location: 'C:\\repo',
      conflict_reason: null,
      stale_reason: null,
      revoked_at: null,
      revoked_reason: null,
      replaced_by_binding_id: null,
      updated_at: new Date().toISOString(),
    });
    currentReq = {
      principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
      authMethod: 'session',
      sessionId: SESSION_A,
      scopes: ['services:read', 'services:write'],
      authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['services:read', 'services:write'], authenticated: true, authMethod: 'session' },
    };
    const nullRepair = await call('POST', `/connectors/${CONN_UNBOUND_LEGACY}/device-bindings/${nullDeviceBindingId}/repair`, {});
    expect(nullRepair.status).toBe(409);
    expect(nullRepair.json.code).toBe('DEVICE_UNKNOWN');
  });

  it('validates and persists platform, enabledCapabilities, and adapterQualification on confirmed service contact', async () => {
    const asOwnerA = () => {
      currentReq = {
        principal: { id: OWNER_A, handle: 'owner-a', kind: 'human', role: 'user', status: 'active' } as any,
        authMethod: 'session',
        sessionId: SESSION_A,
        scopes: ['services:read', 'services:write', 'telemetry:write'],
        authorizationActor: { principalId: OWNER_A, handle: 'owner-a', role: 'user', scopes: ['services:read', 'services:write', 'telemetry:write'], authenticated: true, authMethod: 'session' },
      };
    };
    const asCodexService = () => {
      currentReq = {
        principal: { id: CONN_CODEX_DESKTOP1, handle: 'codex-desktop1', kind: 'service', role: 'service', status: 'active' } as any,
        authMethod: 'principal_api_key',
        scopes: ['telemetry:write'],
        authorizationActor: { principalId: CONN_CODEX_DESKTOP1, handle: 'codex-desktop1', role: 'service', scopes: ['telemetry:write'], authenticated: true, authMethod: 'principal_api_key' },
      };
    };

    // 1. Pair as pending_confirmation with default manual_only + ['notify'], no platform.
    asOwnerA();
    const paired = await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/pair`, {
      organizationKey: 'org-alpha',
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      displayAlias: 'Contact Persist Desktop',
      availability: 'online',
      confirmImmediately: false,
    });
    expect(paired.status).toBe(201);
    const bindingId = paired.json.binding.bindingId;

    // Pending service heartbeat does not mutate binding capabilities/qualification before confirmation.
    asCodexService();
    const pendingPing = await call('POST', '/connectors/device-bindings/contact', {
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      platform: 'windows-x64',
      enabledCapabilities: ['implement', 'verify'],
      adapterQualification: 'qualified',
    });
    expect(pendingPing.status).toBe(200);
    expect(pendingPing.json.bindingState).toBe('pending_confirmation');

    asOwnerA();
    await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/confirm`, {});
    const beforeInv = await call('GET', '/connectors/device-inventory?scope=own');
    const beforeRow = beforeInv.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    expect(beforeRow.adapterQualification).toBe('manual_only');
    expect(beforeRow.enabledCapabilities).toEqual(['notify']);
    expect(beforeRow.platform).toBeNull();
    expect(beforeRow.launchReadiness).toBe('manual_only');
    expect(beforeRow.launchBlockers).toContain('manual_start_only');

    // 2. Omitting optional fields remains backwards-compatible and preserves existing values.
    asCodexService();
    const minimalPing = await call('POST', '/connectors/device-bindings/contact', {
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      availability: 'online',
    });
    expect(minimalPing.status).toBe(200);

    // 3. Malformed platform / enabledCapabilities / adapterQualification fail closed with 422.
    for (const badBody of [
      { deviceFingerprintSha256: FP_DESKTOP1, platform: 123 },
      { deviceFingerprintSha256: FP_DESKTOP1, platform: '   ' },
      { deviceFingerprintSha256: FP_DESKTOP1, platform: 'x'.repeat(65) },
      { deviceFingerprintSha256: FP_DESKTOP1, enabledCapabilities: 'implement' },
      { deviceFingerprintSha256: FP_DESKTOP1, enabledCapabilities: ['implement', 'root'] },
      { deviceFingerprintSha256: FP_DESKTOP1, adapterQualification: 'bogus' },
      { deviceFingerprintSha256: FP_DESKTOP1, adapterQualification: '' },
    ]) {
      const badRes = await call('POST', '/connectors/device-bindings/contact', badBody);
      expect(badRes.status).toBe(422);
    }

    // 4. Non-service (owner) caller cannot alter binding capabilities/qualification via /contact.
    asOwnerA();
    const ownerPing = await call('POST', '/connectors/device-bindings/contact', {
      connectorPrincipalId: CONN_CODEX_DESKTOP1,
      deviceFingerprintSha256: FP_DESKTOP1,
      platform: 'linux-x64',
      enabledCapabilities: ['implement'],
      adapterQualification: 'qualified',
    });
    expect(ownerPing.status).toBe(200);
    const afterOwnerInv = await call('GET', '/connectors/device-inventory?scope=own');
    const afterOwnerRow = afterOwnerInv.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    expect(afterOwnerRow.adapterQualification).toBe('manual_only');
    expect(afterOwnerRow.enabledCapabilities).toEqual(['notify']);
    expect(afterOwnerRow.platform).toBeNull();

    // 5. Key mismatch (409 stale) never updates capabilities/qualification/platform.
    asCodexService();
    const mismatchPing = await call('POST', '/connectors/device-bindings/contact', {
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_ROTATED,
      platform: 'windows-x64',
      enabledCapabilities: ['implement'],
      adapterQualification: 'qualified',
    });
    expect(mismatchPing.status).toBe(409);
    expect(mismatchPing.json.reasonCode).toBe('DEVICE_KEY_MISMATCH');

    asOwnerA();
    await call('POST', `/connectors/${CONN_CODEX_DESKTOP1}/device-bindings/${bindingId}/confirm`, {});

    // 6. Authenticated service contact on confirmed matched binding upgrades manual_start_only -> qualified (ready).
    asCodexService();
    const upgradePing = await call('POST', '/connectors/device-bindings/contact', {
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      clientVersion: '1.0.0-beta.275',
      platform: 'windows-x64',
      enabledCapabilities: ['implement', 'verify', 'notify', 'metrics'],
      adapterQualification: 'qualified',
      availability: 'online',
      signalKind: 'heartbeat',
    });
    expect(upgradePing.status).toBe(200);
    expect(upgradePing.json.bindingState).toBe('confirmed');

    asOwnerA();
    const upgradedInv = await call('GET', '/connectors/device-inventory?scope=own');
    const upgradedRow = upgradedInv.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    expect(upgradedRow.platform).toBe('windows-x64');
    expect(upgradedRow.clientVersion).toBe('1.0.0-beta.275');
    expect(upgradedRow.enabledCapabilities).toEqual(['implement', 'verify', 'notify', 'metrics']);
    expect(upgradedRow.adapterQualification).toBe('qualified');
    expect(upgradedRow.launchReadiness).toBe('ready');
    expect(upgradedRow.launchBlockers).toEqual([]);

    // 7. Partial service update preserves omitted fields while updating provided ones.
    asCodexService();
    const partialPing = await call('POST', '/connectors/device-bindings/contact', {
      deviceFingerprintSha256: FP_DESKTOP1,
      devicePublicKeySha256: PK_INITIAL,
      adapterQualification: 'notification_only',
    });
    expect(partialPing.status).toBe(200);

    asOwnerA();
    const partialInv = await call('GET', '/connectors/device-inventory?scope=own');
    const partialRow = partialInv.json.items.find((i: any) => i.connectorPrincipalId === CONN_CODEX_DESKTOP1);
    expect(partialRow.platform).toBe('windows-x64');
    expect(partialRow.enabledCapabilities).toEqual(['implement', 'verify', 'notify', 'metrics']);
    expect(partialRow.adapterQualification).toBe('notification_only');
    expect(partialRow.launchReadiness).toBe('manual_only');
    expect(partialRow.launchBlockers).toEqual(['notification_only']);
  });

  it('classifies API-only and metrics:read connectors (e.g. Prometheus) to suppress false draft, device_unknown, and manual_start_only blockers', async () => {
    const CONN_PROMETHEUS = 'aaaa0009-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SVC_PROMETHEUS = 'bbbb0009-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const CONN_API_SCRIPT = 'aaaa0010-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SVC_API_SCRIPT = 'bbbb0010-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    db.principals.set(CONN_PROMETHEUS, {
      id: CONN_PROMETHEUS, handle: 'prometheus', display_name: 'Prometheus', kind: 'service', role: 'service',
      status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: null,
      device_name: null, share_os_hostname: true,
    });
    db.services.set(SVC_PROMETHEUS, {
      id: SVC_PROMETHEUS, slug: 'prometheus', name: 'Prometheus', kind: 'connector', status: 'draft',
      delivery_mode: 'none', telemetry_tier: 'none', selectability: 'personal', organization_key: 'default',
      principal_id: CONN_PROMETHEUS,
    });
    db.credentials.push({
      id: 'cccc0009-cccc-4ccc-8ccc-cccccccccccc', principal_id: CONN_PROMETHEUS,
      credential_type: 'api_key', transport: 'any', scopes: ['metrics:read'], revoked_at: null, expires_at: null,
    });

    db.principals.set(CONN_API_SCRIPT, {
      id: CONN_API_SCRIPT, handle: 'ci-api-script', display_name: 'CI API Script', kind: 'service', role: 'service',
      status: 'active', parent_principal_id: OWNER_A, owner_control_account_id: OWNER_A, last_seen_at: null,
      device_name: null, share_os_hostname: true,
    });
    db.services.set(SVC_API_SCRIPT, {
      id: SVC_API_SCRIPT, slug: 'ci-api-script', name: 'CI API Script', kind: 'connector', status: 'draft',
      delivery_mode: 'none', telemetry_tier: 'none', selectability: 'personal', organization_key: 'default',
      principal_id: CONN_API_SCRIPT,
    });
    db.credentials.push({
      id: 'cccc0010-cccc-4ccc-8ccc-cccccccccccc', principal_id: CONN_API_SCRIPT,
      credential_type: 'api_key', transport: 'api', scopes: ['tasks:read', 'reports:read'], revoked_at: null, expires_at: null,
    });

    const inv = await call('GET', '/connectors/device-inventory?scope=own&includeDraft=true');
    expect(inv.status).toBe(200);
    const prom = inv.json.items.find((i: any) => i.connectorPrincipalId === CONN_PROMETHEUS);
    const script = inv.json.items.find((i: any) => i.connectorPrincipalId === CONN_API_SCRIPT);

    expect(prom.isApiOnly).toBe(true);
    expect(prom.isUnboundLiveRegistration).toBe(false);
    expect(prom.launchBlockers).toEqual([]);
    expect(prom.launchReadiness).toBe('ready');

    expect(script.isApiOnly).toBe(true);
    expect(script.isUnboundLiveRegistration).toBe(false);
    expect(script.launchBlockers).toEqual([]);
    expect(script.launchReadiness).toBe('ready');
  });

  it('RH-21 suppresses false binding_unknown and device_unknown when wakeRing is not_supported on a manual_only harness (VS Code)', () => {
    const { computeDeviceReadiness } = require('../services/ConnectorDeviceBindingService');
    const readiness = computeDeviceReadiness({
      serviceStatus: 'published',
      principalStatus: 'active',
      held: false,
      hasActiveCredential: true,
      bindingState: 'unknown',
      availability: 'unknown',
      lastContactAt: null,
      lastReportAt: new Date().toISOString(),
      adapterQualification: 'manual_only',
      wakeRingState: 'not_supported',
      isApiOnly: false,
    });
    expect(readiness.launchReadiness).toBe('manual_only');
    expect(readiness.launchBlockers).toEqual(['manual_start_only']);
  });
});
