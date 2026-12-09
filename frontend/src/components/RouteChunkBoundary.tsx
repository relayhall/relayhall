import { Component, Suspense, type ReactNode } from 'react';
import { Button } from './Button';

/**
 * THE ROUTED AREA WAITS FOR ITS PAGE CHUNK, AND SURVIVES ONE THAT IS GONE
 * (E1191, S-PERF-EDGE).
 *
 * Pages load on first visit (App.tsx, `lazyPage`). Two things follow:
 *
 *  1. While a chunk downloads, the main area shows the same `page-loading`
 *     status the pages already use, instead of an empty column.
 *  2. Every release renames every chunk. A tab opened before a release asks for
 *     a chunk that no longer exists on the server, and the failed import throws
 *     during render. Without a boundary React unmounts the whole tree, sidebar
 *     included: a blank window. This boundary keeps the shell and says plainly
 *     what to do; a reload fetches the new shell, which names the new chunks.
 *
 * App.tsx mounts it inside the keyed route transition, so moving to another
 * path remounts it and clears a failure.
 */
interface BoundaryState {
  failed: boolean;
}

class RouteChunkErrorBoundary extends Component<{ children: ReactNode; onReload: () => void }, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page-loading" role="alert">
        <span>This page could not be loaded. A new release may have shipped since this tab opened.</span>
        <Button onClick={this.props.onReload}>Reload</Button>
      </div>
    );
  }
}

export function RouteLoading() {
  return (
    <div className="page-loading" role="status">
      <div className="loading-spinner" aria-hidden="true" />
      <span>Loading page...</span>
    </div>
  );
}

export function RouteChunkBoundary({ children, onReload = () => window.location.reload() }: {
  children: ReactNode;
  onReload?: () => void;
}) {
  return (
    <RouteChunkErrorBoundary onReload={onReload}>
      <Suspense fallback={<RouteLoading />}>{children}</Suspense>
    </RouteChunkErrorBoundary>
  );
}
