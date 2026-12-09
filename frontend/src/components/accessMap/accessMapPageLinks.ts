import { adminNavEntries, type AdminNavAudience, type AdminNavEntryId } from '../../config/adminNavigation';
import type { SettingsSurfaceVisibility } from '../../config/settingsNavigation';
import { phasePath, projectPath } from '../../utils/projectRoutes';
import { skillPath } from '../../utils/skillRoutes';
import type { MapNodeDTO } from './accessMapModel';

export interface AccessMapViewerCapability {
  role: string | null | undefined;
  scopes: string[] | null | undefined;
  surfaces?: SettingsSurfaceVisibility[] | null | undefined;
}

export interface AccessMapNodeLink {
  path: string;
  accessibleName: string;
}

function buildAudience(viewer: AccessMapViewerCapability): AdminNavAudience {
  const scopes = Array.isArray(viewer.scopes) ? viewer.scopes : null;
  const canManage = Boolean(scopes?.includes('root'));
  return {
    role: viewer.role ?? null,
    scopes,
    surfaces: Array.isArray(viewer.surfaces) ? viewer.surfaces : null,
    canManage,
    pluginAdmin: false,
    deploymentSettings: false,
  };
}

export function canOpenIdentitiesSurface(viewer: AccessMapViewerCapability): boolean {
  return canOpenAdminEntry(viewer, 'identities');
}

function canOpenAdminEntry(viewer: AccessMapViewerCapability, entryId: AdminNavEntryId): boolean {
  const entry = adminNavEntries.find((item) => item.id === entryId);
  if (!entry) return false;
  return entry.visible(buildAudience(viewer));
}

function rawIdOf(node: MapNodeDTO): string {
  const colon = node.id.indexOf(':');
  return colon >= 0 ? node.id.slice(colon + 1) : node.id;
}

/**
 * Resolves the canonical in-app router path a tile opens, respecting the caller's
 * visible navigation surfaces so non-administrators never receive dead links.
 * Returns null for non-navigable sentinels (`class`) or unpermitted admin surfaces.
 */
export function accessMapNodePageLink(
  node: MapNodeDTO,
  viewer: AccessMapViewerCapability,
): AccessMapNodeLink | null {
  const rawId = rawIdOf(node);
  if (!rawId) return null;

  switch (node.kind) {
    case 'account':
    case 'connector': {
      if (!canOpenAdminEntry(viewer, 'identities')) return null;
      return {
        path: `/admin/identities?identity=${encodeURIComponent(rawId)}`,
        accessibleName: `Open ${node.kind} ${node.label}`,
      };
    }
    case 'agent': {
      if (canOpenAdminEntry(viewer, 'identities')) {
        return {
          path: `/admin/identities?identity=${encodeURIComponent(rawId)}`,
          accessibleName: `Open agent ${node.label}`,
        };
      }
      return {
        path: '/settings/agents',
        accessibleName: `Open agents and warrants for ${node.label}`,
      };
    }
    case 'warrant':
      return {
        path: '/settings/agents',
        accessibleName: `Open warrants for ${node.label}`,
      };
    case 'group': {
      if (!canOpenAdminEntry(viewer, 'groups')) return null;
      return { path: `/admin/groups?group=${encodeURIComponent(rawId)}`, accessibleName: `Open groups for ${node.label}` };
    }
    case 'directory-group-ref':
    case 'identity-provider': {
      if (!canOpenAdminEntry(viewer, 'directory')) return null;
      return { path: '/admin/directory', accessibleName: `Open directory for ${node.label}` };
    }
    case 'grant':
    case 'access-profile': {
      if (!canOpenAdminEntry(viewer, 'access-grants')) return null;
      return { path: '/admin/access', accessibleName: `Open access grants for ${node.label}` };
    }
    case 'service': {
      if (!canOpenAdminEntry(viewer, 'services')) return null;
      return { path: '/admin/services', accessibleName: `Open services for ${node.label}` };
    }
    case 'project':
      return { path: projectPath(rawId), accessibleName: `Open project ${node.label}` };
    case 'phase': {
      const projectId = typeof node.attrs.projectId === 'string' ? node.attrs.projectId : '';
      if (!projectId) return null;
      return { path: phasePath(projectId, rawId), accessibleName: `Open phase ${node.label}` };
    }
    case 'task':
      return { path: `/tasks/${encodeURIComponent(rawId)}`, accessibleName: `Open task ${node.label}` };
    case 'report':
      return { path: `/reports/${encodeURIComponent(rawId)}`, accessibleName: `Open report ${node.label}` };
    case 'skill':
      return { path: skillPath(rawId), accessibleName: `Open skill ${node.label}` };
    case 'blueprint':
      return { path: '/blueprints', accessibleName: `Open blueprints for ${node.label}` };
    case 'personality':
      return { path: `/personalities/${encodeURIComponent(rawId)}`, accessibleName: `Open personality ${node.label}` };
    case 'tool': {
      const idOrSlug = typeof node.attrs.slug === 'string' && node.attrs.slug ? node.attrs.slug : rawId;
      return { path: `/tools/${encodeURIComponent(idOrSlug)}`, accessibleName: `Open tool ${node.label}` };
    }
    case 'tool-area':
      return { path: '/tools', accessibleName: `Open tools for ${node.label}` };
    case 'knowledge-source':
      return { path: '/knowledge', accessibleName: `Open knowledge for ${node.label}` };
    case 'knowledge-compartment': {
      const projectId = typeof node.attrs.projectId === 'string' ? node.attrs.projectId : '';
      return {
        path: projectId ? projectPath(projectId, 'access') : '/knowledge',
        accessibleName: `Open compartment ${node.label}`,
      };
    }
    case 'class':
    default:
      return null;
  }
}
