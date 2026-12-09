import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';

/**
 * The Action Center's path and its aliases, apart from the page (E1191,
 * S-PERF-EDGE): App.tsx mounts the aliases eagerly while the Action Center page
 * loads on first visit. `pages/NotificationsPage` re-exports all three.
 */

/** The Action Center's own path (owner ruling E453). `/notifications` and `/sessions` are aliases of it. */
export const ACTION_CENTER_PATH = '/action-center';

/**
 * The paths that moved INTO the Action Center (owner ruling E453), and where
 * each lands: `/notifications` is the page under its old name, `/sessions` is
 * its Agent sessions tab. The query and the fragment are carried across, so a
 * bookmarked `?tab=approvals&approval=<id>` or a native-review session link
 * (`/sessions?sessionRef=…`) still opens what it named.
 */
export function actionCenterAliasTarget(from: 'notifications' | 'sessions', location: { search?: string; hash?: string }): string {
  const search = location.search ?? '';
  const hash = location.hash ?? '';
  if (from === 'notifications') return `${ACTION_CENTER_PATH}${search}${hash}`;
  const carried = new URLSearchParams(search);
  const params = new URLSearchParams({ tab: 'sessions' });
  for (const [name, value] of carried) if (name !== 'tab') params.append(name, value);
  return `${ACTION_CENTER_PATH}?${params.toString()}${hash}`;
}

/** An alias replaces itself in history with its Action Center target. It carries no authority. */
export const ActionCenterAlias: React.FC<{ from: 'notifications' | 'sessions' }> = ({ from }) => {
  const location = useLocation();
  return <Navigate replace to={actionCenterAliasTarget(from, location)} />;
};
