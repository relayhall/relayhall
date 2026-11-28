/**
 * THE FULL-UUID SHAPE an object id must have before the dashboard reads it.
 *
 * Board ids are server-generated UUIDs, so no real object fails this pattern.
 * A page checks its address against it BEFORE any request: a value that fails
 * (a dot segment, a decoded slash, a short id) is shown as not found and never
 * reaches an API path (the Task page; the Skill page, design SK-S2 section 3.1
 * rule 3).
 */
export const FULL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True only for a string of the full-UUID shape. */
export function isFullUuid(value: unknown): value is string {
  return typeof value === 'string' && FULL_UUID_PATTERN.test(value);
}
