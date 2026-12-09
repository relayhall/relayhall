import { useEffect, useRef, useState } from 'react';
import { GripVertical, Minus, Plus, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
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
  incomingDeps?: ReadonlyArray<string>;
  dragTargetStatus?: 'valid' | 'invalid' | null;
  onStartWireDrag?: (originKey: string, mode: 'add' | 'remove-or-reverse', event: React.PointerEvent) => void;
  onRemoveDependency?: (dependsOnKey: string) => void;
  suppressNextPortClickRef?: React.MutableRefObject<{ nodeId: string; mode: 'add' | 'remove-or-reverse' } | null>;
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
  incomingDeps = [],
  dragTargetStatus = null,
  onStartWireDrag,
  onRemoveDependency,
  suppressNextPortClickRef,
  onHover,
  onDragStartNode,
}: BlueprintTaskTileProps) {
  const [depsPopoverOpen, setDepsPopoverOpen] = useState(false);
  const [dragHandleArmed, setDragHandleArmed] = useState(false);
  const articleRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const isGate = node.nodeKind === 'gate';
  const isConnectingSource = connectingFrom === node.id;
  const canAcceptLink = Boolean(connectingFrom && connectingFrom !== node.id);
  const isArmTarget = Boolean(pickingArm && !isGate);
  const isArmSelected = Boolean(pickingArm && !isGate && pickingArm.tasks.includes(node.id));
  useEffect(() => {
    if (!depsPopoverOpen) return;
    const onDocPointerDown = (event: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setDepsPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDepsPopoverOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [depsPopoverOpen]);

  useEffect(() => {
    if (incomingDeps.length <= 1) setDepsPopoverOpen(false);
  }, [incomingDeps.length]);

  useEffect(() => {
    if (!dragHandleArmed) return undefined;
    const disarm = () => {
      if (articleRef.current) articleRef.current.draggable = false;
      setDragHandleArmed(false);
    };
    window.addEventListener('pointerup', disarm);
    window.addEventListener('pointercancel', disarm);
    window.addEventListener('dragend', disarm);
    window.addEventListener('blur', disarm);
    return () => {
      window.removeEventListener('pointerup', disarm);
      window.removeEventListener('pointercancel', disarm);
      window.removeEventListener('dragend', disarm);
      window.removeEventListener('blur', disarm);
    };
  }, [dragHandleArmed]);

  const deciderLabel = resolvedOverlay?.deciderHandle
    ? `@${resolvedOverlay.deciderHandle}`
    : gateInfo?.decider || 'Unset';

  return (
    <article
      ref={articleRef}
      className={`blueprint-tile-card${isGate ? ' blueprint-tile-card--gate' : ''}${selected ? ' blueprint-tile-card--selected' : ''}${highlighted ? ' blueprint-tile-card--highlighted' : ''}${validationError ? ' blueprint-tile-card--invalid' : ''}${canAcceptLink ? ' blueprint-tile-card--link-target' : ''}${isArmTarget ? ' blueprint-tile-card--arm-target' : ''}${isArmSelected ? ' blueprint-tile-card--arm-selected' : ''}${dragTargetStatus === 'valid' ? ' blueprint-tile-card--drag-valid' : ''}${dragTargetStatus === 'invalid' ? ' blueprint-tile-card--drag-invalid' : ''}`}
      data-blueprint-node={node.id}
      data-node-kind={node.nodeKind ?? 'task'}
      data-highlighted={highlighted ? 'true' : undefined}
      data-invalid={validationError ? 'true' : undefined}
      draggable={!readOnly && dragHandleArmed}
      onDragStart={event => {
        if (readOnly) return;
        event.dataTransfer?.setData('application/x-blueprint-node', node.id);
        event.dataTransfer?.setData('text/plain', node.id);
        onDragStartNode?.(node.id);
      }}
      onDragEnd={() => {
        if (articleRef.current) articleRef.current.draggable = false;
        setDragHandleArmed(false);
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
      {!readOnly && (
        <span
          className="blueprint-tile-port-wrap blueprint-tile-port-wrap--in"
          data-blueprint-port="in"
          data-port-node={node.id}
          data-no-map-pan="true"
          onPointerDown={event => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            event.stopPropagation();
            event.preventDefault();
            onStartWireDrag?.(node.id, 'remove-or-reverse', event);
          }}
        >
          <IconButton
            icon={<Minus size={16} aria-hidden="true" />}
            ariaLabel={
              canAcceptLink
                ? `Connect ${connectingFrom} to ${node.title} input port`
                : incomingDeps.length === 0
                  ? `No explicit dependencies to remove on ${node.title}`
                  : incomingDeps.length === 1
                    ? `Remove dependency ${incomingDeps[0]} from ${node.title}`
                    : `Remove incoming dependencies from ${node.title} (${incomingDeps.length})`
            }
            ariaHaspopup={incomingDeps.length > 1 ? 'dialog' : undefined}
            ariaExpanded={incomingDeps.length > 1 ? depsPopoverOpen : undefined}
            className={`blueprint-tile-port blueprint-tile-port--in${incomingDeps.length > 0 ? ' blueprint-tile-port--active' : ''}${dragTargetStatus === 'valid' ? ' blueprint-tile-port--snap-valid' : ''}${dragTargetStatus === 'invalid' ? ' blueprint-tile-port--snap-invalid' : ''}`}
            onClick={event => {
              event.stopPropagation();
              if (
                suppressNextPortClickRef?.current?.nodeId === node.id &&
                suppressNextPortClickRef.current.mode === 'remove-or-reverse'
              ) {
                suppressNextPortClickRef.current = null;
                return;
              }
              if (canAcceptLink && onCompleteConnect) {
                onCompleteConnect(node.id);
                return;
              }
              if (incomingDeps.length === 1) {
                onRemoveDependency?.(incomingDeps[0]);
              } else if (incomingDeps.length > 1) {
                setDepsPopoverOpen(prev => !prev);
              }
            }}
          />
          {depsPopoverOpen && incomingDeps.length > 1 ? (
            <div
              ref={popoverRef}
              className="blueprint-tile-deps-popover"
              data-no-map-pan="true"
              role="dialog"
              aria-label={`Incoming dependencies for ${node.title}`}
              onClick={event => event.stopPropagation()}
              onPointerDown={event => event.stopPropagation()}
            >
              <div className="blueprint-tile-deps-popover-head">
                <span>Depends on</span>
                <IconButton
                  icon={<X size={16} aria-hidden="true" />}
                  ariaLabel="Close dependencies menu"
                  onClick={() => setDepsPopoverOpen(false)}
                />
              </div>
              <ul className="blueprint-tile-deps-popover-list">
                {incomingDeps.map(depKey => (
                  <li key={depKey}>
                    <Button
                      variant="secondary"
                      size="compact"
                      ariaLabel={`Remove dependency ${depKey} from ${node.title}`}
                      onClick={() => {
                        onRemoveDependency?.(depKey);
                        if (incomingDeps.length <= 2) setDepsPopoverOpen(false);
                      }}
                    >
                      Remove {depKey}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </span>
      )}
      {!readOnly && (
        <span
          className="blueprint-tile-port-wrap blueprint-tile-port-wrap--out"
          data-blueprint-port="out"
          data-port-node={node.id}
          data-no-map-pan="true"
          onPointerDown={event => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            event.stopPropagation();
            event.preventDefault();
            onStartWireDrag?.(node.id, 'add', event);
          }}
        >
          <IconButton
            icon={<Plus size={16} aria-hidden="true" />}
            ariaLabel={`Connect dependency from ${node.title}`}
            className={`blueprint-tile-port blueprint-tile-port--out${isConnectingSource ? ' blueprint-tile-port--active' : ''}${dragTargetStatus === 'valid' ? ' blueprint-tile-port--snap-valid' : ''}${dragTargetStatus === 'invalid' ? ' blueprint-tile-port--snap-invalid' : ''}`}
            onClick={event => {
              event.stopPropagation();
              if (
                suppressNextPortClickRef?.current?.nodeId === node.id &&
                suppressNextPortClickRef.current.mode === 'add'
              ) {
                suppressNextPortClickRef.current = null;
                return;
              }
              if (isConnectingSource) {
                onCancelConnect?.();
              } else {
                onStartConnect?.(node.id);
              }
            }}
          />
        </span>
      )}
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
        {!readOnly && (
          <span
            className="blueprint-tile-drag-handle"
            data-no-map-pan="true"
            data-blueprint-drag-handle={node.id}
            title={`Move ${node.title} to another phase`}
            aria-hidden="true"
            onPointerDown={event => {
              if (event.button !== 0 && event.pointerType === 'mouse') return;
              event.stopPropagation();
              if (articleRef.current) articleRef.current.draggable = true;
              setDragHandleArmed(true);
            }}
            onPointerUp={() => {
              if (articleRef.current) articleRef.current.draggable = false;
              setDragHandleArmed(false);
            }}
            onPointerCancel={() => {
              if (articleRef.current) articleRef.current.draggable = false;
              setDragHandleArmed(false);
            }}
          >
            <GripVertical size={16} aria-hidden="true" />
          </span>
        )}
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