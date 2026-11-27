import type { BlueprintSummary } from '../../types/blueprint';
import { Button } from '../Button';
import { MapCardTitle } from '../map/MapCardTitle';
import { blueprintDeleteBlockedMessage } from './api';
import { BlueprintMapThumbnail } from './BlueprintMapThumbnail';
import { resolveBlueprintOwnerDisplayName, type PrincipalLabelCandidate } from './blueprintUseModel';
import './BlueprintTile.css';

export function BlueprintTile({
  blueprint,
  principals,
  onSelect,
  onDelete,
}: {
  blueprint: BlueprintSummary;
  principals?: ReadonlyArray<PrincipalLabelCandidate>;
  onSelect: () => void;
  onDelete?: (blueprint: BlueprintSummary) => void;
}) {
  const ownerDisplay = resolveBlueprintOwnerDisplayName(blueprint, principals);
  const blockedMessage = !blueprint.canDelete
    ? blueprintDeleteBlockedMessage(blueprint.deleteBlockedReason, blueprint.instantiationCount)
    : null;
  const showDeleteControl = Boolean((blueprint.canDelete && onDelete) || blockedMessage);

  return (
    <article className="blueprint-tile">
      <BlueprintMapThumbnail document={blueprint.document} />
      <h2><MapCardTitle label={blueprint.name} accessibleName={'Describe ' + blueprint.name} onSelect={onSelect} /></h2>
      <p className="blueprint-status">Version {blueprint.version} · {blueprint.status || 'published'}</p>
      <p>{blueprint.summary}</p>
      <p>{blueprint.target.mode === 'new-project' ? 'New Project' : 'Existing Project'}</p>
      <p>{blueprint.counts.phases || 0} phases · {blueprint.counts.tasks || 0} tasks · {blueprint.counts.humanGates || 0} gates</p>
      <p className="blueprint-tile-owner">Owner: {ownerDisplay}</p>
      <p>{blueprint.tags.join(' · ') || 'No tags'}</p>
      {showDeleteControl && (
        <div className="blueprint-tile-delete">
          <Button
            variant="danger"
            size="compact"
            disabled={!blueprint.canDelete || !onDelete}
            ariaLabel={`Delete ${blueprint.name}`}
            ariaDescribedBy={blockedMessage ? `blueprint-tile-delete-reason-${blueprint.id}` : undefined}
            onClick={() => onDelete?.(blueprint)}
          >
            Delete
          </Button>
          {blockedMessage && (
            <p id={`blueprint-tile-delete-reason-${blueprint.id}`} className="blueprint-delete-blocked-reason">
              {blockedMessage}
            </p>
          )}
        </div>
      )}
    </article>
  );
}