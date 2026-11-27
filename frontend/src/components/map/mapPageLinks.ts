import { phasePath, projectPath } from '../../utils/projectRoutes';
import { UNASSIGNED_LANE, UNPHASED_BAND, laneKeyOf, type MapPhase, type MapTaskNode } from './mapGraphModel';

/**
 * WHICH PAGE A MAP PROJECT OR PHASE TILE OPENS (E796/E797).
 *
 * A Project tile opens the Project's page and a Phase tile opens the Phase's
 * page, as a Task tile opens Task detail. The Map's tiles are keyed by the
 * aggregate identity the layout uses (`project:<lane>` and
 * `phase:<lane>\u0000<band>`), where a lane is the Project's NAME as the graph
 * read emits it and a band is a Phase id. This module turns those keys into
 * the page addresses, from what the Map has already read:
 *
 * - a Phase's Project comes from the graph read's own Phase rows;
 * - a Project's id comes from those Phase rows when the lane holds a phased
 *   Task, and otherwise from the Project directory the board page already
 *   reads, by an exact name that names exactly one Project.
 *
 * Nothing is guessed: the lane of Tasks with no Project, the band of Tasks
 * with no Phase, a name two Projects share and anything unknown open nothing,
 * and their tile keeps its plain selection control.
 */

export interface MapProjectDirectoryEntry { id: string; name: string }

export interface MapPageIndex {
  phaseById: ReadonlyMap<string, MapPhase>;
  projectIdByLane: ReadonlyMap<string, string>;
}

export function mapPageIndex(
  graph: { nodes: readonly MapTaskNode[]; phases: readonly MapPhase[] },
  directory: readonly MapProjectDirectoryEntry[] | null | undefined,
): MapPageIndex {
  const phaseById = new Map(graph.phases.map(phase => [phase.id, phase]));
  const fromPhases = new Map<string, Set<string>>();
  const lanes = new Set<string>();
  for (const node of graph.nodes) {
    const lane = laneKeyOf(node);
    lanes.add(lane);
    const phase = node.phaseId ? phaseById.get(node.phaseId) : undefined;
    if (!phase?.projectId) continue;
    if (!fromPhases.has(lane)) fromPhases.set(lane, new Set());
    fromPhases.get(lane)!.add(phase.projectId);
  }
  const projectIdByLane = new Map<string, string>();
  for (const lane of lanes) {
    if (lane === UNASSIGNED_LANE) continue;
    const known = fromPhases.get(lane);
    if (known) {
      if (known.size === 1) projectIdByLane.set(lane, [...known][0]);
      continue;
    }
    const named = (directory ?? []).filter(project => project.name === lane);
    if (named.length === 1) projectIdByLane.set(lane, named[0].id);
  }
  return { phaseById, projectIdByLane };
}

/** The router path a Map aggregate tile opens, or null when it opens nothing. */
export function aggregatePagePath(aggregateId: string, index: MapPageIndex): string | null {
  if (aggregateId.startsWith('project:')) {
    const projectId = index.projectIdByLane.get(aggregateId.slice('project:'.length));
    return projectId ? projectPath(projectId) : null;
  }
  if (aggregateId.startsWith('phase:')) {
    const rest = aggregateId.slice('phase:'.length);
    const split = rest.lastIndexOf('\u0000');
    if (split < 0) return null;
    const band = rest.slice(split + 1);
    if (band === UNPHASED_BAND) return null;
    const phase = index.phaseById.get(band);
    return phase?.projectId ? phasePath(phase.projectId, phase.id) : null;
  }
  return null;
}
