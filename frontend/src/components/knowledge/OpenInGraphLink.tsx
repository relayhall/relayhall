import { Share2 } from 'lucide-react';
import { Link, useInRouterContext } from 'react-router-dom';
import { knowledgeGraphHref, knowledgeGraphPath } from './knowledgeGraph';

export interface OpenInGraphLinkProps {
  sourceId: string;
  handle: string;
  state?: unknown;
  className: string;
  ariaLabel?: string;
  onClick?: () => void;
}

/**
 * Router-safe "Open in graph" link (§3.7): navigates inside the router when
 * mounted under one, and degrades to a plain anchor in isolated component tests.
 * Never carries `noteId` in the URL.
 */
export function OpenInGraphLink({
  sourceId,
  handle,
  state,
  className,
  ariaLabel,
  onClick,
}: OpenInGraphLinkProps) {
  const inRouter = useInRouterContext();
  const content = (
    <>
      <Share2 size={16} aria-hidden="true" />
      <span>Open in graph</span>
    </>
  );

  if (inRouter) {
    return (
      <Link
        className={className}
        to={knowledgeGraphPath(sourceId, handle)}
        state={state}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        {content}
      </Link>
    );
  }

  return (
    <a
      className={className}
      href={knowledgeGraphHref(sourceId, handle)}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {content}
    </a>
  );
}
