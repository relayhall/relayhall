/**
 * Card d7d19694 (E1190 S1): one role's stored execution profile, read-only.
 */
import type { ReactNode } from 'react';
import { useConnectors } from '../../hooks/useConnectorOptions';
import type { RoleProfilePersonality } from './RoleProfileEditor';
import type { StoredRoleProfile } from './roleProfiles';
import type { DriftField } from './RoleNeedsAdjustmentNotice';

export interface RoleProfileSummaryProps {
  profile: StoredRoleProfile | null | undefined;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  /** What an empty Connector means for this role ("Basic", "Inherited", …). */
  emptyConnectorLabel?: string;
  /** v3.8 §5.3 (E1342): mute kept model/effort when a Person holds the role. */
  personHeld?: boolean;
  automationMarked?: boolean;
  automationLabel?: string | null;
  /** Card e8abb985 OL-2c (design §4.4): a "Needs adjustment" line under an affected field. */
  fieldNote?: (field: DriftField) => ReactNode;
}

function Row({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  // OL-2c: the drift note is its own full-width description under the value, so the
  // value keeps its place in every layout (a two-column defaults row included).
  return (
    <div className="task-detail-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
      {note ? <dd className="role-profile-summary-note">{note}</dd> : null}
    </div>
  );
}

export function RoleProfileSummary({
  profile,
  personalities,
  emptyConnectorLabel = 'None',
  personHeld = false,
  automationMarked = false,
  automationLabel = null,
  fieldNote,
}: RoleProfileSummaryProps) {
  const note = (field: DriftField): ReactNode => fieldNote?.(field) ?? null;
  const unitNote = note('unit');
  const unitInputsNote = note('unitInputs');
  const { connectors } = useConnectors();
  const serviceId = profile?.serviceId ?? null;
  const connector = serviceId ? connectors.find(entry => entry.id === serviceId) : null;
  const showAutomationBadge = Boolean(automationMarked || connector?.automationMarked);
  const badgeText = automationLabel || 'Automation Connector';
  const personality = profile?.personalityId
    ? personalities.find(entry => entry.id === profile.personalityId)?.name ?? profile.personalityId
    : null;
  return (
    <dl className="role-profile-summary">
      <Row label="Connector" note={note('connector')}>
        {serviceId
          ? (
            <>
              {connector?.name ?? serviceId}
              {typeof profile?.descriptorVersion === 'number' ? ` · v${profile.descriptorVersion}` : ''}
              {showAutomationBadge ? (
                <> <span className="connector-tree-badge">{badgeText}</span></>
              ) : null}
            </>
          )
          : emptyConnectorLabel}
      </Row>
      {profile?.unitRef || unitNote ? <Row label="Unit" note={unitNote}>{profile?.unitRef ? <code>{profile.unitRef}</code> : 'None'}</Row> : null}
      {(profile?.unitInputs && Object.keys(profile.unitInputs).length > 0) || unitInputsNote ? (
        <Row label="Unit inputs" note={unitInputsNote}>
          {Object.entries(profile?.unitInputs ?? {}).map(([k, v]) => `${k}: ${String(v)}`).join(', ') || 'None'}
        </Row>
      ) : null}
      {personHeld ? (
        <div className="role-profile-summary-held">
          <Row label="Model">{profile?.model || 'Default'}</Row>
          <Row label="Effort">{profile?.effort || 'Default'}</Row>
        </div>
      ) : (
        <>
          <Row label="Model" note={note('model')}>{profile?.model || 'Default'}</Row>
          <Row label="Effort" note={note('effort')}>{profile?.effort || 'Default'}</Row>
        </>
      )}
      <Row label="Personality">{personality || 'None'}</Row>
      {personHeld ? (
        <p className="task-detail-hint task-role-held-note">
          Kept unused while a Person holds this role (applies if a Connector takes it).
        </p>
      ) : null}
    </dl>
  );
}
