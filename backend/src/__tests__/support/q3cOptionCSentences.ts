/**
 * Q3c option C (owner ruling E1417, card 01703f1f): the three MCP tool description sentences that changed, as
 * [tool, current sentence, beta.226 sentence]. Every digest pinned before that change is computed from the
 * current registry with these sentences restored (c4McpPostureGate, lifecyclePinGuardAndStatusS2,
 * telemetryReadsMcp). The current sentence must be present, so a later rewording turns those suites red.
 */
export const Q3C_OPTION_C_SENTENCES: ReadonlyArray<readonly [string, string, string]> = [
  ['relayhall_task_move',
    'REST enforces completion authority (the human Account Owner directly; a Connector or Agent only as the assigned Verifier that neither claimed nor moved the Task to review) and completed/skipped children.',
    'REST enforces actual owner/Main or Verifier completion authority and completed/skipped children.'],
  ['relayhall_subtask_set',
    'For completed, completionMode=owner is direct completion by the human Account Owner on a login session; a Connector or Agent, an appointed Main included, is refused 403 TASK_COMPLETION_FORBIDDEN with it. Omit it (or use verifier) for an independent assigned Verifier verdict: a Connector or Agent completes only as the assigned Verifier of the Task that neither claimed nor moved it to review.',
    'For completed, owner/Main administrative completion uses completionMode=owner; omit it (or use verifier) for an independent assigned Verifier verdict.'],
  ['relayhall_subtask_create',
    'completed is a direct act of the human Account Owner (a Connector or Agent, an appointed Main included, is refused),',
    'completed needs owner/Main authority,'],
];

/** The beta.226 description of one tool: the Q3c option C sentence restored, or the description unchanged. */
export function preQ3cOptionCDescription(name: string, description: string): string {
  const sentence = Q3C_OPTION_C_SENTENCES.find(([tool]) => tool === name);
  if (!sentence) return description;
  if (!description.includes(sentence[1])) throw new Error(`Q3c option C sentence missing from ${name}`);
  return description.replace(sentence[1], sentence[2]);
}

export function undoQ3cOptionC<T extends { name: string; description: string }>(tools: readonly T[]): T[] {
  return tools.map((tool) => ({ ...tool, description: preQ3cOptionCDescription(tool.name, tool.description) }));
}
