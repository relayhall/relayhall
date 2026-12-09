/**
 * Leaf in-memory registry of live lifecycle export selections per source.
 *
 * Kept separate from KnowledgeLifecycleExporter.ts so authorization and
 * project-coverage helpers (e.g. KnowledgeProjectAccess.ts) can inspect the
 * export selection without creating a static circular import through
 * KnowledgeAssertionSigner -> KnowledgeArmEvaluator -> sharedAuthorization.
 */
export type LifecycleGrant = {
  subject_type: 'user' | 'group';
  subject_id: string;
  operation: 'read' | 'write';
  consent_ref: string;
};

export type LifecycleConsent = {
  owner_id: string;
  reader_id: string;
  consent_ref: string;
};

export interface LifecycleExportConfig {
  accountSelection?: 'explicit' | 'all-human';
  projectSelection?: 'explicit' | 'all-projects';
  enabled: boolean;
  sourceId: string;
  sourceConfigVersion: string;
  expectedServiceRevision?: string;
  acceptedServiceStates?: string[];
  issuer: string;
  actorRef: string;
  accountIds: string[];
  projectIds: string[];
  projectGrants: { projectId: string; grants: LifecycleGrant[] }[];
  personalConsents: LifecycleConsent[];
  keyRef: string;
  kid: string;
  outputPath: string;
  generationPath: string;
}

export interface LifecycleSelection {
  sourceId: string;
  accountSelection: 'explicit' | 'all-human';
  projectSelection: 'explicit' | 'all-projects';
  accountIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
  recordedAt: string;
}

const selections = new Map<string, LifecycleSelection>();

/**
 * Record the validated export selection for `c.sourceId` in process memory.
 */
export function recordLifecycleSelection(
  c: LifecycleExportConfig,
  at: Date = new Date(),
): LifecycleSelection {
  const selection: LifecycleSelection = {
    sourceId: c.sourceId,
    accountSelection: c.accountSelection ?? 'explicit',
    projectSelection: c.projectSelection ?? 'explicit',
    accountIds: new Set(c.accountIds.map((id) => id.toLowerCase())),
    projectIds: new Set(c.projectIds.map((id) => id.toLowerCase())),
    recordedAt: at.toISOString(),
  };
  selections.set(c.sourceId.toLowerCase(), selection);
  return selection;
}

/**
 * Return the recorded live export selection for `sourceId`, or null when unrecorded.
 */
export function lifecycleSelectionFor(sourceId: string): LifecycleSelection | null {
  return selections.get(String(sourceId).toLowerCase()) ?? null;
}

/** Return every source ID currently registered in process memory. */
export function listLifecycleSelectionSourceIds(): string[] {
  return Array.from(selections.values(), (entry) => entry.sourceId);
}
