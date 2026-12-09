import React, { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Loader2, UsersRound } from 'lucide-react';
import { authenticatedFetch } from '../utils/auth';
import { readJson } from '../components/access/accessShared';
import { useMyLenses } from '../hooks/useMyLenses';
import { useMyPrincipal, usePrincipals } from '../hooks/usePrincipals';
import { adminAudienceFrom } from '../config/adminNavigation';
import { GroupStewardsPanel } from '../components/access/GroupStewardsPanel';
import { OpenInAccessMapLink, hasAccessMapReadScope, principalMapNodeKind } from '../components/accessMap/OpenInAccessMapLink';
import './AdministrationPages.css';
import { ScrollTable } from '../components/ui/ScrollTable';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * GROUPS - the admin lens's group section (RH-LENSES-d, card 4e159741;
 * design 96f0bd3d s8.4: "Groups (bindings, featured)").
 *
 * Every board Group with its member count, whether it follows a directory
 * group, and its FEATURED flag - which decides what pickers offer first and
 * which groups a person may choose as a home group. Featuring a group grants
 * nothing (design s7.1).
 *
 * The list is `GET /groups` under its own `principals:read` ceiling, exactly
 * as every other Groups reader sees it. The featured switch is OFFERED to the
 * admin lens and DECIDED by `PATCH /groups/{id}`'s root ceiling: a session the
 * route refuses sees the refusal in words, and nothing changes.
 */

interface GroupRow {
  id: string;
  name: string;
  description: string;
  memberCount: number;
  identityProviderId: string | null;
  externalGroupRef: string | null;
  featured: boolean;
}

interface GroupMemberRow {
  groupId: string;
  accountPrincipalId: string;
  handle: string;
  kind: 'human' | 'service';
  status: string;
  source: string;
  addedAt: string;
}

type MembersLoad =
  | { state: 'loading' }
  | { state: 'ready'; members: GroupMemberRow[] }
  | { state: 'failed'; message: string };

type Load = { state: 'loading' } | { state: 'ready'; groups: GroupRow[] } | { state: 'failed'; message: string };

/**
 * THE GROUP ROLES PANEL'S OWN GATE (card 94e78d19, slice ADM-S3; design 3.2
 * and 5.1 rule 7), moved with the panel from the Access manager unchanged: the
 * read rides `principals:read`, as `GET /groups` does, and root reaches
 * everything; appoint and remove are offered to root only, as the server
 * allows (`GroupStewardsPanel` takes `isRoot`).
 */
export function groupRolesVisible(rootSession: boolean, scopes: string[] | null | undefined): boolean {
  return rootSession
    || (Array.isArray(scopes) && (scopes.includes('principals:read') || scopes.includes('principals:admin')));
}

export const GroupsPage: React.FC = () => {
  const { lenses } = useMyLenses();
  const { me, scopes, settingsSurfaces, loading: identityLoading } = useMyPrincipal();
  const { principals } = usePrincipals();
  const rootSession = adminAudienceFrom({ me, scopes, settingsSurfaces }, false).canManage;
  const canOpenAccessMap = !identityLoading && hasAccessMapReadScope(scopes);
  const [searchParams] = useSearchParams();
  const initialGroupParam = searchParams.get('group')?.trim() || null;
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(initialGroupParam);
  const [membersByGroup, setMembersByGroup] = useState<Record<string, MembersLoad>>({});
  const showGroupRoles = !identityLoading && groupRolesVisible(rootSession, scopes);
  const surface = useCallback((kind: 'notice' | 'error', message: string) => {
    if (kind === 'notice') { setNotice(message); setError(null); }
    else { setError(message); setNotice(null); }
  }, []);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const data = await readJson(await authenticatedFetch(`${API_BASE}/groups`));
      setLoad({ state: 'ready', groups: Array.isArray(data.groups) ? data.groups : [] });
    } catch (caught) {
      setLoad({ state: 'failed', message: caught instanceof Error ? caught.message : 'The board did not answer' });
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

  const loadGroupMembers = useCallback(async (groupId: string) => {
    setMembersByGroup((prev) => ({ ...prev, [groupId]: { state: 'loading' } }));
    try {
      const response = await authenticatedFetch(`${API_BASE}/groups/${encodeURIComponent(groupId)}/members`);
      const data = (await readJson(response)) as { members?: GroupMemberRow[]; message?: string };
      if (!response.ok) {
        setMembersByGroup((prev) => ({
          ...prev,
          [groupId]: { state: 'failed', message: data?.message ?? `Could not load members (${response.status}).` },
        }));
        return;
      }
      setMembersByGroup((prev) => ({
        ...prev,
        [groupId]: { state: 'ready', members: Array.isArray(data?.members) ? data.members : [] },
      }));
    } catch {
      setMembersByGroup((prev) => ({
        ...prev,
        [groupId]: { state: 'failed', message: 'The board could not be reached for group members.' },
      }));
    }
  }, []);

  useEffect(() => {
    if (expandedGroupId && !membersByGroup[expandedGroupId]) {
      void loadGroupMembers(expandedGroupId);
    }
  }, [expandedGroupId, loadGroupMembers, membersByGroup]);

  useEffect(() => {
    if (initialGroupParam) {
      setExpandedGroupId(initialGroupParam);
    }
  }, [initialGroupParam]);

  const setFeatured = async (group: GroupRow, featured: boolean) => {
    setBusyId(group.id);
    setNotice(null);
    setError(null);
    try {
      await readJson(await authenticatedFetch(`${API_BASE}/groups/${group.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featured }),
      }));
      setNotice(featured ? `"${group.name}" is now featured.` : `"${group.name}" is no longer featured.`);
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The group could not be changed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="admin-page">
      <header className="admin-page-header">
        <UsersRound aria-hidden="true" />
        <h1>Groups</h1>
      </header>
      <p className="admin-page-intro">
        Board groups, how many people are in each, and whether a group follows a directory group. A featured group is
        offered first in pickers and can be chosen as a home group; featuring grants nothing by itself.
      </p>
      {notice && <div className="admin-page-notice" role="status">{notice}</div>}
      {error && <div className="admin-page-error" role="alert">{error}</div>}

      <section className="admin-page-panel" aria-labelledby="groups-list-heading">
        <h2 id="groups-list-heading">All groups</h2>
        {load.state === 'loading' && <p className="admin-page-muted"><Loader2 className="admin-page-spin" aria-hidden="true" /> Loading…</p>}
        {load.state === 'failed' && <p className="admin-page-error" role="alert">{load.message}</p>}
        {load.state === 'ready' && load.groups.length === 0 && (
          <div className="admin-page-empty">
            <p><strong>No groups yet.</strong></p>
            <p>
              Start from the <Link to="/admin/directory">Directory</Link>: using a directory group creates a board group that
              follows the directory&apos;s membership.
            </p>
          </div>
        )}
        {load.state === 'ready' && load.groups.length > 0 && (
          <ScrollTable caption="Every board group">
          <table className="admin-page-table">
            <caption className="admin-page-caption">Every board group</caption>
            <thead>
              <tr>
                <th scope="col">Group</th>
                <th scope="col">Members</th>
                <th scope="col">Follows</th>
                <th scope="col">Featured</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {load.groups.map((group) => {
                const isExpanded = expandedGroupId === group.id;
                const memberLoad = membersByGroup[group.id];
                return (
                  <React.Fragment key={group.id}>
                    <tr>
                      <td>
                        <span className="admin-page-name">{group.name}</span>
                        {group.description && <span className="admin-page-muted">{group.description}</span>}
                      </td>
                      <td>{group.memberCount}</td>
                      <td>
                        {group.externalGroupRef
                          ? <code className="admin-page-ref">{group.externalGroupRef}</code>
                          : <span className="admin-page-muted">Local group</span>}
                      </td>
                      <td>
                        {lenses.admin
                          ? (
                            <label className="admin-page-switch">
                              <input
                                type="checkbox"
                                checked={group.featured}
                                disabled={busyId === group.id}
                                onChange={(event) => setFeatured(group, event.target.checked)}
                              />
                              <span>{group.featured ? 'Featured' : 'Not featured'}</span>
                              <span className="admin-page-visually-hidden"> ({group.name})</span>
                            </label>
                          )
                          : <span>{group.featured ? 'Featured' : 'Not featured'}</span>}
                      </td>
                      <td>
                        <div className="admin-page-group-actions">
                          <button
                            type="button"
                            className="admin-page-link-btn"
                            aria-expanded={isExpanded}
                            onClick={() => {
                              if (isExpanded) {
                                setExpandedGroupId(null);
                              } else {
                                setExpandedGroupId(group.id);
                                if (!membersByGroup[group.id]) void loadGroupMembers(group.id);
                              }
                            }}
                          >
                            {isExpanded ? 'Hide members' : 'Members'}
                          </button>
                          <OpenInAccessMapLink nodeId={`group:${group.id}`} allowed={canOpenAccessMap} ariaLabel={`Open in Access map: ${group.name}`} />
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={5}>
                          <div className="admin-page-group-detail" aria-label={`Members of ${group.name}`}>
                            {(!memberLoad || memberLoad.state === 'loading') && (
                              <p className="admin-page-muted">Loading members…</p>
                            )}
                            {memberLoad?.state === 'failed' && (
                              <p role="alert">{memberLoad.message}</p>
                            )}
                            {memberLoad?.state === 'ready' && memberLoad.members.length === 0 && (
                              <p className="admin-page-muted">No members in this group.</p>
                            )}
                            {memberLoad?.state === 'ready' && memberLoad.members.length > 0 && (
                              <ul className="admin-page-group-members">
                                {memberLoad.members.map((member) => {
                                  const nodeKind = principalMapNodeKind(member.kind);
                                  return (
                                    <li key={member.accountPrincipalId} className="admin-page-group-member-row">
                                      <Link to={`/admin/identities?identity=${encodeURIComponent(member.accountPrincipalId)}`}>
                                        {member.handle}
                                      </Link>
                                      <span className="admin-page-muted">
                                        {member.kind} · {member.status} · {member.source}
                                      </span>
                                      <OpenInAccessMapLink
                                        nodeId={`${nodeKind}:${member.accountPrincipalId}`}
                                        allowed={canOpenAccessMap}
                                        ariaLabel={`Open in Access map: ${member.handle}`}
                                      />
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
          </ScrollTable>
        )}
      </section>

      {showGroupRoles && <GroupStewardsPanel isRoot={rootSession} principals={principals} surface={surface} />}
    </div>
  );
};

export default GroupsPage;
