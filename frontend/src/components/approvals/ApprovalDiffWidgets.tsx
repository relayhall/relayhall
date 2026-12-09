import React, { useEffect, useMemo, useState } from 'react';
import type { RelationshipEdge } from './approvals';
import { partitionRelationshipEdges, type ArraySetDiff } from './unifiedApprovalDiff';
import { ScrollTable } from '../ui/ScrollTable';
import './ApprovalDiffWidgets.css';

/**
 * Renders the "Now / Before" cell for string-array fields (e.g. `scopes`).
 * Removed items render first in soft pastel red; unchanged items collapse
 * behind an inline `{N} unchanged — show` toggle when the set exceeds 4 items
 * or has active diffs so 35-item scope lists never render as a wall of prose.
 */
export const ArrayBeforeChips: React.FC<{
  diff: ArraySetDiff;
  emptyText?: string;
}> = ({ diff, emptyText = '(none)' }) => {
  const [expanded, setExpanded] = useState(false);

  if (diff.before.length === 0) {
    return <span>{emptyText}</span>;
  }

  const monoClass = diff.mono ? ' unified-diff-chip--mono' : '';
  const collapseUnchanged = diff.unchanged.length > 3;

  return (
    <div className="unified-diff-pills">
      {diff.removed.map((item) => (
        <span key={`before-rem-${item}`} className={`unified-diff-chip unified-diff-chip--removed${monoClass}`}>
          {`- ${item}`}
        </span>
      ))}
      {collapseUnchanged ? (
        <>
          <button
            type="button"
            className="unified-diff-chip-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? `${diff.unchanged.length} unchanged — hide` : `${diff.unchanged.length} unchanged — show`}
          </button>
          {expanded &&
            diff.unchanged.map((item) => (
              <span key={`before-keep-${item}`} className={`unified-diff-chip unified-diff-chip--unchanged${monoClass}`}>
                {item}
              </span>
            ))}
        </>
      ) : (
        diff.unchanged.map((item) => (
          <span key={`before-keep-${item}`} className={`unified-diff-chip unified-diff-chip--unchanged${monoClass}`}>
            {item}
          </span>
        ))
      )}
    </div>
  );
};

/**
 * Renders the "Requested / After" visual diff chips for string-array fields:
 * Added (`+ item`) first in soft pastel green, Removed (`- item`) next in
 * soft pastel red, and Unchanged collapsed behind `{N} unchanged — show`.
 */
export const ArrayDiffChips: React.FC<{
  diff: ArraySetDiff;
  emptyText?: string;
}> = ({ diff, emptyText = '(none)' }) => {
  const [expanded, setExpanded] = useState(false);

  if (diff.added.length === 0 && diff.removed.length === 0 && diff.unchanged.length === 0) {
    return <span>{emptyText}</span>;
  }

  const monoClass = diff.mono ? ' unified-diff-chip--mono' : '';
  const hasChanges = diff.added.length > 0 || diff.removed.length > 0;
  const collapseUnchanged = diff.unchanged.length > 0 && (hasChanges || diff.unchanged.length > 3);

  return (
    <div className="unified-diff-pills">
      {diff.added.map((item) => (
        <span key={`diff-add-${item}`} className={`unified-diff-chip unified-diff-chip--added${monoClass}`}>
          {`+ ${item}`}
        </span>
      ))}
      {diff.removed.map((item) => (
        <span key={`diff-rem-${item}`} className={`unified-diff-chip unified-diff-chip--removed${monoClass}`}>
          {`- ${item}`}
        </span>
      ))}
      {collapseUnchanged ? (
        <>
          <button
            type="button"
            className="unified-diff-chip-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? `${diff.unchanged.length} unchanged — hide` : `${diff.unchanged.length} unchanged — show`}
          </button>
          {expanded &&
            diff.unchanged.map((item) => (
              <span key={`diff-keep-${item}`} className={`unified-diff-chip unified-diff-chip--unchanged${monoClass}`}>
                {item}
              </span>
            ))}
        </>
      ) : (
        diff.unchanged.map((item) => (
          <span key={`diff-keep-${item}`} className={`unified-diff-chip unified-diff-chip--unchanged${monoClass}`}>
            {item}
          </span>
        ))
      )}
    </div>
  );
};

function relBadgeClass(state: RelationshipEdge['state']): string {
  switch (state) {
    case 'added':
      return 'unified-diff-badge unified-diff-badge--added';
    case 'removed':
      return 'unified-diff-badge unified-diff-badge--removed';
    case 'kept':
      return 'unified-diff-badge unified-diff-badge--unchanged';
  }
}

function relBadgeText(state: RelationshipEdge['state']): string {
  switch (state) {
    case 'added':
      return '+ Added';
    case 'removed':
      return '- Removed';
    case 'kept':
      return 'Kept';
  }
}

/**
 * Shared Relationships table (`Who | On | Action | Before | After | Change`):
 * sorts `added` and `removed` rows first, defaults to `Changed only (N)` when
 * both changes and `kept` rows exist, and applies pastel row tints + badges.
 */
export const RelationshipsDiffTable: React.FC<{
  edges: RelationshipEdge[];
  summary?: string | null;
  labelOf?: (id: string) => string;
  tableClassName?: string;
}> = ({ edges, summary, labelOf, tableClassName = 'unified-review-table' }) => {
  const { sorted, changedCount, keptCount } = useMemo(() => partitionRelationshipEdges(edges), [edges]);
  const hasFilterToggle = changedCount > 0 && keptCount > 0;
  const [filterMode, setFilterMode] = useState<'changed' | 'all'>(() =>
    changedCount > 0 && keptCount > 0 ? 'changed' : 'all',
  );

  useEffect(() => {
    setFilterMode(changedCount > 0 && keptCount > 0 ? 'changed' : 'all');
  }, [changedCount, keptCount, edges.length]);

  const label = labelOf ?? ((value: string) => value);
  const visibleEdges = useMemo(
    () => (hasFilterToggle && filterMode === 'changed' ? sorted.filter((edge) => edge.state !== 'kept') : sorted),
    [hasFilterToggle, filterMode, sorted],
  );
  const captionText = summary ? `Relationships — ${summary}` : 'Relationships';

  return (
    <div className="unified-rel-block">
      {hasFilterToggle && (
        <div className="unified-rel-toolbar">
          <div className="unified-review-segmented" role="group" aria-label="Filter relationship changes">
            <button
              type="button"
              className="unified-review-segment"
              aria-pressed={filterMode === 'changed'}
              onClick={() => setFilterMode('changed')}
            >
              {`Changed only (${changedCount})`}
            </button>
            <button
              type="button"
              className="unified-review-segment"
              aria-pressed={filterMode === 'all'}
              onClick={() => setFilterMode('all')}
            >
              {`All (${sorted.length})`}
            </button>
          </div>
        </div>
      )}
      <ScrollTable caption="Relationships">
        <table className={tableClassName} aria-label="Relationships">
          <caption>{captionText}</caption>
          <thead>
            <tr>
              <th scope="col">Who</th>
              <th scope="col">On</th>
              <th scope="col">Action</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
              <th scope="col">Change</th>
            </tr>
          </thead>
          <tbody>
            {visibleEdges.map((edge, index) => (
              <tr
                key={`${edge.principal.id}-${edge.object}-${edge.action}-${edge.via}-${index}`}
                className={`unified-rel-row--${edge.state}`}
              >
                <td>{label(edge.principal.id)}</td>
                <td>{label(edge.object)}</td>
                <td>{edge.action}</td>
                <td>{edge.before ? 'yes' : 'no'}</td>
                <td>{edge.after ? 'yes' : 'no'}</td>
                <td>
                  <span className={relBadgeClass(edge.state)}>{relBadgeText(edge.state)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
    </div>
  );
};
