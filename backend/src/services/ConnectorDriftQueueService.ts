/**
 * ConnectorDriftQueueService — Connector option lifecycle, slice OL-3 (card
 * e8abb985, design v0.2 §5 "Affected assignments", §4.2 C2, §4.5 C3, §11 Q9).
 *
 * The queue is COMPUTED ON READ, like the drift itself (§2.3): every holder of
 * execution choices the caller may read - an open Task's role, a Project or
 * Phase default, a Blueprint draft or review version - is judged by the one
 * drift engine (ExecutionDriftService), and the findings are grouped by
 * (Connector, withdrawn address). No queue rows are stored.
 *
 * WHO SEES WHAT.
 *   - Holders are admitted by the caller's own read authority BEFORE anything is
 *     judged or counted (`narrow`, which the route builds from
 *     `filterAuthorizedResources`): an unreadable holder is neither listed nor
 *     counted, and nothing says "N more you cannot see" (§11 Q9). Each holder
 *     kind also needs its own ceiling: Tasks `tasks:read`, Project defaults
 *     `projects:read`, Phase defaults `phases:read`, Blueprint drafts
 *     `blueprints:write` (the rule a draft read has).
 *   - Descriptor detail (the Connector, the address, the legacy label, the
 *     retired-in version and date, a held value) goes only to a caller who can
 *     read the Connector (`canReadConnectorService`, the test of §4.1/§4.2). A
 *     holder whose Connector the caller cannot read is grouped by its CLASS
 *     only (`concealed|<CLASS>`) and its item names the holder, the role, the
 *     classes and whether runs are held - nothing else (C2).
 *   - A unit input value a person typed never forms an address (§2.1), so it
 *     reaches no group key and no item; an item's `heldValue` exists only for a
 *     value the descriptor itself declares (C3, as the engine emits it).
 *
 * THE ACTION CENTER (§5, kind `adjust`): `adjustSummaries` answers, per
 * Connector the caller can read, how many holders whose drift HOLDS automatic
 * runs the caller may CHANGE (write on the Task or the Blueprint, the owner of
 * the Project for a default). One item per (Connector, caller); its `since` is
 * the Connector's current version's publish time, so a new publish that adds
 * holders reads as unseen again. A Connector the caller cannot read gives no
 * item: its id would be descriptor detail, and the tab the item links to is a
 * Connector reader's page.
 */
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { AccessMapLruCache } from './AccessMapCache';
import { readExecutionChoicesEnforced } from '../utils/executionOptionsPolicy';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor, type AuthorizationAction } from './AuthorizationService';
import { BlueprintRegistryService } from './BlueprintRegistryService';
import { canReadConnectorService, readableConnectorServiceIds, type Queryable } from './ConnectorSelectabilityService';
import { OPEN_TASK_STATUSES } from './DescriptorPublishImpact';
import { executionDriftService, type DriftedRole } from './ExecutionDriftService';
import { BLOCKING_DRIFT_CLASSES, DRIFT_CLASSES, type DriftClass, type DriftItem, type DriftRole } from '../utils/optionDrift';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';

export const DRIFT_HOLDER_KINDS = ['task', 'projectDefault', 'phaseDefault', 'blueprintDraft'] as const;
export type DriftHolderKind = (typeof DRIFT_HOLDER_KINDS)[number];
export type DriftHolderCounts = Record<DriftHolderKind, number> & { total: number };

/** Items per page of one group (`?group=`): default and ceiling. */
export const DRIFT_PAGE_DEFAULT = 50;
export const DRIFT_PAGE_MAX = 200;
/** The most open Tasks one read scans for Connector holders; past it the answer says `capped`. */
export const DRIFT_TASK_SCAN_CAP = 5000;

/** The narrowing ONE caller's read (or change) authority applies: the ids of `type` it admits. */
export type DriftNarrowing = (type: 'task' | 'project' | 'phase' | 'blueprint', action: AuthorizationAction, ids: string[]) => Promise<Set<string>>;

export interface DriftQueueViewer {
  actor: AuthorizationActor;
  narrow: DriftNarrowing;
}

/** The narrowing straight from an actor (the Action Center, which has no request): the SAME decision `filterAuthorizedResources` makes. */
export function actorDriftNarrowing(actor: AuthorizationActor, q?: Queryable): DriftNarrowing {
  return async (type, action, ids) => {
    if (ids.length === 0) return new Set();
    const allowed = q
      ? await authorizationRepository.authorizedIds(actor, type, ids, action, q)
      : await authorizationRepository.authorizedIds(actor, type, ids, action);
    return new Set([...allowed].map((id) => String(id).toLowerCase()));
  };
}

export interface DriftHolderRef {
  kind: DriftHolderKind;
  /** Task id, Project id, Phase id or Blueprint id. */
  id: string;
  role: DriftRole;
  title: string;
  href: string;
  projectId?: string | null;
  /** Blueprint drafts: the version and the role entry's task key. */
  version?: number;
  status?: string;
  taskKey?: string;
}

/** One drifted holder role on one Connector, before grouping and projection. */
interface Entry {
  holder: DriftHolderRef;
  serviceId: string;
  classes: DriftClass[];
  items: DriftItem[];
  blocksAutoRun: boolean;
  pinnedVersion: number | null;
  currentVersion: number;
  sortKey: string;
}

/** A group a Connector reader sees: one withdrawn (or otherwise drifted) address on one Connector. */
export interface DriftGroup {
  key: string;
  concealed: false;
  serviceId: string;
  connectorName: string;
  address: string;
  legacyLabel: string;
  classes: DriftClass[];
  retiredInVersion?: number;
  retiredAt?: string | null;
  currentVersion: number;
  blocksAutoRun: boolean;
  counts: DriftHolderCounts;
}

/** A group for holders whose Connector the caller cannot read: the class, the counts, nothing about the Connector (C2). */
export interface ConcealedDriftGroup {
  key: string;
  concealed: true;
  classes: DriftClass[];
  blocksAutoRun: boolean;
  counts: DriftHolderCounts;
}

export interface DriftQueueItem {
  holder: DriftHolderRef;
  classes: DriftClass[];
  blocksAutoRun: boolean;
  /** Connector readers only. */
  legacyLabel?: string;
  heldValue?: string;
  retiredInVersion?: number;
  retiredAt?: string | null;
  pinnedVersion?: number | null;
  currentVersion?: number;
}

export interface DriftQueueAnswer {
  groups: Array<DriftGroup | ConcealedDriftGroup>;
  counts: { groups: number; holders: DriftHolderCounts };
  /** True when more open Tasks hold a Connector than one read scans. */
  capped: boolean;
}

export interface DriftGroupPage {
  group: DriftGroup | ConcealedDriftGroup;
  items: DriftQueueItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface AdjustSummary {
  serviceId: string;
  connectorName: string;
  /** The current descriptor version's publish time: the occurrence the item stands for. */
  since: string;
  counts: DriftHolderCounts;
}

const KIND_ORDER: Record<DriftHolderKind, number> = { projectDefault: 0, phaseDefault: 1, task: 2, blueprintDraft: 3 };
const ROLE_ORDER: Record<DriftRole, number> = { implementer: 0, shepherd: 1, verifier: 2 };
const CLASS_ORDER = new Map(DRIFT_CLASSES.map((c, i) => [c, i]));
export const CONCEALED_GROUP_PREFIX = 'concealed|';

/** One remap candidate (card e8abb985 OL-4): a holder role of one group, keyed as the preview names it. */
export interface RemapCandidate {
  itemKey: string;
  holder: DriftHolderRef;
  classes: DriftClass[];
  heldValue?: string;
  pinnedVersion: number | null;
  currentVersion: number;
}

function emptyCounts(): DriftHolderCounts {
  return { task: 0, projectDefault: 0, phaseDefault: 0, blueprintDraft: 0, total: 0 };
}

function sortClasses(classes: Iterable<DriftClass>): DriftClass[] {
  return [...new Set(classes)].sort((a, b) => (CLASS_ORDER.get(a) ?? 99) - (CLASS_ORDER.get(b) ?? 99));
}

function holderKey(h: DriftHolderRef): string {
  return `${h.kind}|${h.id}|${h.role}|${h.taskKey ?? ''}|${h.version ?? ''}`;
}

/** An item's class holds runs (NEVER_OFFERED only where the role-level answer, which read the switch, says so). */
function itemBlocks(cls: DriftClass, entry: Entry): boolean {
  return BLOCKING_DRIFT_CLASSES.has(cls) || (cls === 'NEVER_OFFERED' && entry.blocksAutoRun);
}

/** The addresses an entry is grouped under, with the item that carries each (PIN_BEHIND has none of its own). */
function addressedItems(entry: Entry): DriftItem[] {
  const out = [...entry.items];
  if (entry.classes.includes('PIN_BEHIND') && entry.pinnedVersion !== null) {
    out.push({ class: 'PIN_BEHIND', address: `pin:${entry.pinnedVersion}`, legacyLabel: `v${entry.pinnedVersion}` });
  }
  return out;
}

export function encodeDriftCursor(sortKey: string): string {
  return Buffer.from(sortKey, 'utf8').toString('base64url');
}

export function decodeDriftCursor(raw: unknown): string | null | 'invalid' {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 600 || !/^[A-Za-z0-9_-]+$/.test(raw)) return 'invalid';
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  return /^\d\|[0-9a-z-]{36}\|\d\|/.test(decoded) ? decoded : 'invalid';
}

const blueprintRegistry = new BlueprintRegistryService(jsonBodyOptions);

type CollectionOptions = { serviceId?: string | null; action: 'read' | 'change' };
interface AdjustGroup {
  counts: DriftHolderCounts;
  // Current computed membership only. No caller's stored seen mark is cached.
  members: Buffer;
}

// Even a 15,000-role scan fits. A larger answer is still served in full,
// without adding it to the process cache (at most 32 MiB of packed data).
const ADJUST_CACHE_ENTRIES = 32;
const ADJUST_CACHE_MAX_MEMBERS = 32_768;
const ADJUST_CACHE_TTL_MS = 60_000;

interface Candidates {
  tasks: Map<string, { title: string; project_id: string | null }>;
  defaults: Array<{ scope_id: string; scope_type: 'project' | 'phase'; name: string; project_id: string }>;
  capped: boolean;
}

export class ConnectorDriftQueueService {
  /**
   * Every drifted holder role the caller may read (or, with `action: 'change'`,
   * change), optionally on one Connector. Authority is decided BEFORE drift
   * is judged, so nothing unadmitted is ever counted.
   */
  private async candidates(q: Queryable, viewer: DriftQueueViewer, options: CollectionOptions): Promise<Candidates> {
    const { actor } = viewer;
    const serviceId = options.serviceId ? options.serviceId.toLowerCase() : null;
    const ceiling = (scope: 'tasks:read' | 'projects:read' | 'phases:read' | 'blueprints:write') => authorizationService.authorizeRoute(actor, scope).allowed;
    const tasks: Candidates['tasks'] = new Map();
    const defaults: Candidates['defaults'] = [];
    let capped = false;

    // Open Tasks: only those with a Connector holder are candidates (a worker with no
    // Connector, "Anyone", and a Person-held role never drift).
    if (ceiling('tasks:read')) {
      const found = await q.query(
        `SELECT t.id::text AS id, t.title, t.project_id::text AS project_id
           FROM tasks t
           LEFT JOIN services ss ON ss.principal_id = t.shepherd_principal_id AND ss.kind = 'connector'
           LEFT JOIN services vs ON vs.principal_id = t.verifier_principal_id AND vs.kind = 'connector'
          WHERE t.archived_at IS NULL
            AND t.status = ANY($1::text[])
            AND (
              ($2::uuid IS NULL AND (
                t.execution_service_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM task_role_profiles p
                            WHERE p.task_id = t.id
                              AND (p.service_id IS NOT NULL
                                OR (p.role = 'shepherd' AND ss.id IS NOT NULL)
                                OR (p.role = 'verifier' AND vs.id IS NOT NULL)))))
              OR t.execution_service_id = $2::uuid
              OR ss.id = $2::uuid OR vs.id = $2::uuid
              OR EXISTS (SELECT 1 FROM task_role_profiles p WHERE p.task_id = t.id AND p.service_id = $2::uuid)
            )
          ORDER BY t.id
          LIMIT $3`,
        [[...OPEN_TASK_STATUSES], serviceId, DRIFT_TASK_SCAN_CAP + 1],
      );
      const rows = found.rows.slice(0, DRIFT_TASK_SCAN_CAP);
      capped = found.rows.length > DRIFT_TASK_SCAN_CAP;
      const ids = rows.map((r: any) => String(r.id).toLowerCase());
      let admitted = await viewer.narrow('task', 'read', ids);
      if (options.action === 'change' && admitted.size > 0) {
        const writable = await viewer.narrow('task', 'write', [...admitted]);
        admitted = new Set([...admitted].filter((id) => writable.has(id)));
      }
      for (const row of rows) {
        const id = String(row.id).toLowerCase();
        if (admitted.has(id)) tasks.set(id, row);
      }
    }

    // Project and Phase defaults (Shepherd / Verifier profiles).
    const readsProjects = ceiling('projects:read');
    const readsPhases = ceiling('phases:read');
    if (readsProjects || readsPhases) {
      const found = await q.query(
        `SELECT DISTINCT d.scope_type, d.scope_id::text AS scope_id,
                COALESCE(p.name, ph.name) AS name,
                COALESCE(p.id, ph.project_id)::text AS project_id,
                COALESCE(p.owner_principal_id, php.owner_principal_id)::text AS owner_id
           FROM scope_default_role_profiles d
           LEFT JOIN projects p ON d.scope_type = 'project' AND p.id = d.scope_id
           LEFT JOIN phases ph ON d.scope_type = 'phase' AND ph.id = d.scope_id
           LEFT JOIN projects php ON php.id = ph.project_id
          WHERE d.role IN ('shepherd', 'verifier')
            AND ((p.id IS NOT NULL AND p.status <> 'archived') OR (ph.id IS NOT NULL AND php.status <> 'archived'))
          ORDER BY 2`,
      );
      const scopes = found.rows.filter((r: any) => (r.scope_type === 'project' ? readsProjects : readsPhases));
      const admittedProjects = await viewer.narrow('project', 'read',
        scopes.filter((r: any) => r.scope_type === 'project').map((r: any) => String(r.scope_id).toLowerCase()));
      const admittedPhases = await viewer.narrow('phase', 'read',
        scopes.filter((r: any) => r.scope_type === 'phase').map((r: any) => String(r.scope_id).toLowerCase()));
      for (const r of scopes) {
        const id = String(r.scope_id).toLowerCase();
        const isProject = r.scope_type === 'project';
        if (!(isProject ? admittedProjects : admittedPhases).has(id)) continue;
        // Setting a default is the Project owner's act (DEFAULT_ROLE_PROFILE_REQUIRES_OWNER).
        if (options.action === 'change' && (!actor.principalId || String(r.owner_id ?? '') !== String(actor.principalId).toLowerCase())) continue;
        defaults.push(r);
      }
    }
    return { tasks, defaults, capped };
  }

  private async collect(
    q: Queryable,
    viewer: DriftQueueViewer,
    options: CollectionOptions,
    admitted?: Candidates,
    writableBlueprints?: Set<string>,
    enforced?: boolean,
  ): Promise<{ entries: Entry[]; capped: boolean }> {
    const { tasks, defaults, capped } = admitted ?? await this.candidates(q, viewer, options);
    const { actor } = viewer;
    const serviceId = options.serviceId ? options.serviceId.toLowerCase() : null;
    const entries: Entry[] = [];
    if (tasks.size > 0) {
      const drifted = await executionDriftService.driftedRolesForTasks(q, [...tasks.keys()], enforced);
      for (const [taskId, roles] of drifted) {
        if (!tasks.has(taskId)) continue;
        const row = tasks.get(taskId);
        for (const d of roles) {
          entries.push(this.entry({
            kind: 'task', id: taskId, role: d.role, title: String(row?.title ?? ''),
            href: `/tasks/${taskId}`, projectId: row?.project_id ?? null,
          }, d));
        }
      }
    }

    for (const r of defaults) {
      const id = String(r.scope_id).toLowerCase();
      const isProject = r.scope_type === 'project';
      const drifted = await executionDriftService.driftedScopeDefaults(q, isProject ? 'project' : 'phase', id, enforced);
      for (const d of drifted) {
        entries.push(this.entry({
          kind: isProject ? 'projectDefault' : 'phaseDefault', id, role: d.role, title: String(r.name ?? ''),
          href: `/projects?open=${encodeURIComponent(String(r.project_id ?? id))}`, projectId: r.project_id ?? null,
        }, d));
      }
    }

    // Blueprint drafts and review versions: judged inside the registry; a Connector this
    // caller cannot read is not judged there at all, so it never reaches a group.
    if (authorizationService.authorizeRoute(actor, 'blueprints:write').allowed && writableBlueprints?.size !== 0) {
      const holders = await blueprintRegistry.driftHolders(q as any, actor, async (ids) =>
        writableBlueprints ?? viewer.narrow('blueprint', 'write', ids.map((id) => id.toLowerCase())));
      for (const bp of holders) {
        for (const mark of bp.marks) {
          if (!mark.serviceId || mark.currentVersion === undefined) continue;
          if (serviceId && mark.serviceId.toLowerCase() !== serviceId) continue;
          entries.push({
            holder: {
              kind: 'blueprintDraft', id: bp.blueprintId.toLowerCase(), role: mark.role, title: bp.name,
              href: `/blueprints/${bp.blueprintId}/versions/${bp.version}/build/tasks/${encodeURIComponent(mark.taskKey)}`,
              version: bp.version, status: bp.status, taskKey: mark.taskKey,
            },
            serviceId: mark.serviceId.toLowerCase(),
            classes: mark.classes,
            items: (mark.items ?? []).map((i) => ({
              class: i.class, address: i.address, legacyLabel: i.legacyLabel,
              ...(i.retiredInVersion !== undefined ? { retiredInVersion: i.retiredInVersion, retiredAt: i.retiredAt ?? null } : {}),
            })),
            blocksAutoRun: mark.blocksAutoRun,
            pinnedVersion: null,
            currentVersion: mark.currentVersion,
            sortKey: `${KIND_ORDER.blueprintDraft}|${bp.blueprintId.toLowerCase()}|${ROLE_ORDER[mark.role]}|${String(bp.version).padStart(10, '0')}|${mark.taskKey}`,
          });
        }
      }
    }

    const filtered = serviceId ? entries.filter((e) => e.serviceId === serviceId) : entries;
    filtered.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    return { entries: filtered, capped };
  }

  private entry(holder: DriftHolderRef, d: DriftedRole): Entry {
    return {
      holder,
      serviceId: d.serviceId.toLowerCase(),
      classes: d.classes,
      items: d.items,
      blocksAutoRun: d.blocksAutoRun,
      pinnedVersion: d.pinnedVersion,
      currentVersion: d.currentVersion,
      sortKey: `${KIND_ORDER[holder.kind]}|${holder.id}|${ROLE_ORDER[holder.role]}|`,
    };
  }

  /** Which of these Connectors the caller reads (C2), and their names. */
  private async connectorsFor(q: Queryable, actor: AuthorizationActor, serviceIds: string[]): Promise<Map<string, { name: string; readable: boolean }>> {
    const out = new Map<string, { name: string; readable: boolean }>();
    const ids = [...new Set(serviceIds)];
    if (ids.length === 0) return out;
    const names = await q.query(`SELECT id::text AS id, name, slug FROM services WHERE id = ANY($1::uuid[])`, [ids]);
    const nameOf = new Map(names.rows.map((r: any) => [String(r.id).toLowerCase(), String(r.name ?? r.slug ?? r.id)]));
    for (const id of ids) {
      const readable = await canReadConnectorService(q, actor, id);
      out.set(id, { name: readable ? (nameOf.get(id) ?? id) : '', readable });
    }
    return out;
  }

  /** Group entries: by (Connector, address) for a Connector reader, by class otherwise (C2). */
  private group(entries: Entry[], connectors: Map<string, { name: string; readable: boolean }>): Map<string, { group: DriftGroup | ConcealedDriftGroup; members: Array<{ entry: Entry; item: DriftItem | null }> }> {
    const groups = new Map<string, { group: DriftGroup | ConcealedDriftGroup; members: Array<{ entry: Entry; item: DriftItem | null }>; seen: Set<string> }>();
    const touch = (key: string, make: () => DriftGroup | ConcealedDriftGroup) => {
      let g = groups.get(key);
      if (!g) { g = { group: make(), members: [], seen: new Set() }; groups.set(key, g); }
      return g;
    };
    for (const entry of entries) {
      const connector = connectors.get(entry.serviceId);
      if (connector?.readable) {
        for (const item of addressedItems(entry)) {
          const key = `${entry.serviceId}|${item.address}`;
          const g = touch(key, () => ({
            key, concealed: false, serviceId: entry.serviceId, connectorName: connector.name,
            address: item.address, legacyLabel: item.legacyLabel, classes: [],
            ...(item.retiredInVersion !== undefined ? { retiredInVersion: item.retiredInVersion, retiredAt: item.retiredAt ?? null } : {}),
            currentVersion: entry.currentVersion, blocksAutoRun: false, counts: emptyCounts(),
          }));
          const group = g.group as DriftGroup;
          group.classes = sortClasses([...group.classes, item.class]);
          group.blocksAutoRun = group.blocksAutoRun || itemBlocks(item.class, entry);
          const hk = holderKey(entry.holder);
          if (!g.seen.has(hk)) {
            g.seen.add(hk);
            group.counts[entry.holder.kind] += 1;
            group.counts.total += 1;
          }
          g.members.push({ entry, item });
        }
      } else {
        for (const cls of entry.classes) {
          const key = `${CONCEALED_GROUP_PREFIX}${cls}`;
          const g = touch(key, () => ({ key, concealed: true, classes: [cls], blocksAutoRun: false, counts: emptyCounts() }));
          const group = g.group as ConcealedDriftGroup;
          group.blocksAutoRun = group.blocksAutoRun || (BLOCKING_DRIFT_CLASSES.has(cls) || (cls === 'NEVER_OFFERED' && entry.blocksAutoRun));
          const hk = holderKey(entry.holder);
          if (!g.seen.has(hk)) {
            g.seen.add(hk);
            group.counts[entry.holder.kind] += 1;
            group.counts.total += 1;
            g.members.push({ entry, item: null });
          }
        }
      }
    }
    return groups;
  }

  private static order(a: DriftGroup | ConcealedDriftGroup, b: DriftGroup | ConcealedDriftGroup): number {
    if (a.concealed !== b.concealed) return a.concealed ? 1 : -1;
    if (!a.concealed && !b.concealed) {
      const byName = a.connectorName.localeCompare(b.connectorName);
      if (byName !== 0) return byName;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  }

  /** `GET /drift` and `GET /services/:id/drift`: the groups and their counts. */
  async list(q: Queryable, viewer: DriftQueueViewer, options: { serviceId?: string | null } = {}): Promise<DriftQueueAnswer> {
    const { entries, capped } = await this.collect(q, viewer, { serviceId: options.serviceId, action: 'read' });
    const connectors = await this.connectorsFor(q, viewer.actor, entries.map((e) => e.serviceId));
    const grouped = this.group(entries, connectors);
    const holders = emptyCounts();
    const seen = new Set<string>();
    for (const e of entries) {
      const hk = holderKey(e.holder);
      if (seen.has(hk)) continue;
      seen.add(hk);
      holders[e.holder.kind] += 1;
      holders.total += 1;
    }
    const groups = [...grouped.values()].map((g) => g.group).sort(ConnectorDriftQueueService.order);
    return { groups, counts: { groups: groups.length, holders }, capped };
  }

  /** `?group=KEY`: one group's items, keyset-paged by holder. Null when the caller has no such group. */
  async page(
    q: Queryable,
    viewer: DriftQueueViewer,
    key: string,
    options: { serviceId?: string | null; cursor: string | null; limit: number },
  ): Promise<DriftGroupPage | null> {
    const { entries } = await this.collect(q, viewer, { serviceId: options.serviceId, action: 'read' });
    const connectors = await this.connectorsFor(q, viewer.actor, entries.map((e) => e.serviceId));
    const found = this.group(entries, connectors).get(key);
    if (!found) return null;
    const after = options.cursor;
    const members = found.members
      .filter((m) => after === null || m.entry.sortKey > after)
      .sort((a, b) => (a.entry.sortKey < b.entry.sortKey ? -1 : a.entry.sortKey > b.entry.sortKey ? 1 : 0));
    // One row per holder role in a group (an address appears once per holder).
    const unique: typeof members = [];
    const keys = new Set<string>();
    for (const m of members) {
      if (keys.has(m.entry.sortKey)) continue;
      keys.add(m.entry.sortKey);
      unique.push(m);
    }
    const slice = unique.slice(0, options.limit);
    const items: DriftQueueItem[] = slice.map(({ entry, item }) => {
      if (found.group.concealed || item === null) {
        return { holder: entry.holder, classes: entry.classes, blocksAutoRun: entry.blocksAutoRun };
      }
      return {
        holder: entry.holder,
        classes: [item.class],
        blocksAutoRun: itemBlocks(item.class, entry),
        legacyLabel: item.legacyLabel,
        ...(item.heldValue !== undefined ? { heldValue: item.heldValue } : {}),
        ...(item.retiredInVersion !== undefined ? { retiredInVersion: item.retiredInVersion, retiredAt: item.retiredAt ?? null } : {}),
        pinnedVersion: entry.pinnedVersion,
        currentVersion: entry.currentVersion,
      };
    });
    const hasMore = unique.length > slice.length;
    return {
      group: found.group,
      items,
      nextCursor: hasMore && slice.length > 0 ? encodeDriftCursor(slice[slice.length - 1].entry.sortKey) : null,
      hasMore,
    };
  }

  /**
   * Card e8abb985 OL-4 (design 6.1): the holders of ONE group the caller may
   * READ - one Connector, one address - as remap candidates, one per holder
   * role. The caller's change authority is decided per item by the writers
   * (an item it may read but not change is `not_yours`); an item it cannot read
   * never reaches this list (Q9). `heldValue` is the engine's own (C3).
   */
  async remapCandidates(q: Queryable, viewer: DriftQueueViewer, serviceId: string, address: string): Promise<RemapCandidate[]> {
    const { entries } = await this.collect(q, viewer, { serviceId, action: 'read' });
    const out: RemapCandidate[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const item = addressedItems(entry).find((i) => i.address === address);
      if (!item) continue;
      const itemKey = holderKey(entry.holder);
      if (seen.has(itemKey)) continue;
      seen.add(itemKey);
      out.push({
        itemKey,
        holder: entry.holder,
        classes: [item.class],
        ...(item.heldValue !== undefined ? { heldValue: item.heldValue } : {}),
        pinnedVersion: entry.pinnedVersion,
        currentVersion: entry.currentVersion,
      });
    }
    return out;
  }

  // Retain only counts and opaque membership. The caller's grants, marks,
  // Connector names and holder content stay out of the cache. The TTL bounds
  // retention, never the freshness of a decision.
  private readonly adjustCache = new WeakMap<Pool, AccessMapLruCache<Map<string, AdjustGroup>>>();

  private async adjustInputs(q: Queryable, viewer: DriftQueueViewer, candidates: Candidates) {
    const { actor } = viewer;
    const blueprints = authorizationService.authorizeRoute(actor, 'blueprints:write').allowed
      ? (await q.query(
        `SELECT blueprint_id::text AS id, version, content_sha256, xmin::text AS revision, ctid::text AS tuple
           FROM blueprint_versions
          WHERE status IN ('draft', 'review')
          ORDER BY blueprint_id, version`,
      )).rows
      : [];
    const writable = await viewer.narrow('blueprint', 'write', [...new Set(blueprints.map((v) => String(v.id)))]);
    const drafts = blueprints.filter((v) => writable.has(v.id));
    if (!candidates.tasks.size && !candidates.defaults.length && !drafts.length) return null;

    // Read lightweight MVCC tuple identities, never role options or whole
    // Blueprint documents. xmin + ctid changes even for two edits with the
    // same updated_at. Include inherited defaults and the principal kinds the
    // engine uses to distinguish a Person from a Connector.
    const revisions = await q.query(
      `SELECT 'task' AS kind, t.id::text AS id, p.role,
              ROW(t.xmin, t.ctid, p.xmin, p.ctid, sp.kind, vp.kind)::text AS revision
         FROM tasks t
         LEFT JOIN task_role_profiles p ON p.task_id = t.id
         LEFT JOIN principals sp ON sp.id = t.shepherd_principal_id
         LEFT JOIN principals vp ON vp.id = t.verifier_principal_id
        WHERE t.id = ANY($1::uuid[])
        UNION ALL
       SELECT d.scope_type, d.scope_id::text, d.role,
              ROW(d.xmin, d.ctid, ph.xmin, ph.ctid, p.xmin, p.ctid, sp.kind, vp.kind)::text
         FROM scope_default_role_profiles d
         LEFT JOIN phases ph ON d.scope_type = 'phase' AND ph.id = d.scope_id
         JOIN projects p ON p.id = COALESCE(ph.project_id, d.scope_id)
         LEFT JOIN principals sp ON sp.id = COALESCE(ph.default_shepherd_principal_id, p.default_shepherd_principal_id)
         LEFT JOIN principals vp ON vp.id = COALESCE(ph.default_verifier_principal_id, p.default_verifier_principal_id)
        WHERE (d.scope_type = 'project' AND d.scope_id = ANY($2::uuid[]))
           OR (d.scope_type = 'phase' AND d.scope_id = ANY($3::uuid[]))
        ORDER BY 1, 2, 3`,
      [[...candidates.tasks.keys()],
        candidates.defaults.filter((d) => d.scope_type === 'project').map((d) => d.scope_id),
        candidates.defaults.filter((d) => d.scope_type === 'phase').map((d) => d.scope_id)],
    );
    // Blueprint references can use a slug or id. Include the complete catalog
    // and every version's retirement in the fingerprint, even if the previous
    // poll found no drift. A new holder or a newly readable Connector must miss.
    const catalog = (await q.query(
      `SELECT s.id::text AS id, s.name, s.slug, s.kind, s.status, s.principal_id, s.current_descriptor_version,
              s.xmin::text AS service_revision, s.ctid::text AS service_tuple,
              v.version, v.created_at, v.retired_at, v.content_hash, v.xmin::text AS revision, v.ctid::text AS tuple
         FROM services s
         LEFT JOIN service_descriptor_versions v ON v.service_id = s.id
        ORDER BY s.id, v.version`,
    )).rows;
    const readable = await readableConnectorServiceIds(q, actor, [...new Set(catalog.map((r) => String(r.id)))]);
    const connectors = new Map<string, { name: string; since: string }>();
    for (const row of catalog) {
      if (!readable.has(row.id) || row.version == null || row.version !== row.current_descriptor_version) continue;
      connectors.set(row.id, { name: row.name ?? row.slug ?? row.id, since: new Date(row.created_at).toISOString() });
    }
    if (!connectors.size) return null;
    const enforced = await readExecutionChoicesEnforced(q);
    const key = createHash('sha256').update(JSON.stringify([
      actor.principalId, actor.authMethod, actor.role, actor.scopes, actor.suppressAdministratorArm, actor.delegation,
      revisions.rows, drafts, catalog, [...readable].sort(), enforced,
    ])).digest('hex');
    return { key, connectors, writable, enforced };
  }

  /**
   * The Action Center's `adjust` kind. Re-run every authorization predicate
   * before consulting the cache. A hit avoids loading profiles, parsing draft
   * documents, judging every role and reading each Connector separately.
   */
  async adjustSummaries(
    q: Queryable,
    actor: AuthorizationActor,
    // The private seen-mark input travels separately from the returned DTO.
    membership?: (serviceId: string, members: Buffer) => void,
  ): Promise<AdjustSummary[]> {
    if (!actor.principalId || !authorizationService.authorizeRoute(actor, 'services:read').allowed) return [];
    const viewer = { actor, narrow: actorDriftNarrowing(actor, q) };
    const options = { action: 'change' } as const;
    const candidates = await this.candidates(q, viewer, options);
    const inputs = await this.adjustInputs(q, viewer, candidates);
    if (!inputs) return [];
    const { key, connectors, writable } = inputs;
    // A client can be reused after ROLLBACK. Only a pool's autocommit
    // reads may populate (or consult) a shared cache.
    let cache = q instanceof Pool ? this.adjustCache.get(q) : undefined;
    if (!cache && q instanceof Pool) {
      cache = new AccessMapLruCache(ADJUST_CACHE_ENTRIES, ADJUST_CACHE_TTL_MS);
      this.adjustCache.set(q, cache);
    }
    let groups = cache?.get(key);
    if (!groups) {
      const { entries } = await this.collect(q, viewer, options, candidates, writable, inputs.enforced);
      const pending = new Map<string, { counts: DriftHolderCounts; digests: Set<string> }>();
      let total = 0;
      for (const entry of entries) {
        if (!entry.blocksAutoRun || !connectors.has(entry.serviceId)) continue;
        const group = pending.get(entry.serviceId) ?? { counts: emptyCounts(), digests: new Set<string>() };
        // Same identity as holderKey(), scoped to this principal and descriptor
        // occurrence. JSON tuples avoid relying on a delimiter in Blueprint keys.
        const h = entry.holder;
        const digest = createHash('sha256').update(JSON.stringify([
          'relayhall:adjust-holder:v1', actor.principalId, entry.serviceId, entry.currentVersion,
          h.kind, h.id, h.role, h.taskKey ?? null, h.version ?? null,
        ])).digest('hex');
        if (group.digests.has(digest)) continue;
        group.digests.add(digest);
        group.counts[h.kind] += 1;
        group.counts.total += 1;
        total += 1;
        pending.set(entry.serviceId, group);
      }
      groups = new Map();
      for (const [serviceId, { counts, digests }] of pending) {
        groups.set(serviceId, { counts, members: Buffer.from([...digests].sort().join(''), 'hex') });
      }
      if (total <= ADJUST_CACHE_MAX_MEMBERS && groups.size <= 200) cache?.set(key, groups);
    }
    return [...groups.entries()]
      .filter(([serviceId]) => connectors.has(serviceId))
      .map(([serviceId, group]) => {
        const connector = connectors.get(serviceId)!;
        membership?.(serviceId, Buffer.from(group.members));
        return { serviceId, connectorName: connector.name, since: connector.since, counts: { ...group.counts } };
      })
      .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.serviceId < b.serviceId ? -1 : 1));
  }
}

export const connectorDriftQueueService = new ConnectorDriftQueueService();
