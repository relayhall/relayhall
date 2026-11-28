import { Button } from '../Button';
import type { MapTaskNode } from '../map/mapGraphModel';
import type { BlueprintTileResolvedOverlay } from './blueprintUseModel';

export interface BlueprintTaskTileProps {
  node: MapTaskNode;
  selected: boolean;
  connectingFrom: string | null;
  readOnly?: boolean;
  highlighted?: boolean;
  validationError?: string | null;
  mustFillCount?: number;
  resolvedOverlay?: BlueprintTileResolvedOverlay | null;
  gateInfo?: { decider: string; armCount: number } | null;
  pickingArm?: { gateKey: string; armKey: string; tasks: ReadonlyArray<string> } | null;
  onToggleArmTask?: (taskKey: string) => void;
  onSelect: (key: string) => void;
  onAddAfter?: (key: string) => void;
  onStartConnect?: (key: string) => void;
  onCompleteConnect?: (targetKey: string) => void;
  onCancelConnect?: () => void;
  onHover?: (key: string | null) => void;
  onDragStartNode?: (key: string) => void;
}

export function BlueprintTaskTile({
  node,
  selected,
  connectingFrom,
  readOnly = false,
  highlighted = false,
  validationError = null,
  mustFillCount = 0,
  resolvedOverlay = null,
  gateInfo = null,
  pickingArm = null,
  onToggleArmTask,
  onSelect,
  onAddAfter,
  onStartConnect,
  onCompleteConnect,
  onCancelConnect,
  onHover,
  onDragStartNode,
}: BlueprintTaskTileProps) {
  const isGate = node.nodeKind === 'gate';
  const isConnectingSource = connectingFrom === node.id;
  const canAcceptLink = Boolean(connectingFrom && connectingFrom !== node.id);
  const isArmTarget = Boolean(pickingArm && !isGate);
  const isArmSelected = Boolean(pickingArm && !isGate && pickingArm.tasks.includes(node.id));
  const deciderLabel = resolvedOverlay?.deciderHandle
    ? `@${resolvedOverlay.deciderHandle}`
    : gateInfo?.decider || 'Unset';

  return (
    <article
      className={`blueprint-tile-card${isGate ? ' blueprint-tile-card--gate' : ''}${selected ? ' blueprint-tile-card--selected' : ''}${highlighted ? ' blueprint-tile-card--highlighted' : ''}${validationError ? ' blueprint-tile-card--invalid' : ''}${canAcceptLink ? ' blueprint-tile-card--link-target' : ''}${isArmTarget ? ' blueprint-tile-card--arm-target' : ''}${isArmSelected ? ' blueprint-tile-card--arm-selected' : ''}`}
      data-blueprint-node={node.id}
      data-node-kind={node.nodeKind ?? 'task'}
      data-highlighted={highlighted ? 'true' : undefined}
      data-invalid={validationError ? 'true' : undefined}
      draggable={!readOnly}
      onDragStart={event => {
        if (readOnly) return;
        event.dataTransfer?.setData('application/x-blueprint-node', node.id);
        event.dataTransfer?.setData('text/plain', node.id);
        onDragStartNode?.(node.id);
      }}
      onDragOver={event => {
        if (readOnly) return;
        if (event.dataTransfer?.types?.includes('application/x-blueprint-dep-from') || connectingFrom) {
          event.preventDefault();
        }
      }}
      onDrop={event => {
        if (readOnly) return;
        const fromKey = event.dataTransfer?.getData('application/x-blueprint-dep-from');
        if (fromKey && fromKey !== node.id) {
          event.preventDefault();
          event.stopPropagation();
          onCompleteConnect?.(node.id);
        }
      }}
      onPointerEnter={() => onHover?.(node.id)}
      onPointerLeave={() => onHover?.(null)}
    >
      <div className="blueprint-tile-head">
        <span className="blueprint-tile-kind">{isGate ? 'Gate' : 'Task'}</span>
        {mustFillCount > 0 ? (
          <span
            className="blueprint-tile-must-fill"
            title={`${mustFillCount} required parameter${mustFillCount === 1 ? '' : 's'} must be filled`}
          >
            Must fill
          </span>
        ) : null}
        <span className="blueprint-tile-key">{node.id}</span>
      </div>
      <Button
        variant="secondary"
        size="compact"
        className="blueprint-tile-open"
        ariaLabel={`Open ${isGate ? 'gate' : 'task'} ${node.title}`}
        onClick={() => {
          if (isArmTarget && onToggleArmTask) {
            onToggleArmTask(node.id);
            return;
          }
          if (canAcceptLink && onCompleteConnect) {
            onCompleteConnect(node.id);
            return;
          }
          onSelect(node.id);
        }}
      >
        {node.title}
      </Button>
      <div className="blueprint-tile-meta">
        {isGate && gateInfo ? (
          <>
            <span>Decider: {deciderLabel}</span>
            <span>{gateInfo.armCount} {gateInfo.armCount === 1 ? 'arm' : 'arms'}</span>
          </>
        ) : (
          <>
            <span>{node.status}</span>
            <span>{node.priority}</span>
          </>
        )}
      </div>
      {validationError ? (
        <p className="blueprint-tile-validation-error" title={validationError}>
          {validationError}
        </p>
      ) : null}
      {resolvedOverlay ? (
        <div className="blueprint-tile-resolved">
          {isGate ? (
            <>
              {resolvedOverlay.allParked ? (
                <span className="blueprint-tile-parked-badge">All parked</span>
              ) : null}
              {resolvedOverlay.disposition ? (
                <span className="blueprint-tile-disposition">{resolvedOverlay.disposition}</span>
              ) : null}
            </>
          ) : (
            <>
              {resolvedOverlay.shepherdHandle ? (
                <span>Shepherd: @{resolvedOverlay.shepherdHandle}</span>
              ) : null}
              {resolvedOverlay.verificationNone ? (
                <span>No verification</span>
              ) : resolvedOverlay.verifierHandle ? (
                <span>Verifier: @{resolvedOverlay.verifierHandle}</span>
              ) : null}
              {!resolvedOverlay.shepherdHandle && !resolvedOverlay.verifierHandle && !resolvedOverlay.verificationNone ? (
                <span>Roles: Unassigned</span>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {!readOnly && (
        <div className="blueprint-tile-actions">
          {isArmTarget ? (
            <Button
              variant={isArmSelected ? 'primary' : 'secondary'}
              size="compact"
              ariaLabel={`${isArmSelected ? 'Remove' : 'Add'} ${node.title} ${isArmSelected ? 'from' : 'to'} arm ${pickingArm?.armKey}`}
              onClick={event => {
                event.stopPropagation();
                onToggleArmTask?.(node.id);
              }}
            >
              {isArmSelected ? 'In arm' : 'Add to arm'}
            </Button>
          ) : (
            <>
              <Button
                variant="secondary"
                size="compact"
                ariaLabel={`Add task after ${node.title}`}
                onClick={event => {
                  event.stopPropagation();
                  onAddAfter?.(node.id);
                }}
              >
                Add after
              </Button>
              {isConnectingSource ? (
                <Button
                  variant="secondary"
                  size="compact"
                  ariaLabel={`Cancel linking from ${node.title}`}
                  onClick={event => {
                    event.stopPropagation();
                    onCancelConnect?.();
                  }}
                >
                  Cancel link
                </Button>
              ) : canAcceptLink ? (
                <Button
                  variant="primary"
                  size="compact"
                  ariaLabel={`Connect ${connectingFrom} before ${node.title}`}
                  onClick={event => {
                    event.stopPropagation();
                    onCompleteConnect?.(node.id);
                  }}
                >
                  Depends on {connectingFrom}
                </Button>
              ) : (
                <span
                  className="blueprint-tile-link-handle"
                  draggable
                  onDragStart={event => {
                    event.stopPropagation();
                    event.dataTransfer?.setData('application/x-blueprint-dep-from', node.id);
                    onStartConnect?.(node.id);
                  }}
                >
                  <Button
                    variant="secondary"
                    size="compact"
                    ariaLabel={`Link dependency from ${node.title}`}
                    onClick={event => {
                      event.stopPropagation();
                      onStartConnect?.(node.id);
                    }}
                  >
                    Link
                  </Button>
                </span>
              )}
            </>
          )}
        </div>
      )}
    </article>
  );
}