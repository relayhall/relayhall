import React, { createContext, useContext } from 'react';
import { Link } from 'react-router-dom';
import { GitFork } from 'lucide-react';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import './OpenInAccessMapLink.css';

const AccessMapLinkContext = createContext<boolean>(false);

export function hasAccessMapReadScope(scopes: readonly string[] | null | undefined): boolean {
  return Array.isArray(scopes) && (scopes.includes('root') || scopes.includes('principals:read'));
}

export const AccessMapLinkProvider: React.FC<{ allowed: boolean; children: React.ReactNode }> = ({
  allowed,
  children,
}) => <AccessMapLinkContext.Provider value={allowed}>{children}</AccessMapLinkContext.Provider>;

/**
 * Mounted once at the authenticated App shell so every detail page reads
 * `principals:read` standing without issuing per-page `/principals/me` calls.
 */
export const AccessMapLinkScopeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { scopes, loading, failed } = useMyPrincipal();
  const allowed = !loading && !failed && hasAccessMapReadScope(scopes);
  return <AccessMapLinkContext.Provider value={allowed}>{children}</AccessMapLinkContext.Provider>;
};

export function useAccessMapLinkAllowed(allowed?: boolean): boolean {
  const contextAllowed = useContext(AccessMapLinkContext);
  return allowed ?? contextAllowed;
}

export interface OpenInAccessMapLinkProps {
  nodeId: string;
  allowed?: boolean;
  label?: string;
  ariaLabel?: string;
  title?: string;
  iconOnly?: boolean;
  className?: string;
  size?: 'compact' | 'standard';
}

export function principalMapNodeKind(kind: string | null | undefined): 'account' | 'connector' | 'agent' {
  if (kind === 'service') return 'connector';
  if (kind === 'agent') return 'agent';
  return 'account';
}

/**
 * Shared link into `/access-map?node=<kind>:<id>` (§5, AM2-4).
 * Fails closed when unauthenticated or lacking `principals:read` / `root`.
 */
export const OpenInAccessMapLink: React.FC<OpenInAccessMapLinkProps> = ({
  nodeId,
  allowed,
  label = 'Open in Access map',
  ariaLabel,
  title,
  iconOnly = false,
  className = '',
  size = 'compact',
}) => {
  const canOpen = useAccessMapLinkAllowed(allowed);
  if (!canOpen || !nodeId.trim()) return null;
  // Item A3: the link wears THE control-kit button recipe (`btn btn-secondary`,
  // + `btn-compact` for the 36px toolbar size) so it is the same shape, height
  // and radius as the Share and View context buttons beside it.
  const sizeClass = size === 'standard' ? '' : 'btn-compact';
  const classes = ['btn', 'btn-secondary', sizeClass, 'open-in-access-map-link', iconOnly ? 'task-header-btn--icon-only' : '', className].filter(Boolean).join(' ');
  return (
    <Link
      className={classes}
      to={`/access-map?node=${encodeURIComponent(nodeId)}`}
      aria-label={ariaLabel ?? label}
      title={title ?? label}
      data-label-tip={iconOnly ? '' : undefined}
    >
      <GitFork size={16} aria-hidden="true" />
      <span>{label}</span>
    </Link>
  );
};
