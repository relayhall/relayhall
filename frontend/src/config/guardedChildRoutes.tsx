import React from 'react';
import { Route } from 'react-router-dom';

/**
 * GUARDED CHILD ROUTES, FOR ANY SHELL (card 5f1e5cdb, slice ADM-S1; design
 * section 3.1).
 *
 * The Settings shell's generator (`config/settingsRoutes`, card d0f030a9,
 * round-2 review P1) made two things facts about the code rather than things a
 * census keeps checking: every mounted child is a navigation entry, and every
 * child is wrapped in its shell's guard. The Administration shell needs exactly
 * the same two facts over a different prefix, so the generator is generic over
 * the prefix and the guard. Settings keeps calling it through
 * `settingsChildRoutes`, which produces the routes it produced before
 * (pinned by a snapshot in `guardedChildRoutes.test.tsx`).
 *
 * The mount path and the guard are not the caller's to choose per child; the
 * caller supplies only the page element behind each entry.
 */

/** Anything a shell can mount: an id for the route key and an absolute path. */
export interface GuardedChildEntry {
  id: string;
  path: string;
}

/**
 * The path an entry is mounted at, relative to its shell. An entry outside the
 * shell's own space is refused when the table is built — a shell cannot mount
 * a page somewhere else, and `/shellfish` is not under `/shell`.
 */
export function childRoutePath(prefix: string, path: string): string {
  if (!path.startsWith(`${prefix}/`) || path.length === prefix.length + 1) {
    throw new Error(`Route '${path}' is not under ${prefix}`);
  }
  return path.slice(prefix.length + 1);
}

/** One guarded `<Route>` per entry, in entry order, keyed by the entry id. */
export function guardedChildRoutes<E extends GuardedChildEntry>(
  prefix: string,
  entries: readonly E[],
  guard: (entry: E, page: React.ReactNode) => React.ReactElement,
  page: (entry: E) => React.ReactNode,
): React.ReactElement[] {
  return entries.map((entry) => (
    <Route key={entry.id} path={childRoutePath(prefix, entry.path)} element={guard(entry, page(entry))} />
  ));
}
