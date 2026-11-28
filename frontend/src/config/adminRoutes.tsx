import React from 'react';
import { useOutletContext } from 'react-router-dom';
import { ADMIN_SHELL_PATH, AdminNavAudience, AdminNavEntry, AdminPageId, adminEntryVisible, adminShellEntries } from './adminNavigation';
import { guardedChildRoutes } from './guardedChildRoutes';
import { AdminFrame, AdminUnavailable } from '../components/admin/AdminFrame';

export { AdminUnavailable };

/**
 * THE ADMINISTRATION CHILD ROUTES, AND THE GUARD THAT IS PART OF EACH ONE
 * (card 5f1e5cdb, slice ADM-S1; design sections 3.1 and 5.3).
 *
 * Built like the Settings children (`config/settingsRoutes`): generated from
 * the navigation data by the shared factory, so a child cannot be mounted
 * unguarded or mounted without an entry. The guard runs because the ROUTER
 * matched that child, so every spelling the router accepts reaches it.
 *
 * The guard's refusal is the unknown-path page (`AdminUnavailable`), not a
 * sentence that says the page exists. No outlet context at all is a refusal:
 * a guard that does not know who is asking must not admit.
 */
export const AdminEntryGuard: React.FC<{ entry: AdminNavEntry; children?: React.ReactNode }> = ({ entry, children }) => {
  const audience = useOutletContext<AdminNavAudience | null>();
  if (!audience || !adminEntryVisible(entry, audience)) return <AdminUnavailable />;
  return <AdminFrame audience={audience}>{children}</AdminFrame>;
};

/**
 * Every Administration child route, generated from the entries mounted under
 * `/admin` (`adminShellEntries`: Groups and Directory since slice ADM-S1;
 * Identities, Access grants, Services and Appearance since slice ADM-S2). A
 * slice that moves another page adds data — its entry path, its id in
 * `ADMIN_PAGE_IDS`, its element in `ADMIN_PAGES` — not routing.
 */
export function adminChildRoutes<E extends AdminNavEntry = AdminNavEntry & { id: AdminPageId }>(
  page: (entry: E) => React.ReactNode,
  // Only the census passes this, to drive the wrapper over a synthetic entry;
  // App.tsx calls the one-argument form, which the census pins.
  entries: readonly E[] = adminShellEntries() as unknown as readonly E[],
): React.ReactElement[] {
  return guardedChildRoutes(
    ADMIN_SHELL_PATH,
    entries,
    (entry, element) => <AdminEntryGuard entry={entry}>{element}</AdminEntryGuard>,
    page,
  );
}
