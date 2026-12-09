/**
 * The Project-coverage ALLOW-LIST for relayed knowledge (card 029705b4, design
 * v0.2 slice S0a, Verifier condition C1).
 *
 * A caller admitted to a relayed knowledge source ONLY through Project-derived
 * coverage (K2, `coverageBasis === 'project'`) receives an item only when the
 * source placed it in the compartment of a Project that caller's coverage
 * matched: `compartment.kind === 'project'` and `compartment.project` is one of
 * the Project ids `projectCoveredSourcesWithProjects` returns for that source.
 * Everything else is refused: personal and group compartments, the shared and
 * public base areas, `kf:source` and `kf:public` items, attachments and
 * documents outside a matched Project's compartment, and every item whose
 * compartment carries no placement at all (fail closed).
 *
 * The decision never reads a category. It replaced a deny-list of two category
 * names (`kf:private`, `kf:shared`) that let every other category through,
 * `kf:attachment` from the shared area included. A census test
 * (`knowledgeProjectNarrowingCensus.test.ts`) fails when a call site that
 * evaluates read arms does not come through this module.
 *
 * Scope: RELAYED sources only. The board's own source is core-owned, every
 * board object is authorised per object by the shared predicate before it is
 * emitted, and its compartments are the board's own families; it is never
 * narrowed here.
 *
 * The placement fields are read from the source's answer and used for this
 * decision only; they are never forwarded to the caller.
 */
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { projectCoveredSourcesWithProjects, type KnowledgeProjectQueryable } from './KnowledgeProjectAccess';
import { OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';

export const KNOWLEDGE_COMPARTMENT_KINDS = ['personal', 'project', 'group', 'base'] as const;
export type KnowledgeCompartmentKind = typeof KNOWLEDGE_COMPARTMENT_KINDS[number];

/** The two optional keys a source may add to a released item's `compartment` object. */
export const KNOWLEDGE_COMPARTMENT_PLACEMENT_KEYS: readonly string[] = ['kind', 'project'];

export interface KnowledgeCompartmentPlacement {
  readonly kind: KnowledgeCompartmentKind;
  /** The Project's id, lower-cased; present exactly when `kind` is `project`. */
  readonly project?: string;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the placement of one released item's `compartment` object.
 * `undefined`: neither key is present (today's wire). `null`: a key is present
 * but malformed (a validator treats that as a protocol error; the allow-list
 * treats it as no placement). Otherwise the placement.
 */
export function readCompartmentPlacement(compartment: unknown): KnowledgeCompartmentPlacement | undefined | null {
  if (!plainObject(compartment)) return undefined;
  const { kind, project } = compartment;
  if (kind === undefined && project === undefined) return undefined;
  if (typeof kind !== 'string' || !(KNOWLEDGE_COMPARTMENT_KINDS as readonly string[]).includes(kind)) return null;
  if (kind === 'project') {
    if (typeof project !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(project.toLowerCase())) return null;
    return { kind: 'project', project: project.toLowerCase() };
  }
  if (project !== undefined) return null;
  return { kind: kind as KnowledgeCompartmentKind };
}

/**
 * THE RULE, pure: admitted only for a Project compartment of a matched Project.
 * No category, no compartment id and no label takes part.
 */
export function projectCompartmentAdmits(
  placement: KnowledgeCompartmentPlacement | undefined | null,
  matchedProjectIds: ReadonlySet<string>,
): boolean {
  if (!placement || placement.kind !== 'project' || typeof placement.project !== 'string') return false;
  return matchedProjectIds.has(placement.project.toLowerCase());
}

/** One relayed source's narrowing for one request. */
export interface KnowledgeProjectNarrowing {
  readonly basis: 'service' | 'project';
  /** The Project ids the caller's coverage matched for this source (read once, lazily). */
  matchedProjectIds(): Promise<ReadonlySet<string>>;
}

const NO_PROJECTS: ReadonlySet<string> = new Set<string>();

/** Service-level (or root) coverage: the allow-list does not apply. */
export const SERVICE_COVERAGE_NARROWING: KnowledgeProjectNarrowing = Object.freeze({
  basis: 'service' as const,
  matchedProjectIds: async (): Promise<ReadonlySet<string>> => NO_PROJECTS,
});

/**
 * The narrowing for `sourceId` under the arm set's coverage basis. Only
 * `coverageBasis === 'project'` narrows; the matched Projects come from the
 * same predicate that decided the coverage, read at most once per call site.
 */
export function knowledgeProjectNarrowing(
  req: AuthRequest,
  sourceId: string,
  coverage: { readonly coverageBasis?: 'service' | 'project' } | 'service' | 'project' | null | undefined,
  queryable: KnowledgeProjectQueryable = pool,
): KnowledgeProjectNarrowing {
  const basis = typeof coverage === 'string' ? coverage : coverage?.coverageBasis;
  if (basis !== 'project') return SERVICE_COVERAGE_NARROWING;
  let matched: Promise<ReadonlySet<string>> | null = null;
  return Object.freeze({
    basis: 'project' as const,
    matchedProjectIds: (): Promise<ReadonlySet<string>> => {
      if (!matched) {
        const actor = req.authorizationActor ?? actorFromRequest(req);
        matched = projectCoveredSourcesWithProjects(actor, [sourceId], queryable).then((answer) => {
          const projects = answer.get(sourceId) ?? answer.get(sourceId.toLowerCase()) ?? [];
          return new Set(projects.map((project) => project.id.toLowerCase())) as ReadonlySet<string>;
        });
      }
      return matched;
    },
  });
}

/** Whether one item, by its placement, may be released under `narrowing`. */
export async function admitKnowledgeItem(
  narrowing: KnowledgeProjectNarrowing,
  placement: KnowledgeCompartmentPlacement | undefined | null,
): Promise<boolean> {
  if (narrowing.basis !== 'project') return true;
  // Fail closed without a database read when the item cannot be a Project item.
  if (!placement || placement.kind !== 'project') return false;
  return projectCompartmentAdmits(placement, await narrowing.matchedProjectIds());
}

/** The items `narrowing` admits, in their order. */
export async function admitKnowledgeItems<T>(
  narrowing: KnowledgeProjectNarrowing,
  items: readonly T[],
  placementOf: (item: T) => KnowledgeCompartmentPlacement | undefined | null,
): Promise<T[]> {
  if (narrowing.basis !== 'project') return [...items];
  if (!items.some((item) => placementOf(item)?.kind === 'project')) return [];
  const matched = await narrowing.matchedProjectIds();
  return items.filter((item) => projectCompartmentAdmits(placementOf(item), matched));
}

/**
 * A call site with no placement to read (the item cannot carry one on this
 * read): admitted under service coverage only. Used where a read addresses a
 * sealed handle or an aggregate and the answer has no per-item compartment.
 */
export function narrowingAdmitsUnplacedRead(narrowing: KnowledgeProjectNarrowing): boolean {
  return narrowing.basis !== 'project';
}
