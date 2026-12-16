/**
 * Read-only summary of one role's execution settings.
 * Shows zero execution fields when no Connector is assigned (Human, Group,
 * or Unassigned) unless a drift note requires attention, and shows only set
 * Connector capabilities otherwise.
 */
import type { ReactNode } from 'react';
import { useConnectors } from '../../hooks/useConnectorOptions';
import type { RoleProfilePersonality } from './RoleProfileEditor';
import type { StoredRoleProfile } from './roleProfiles';
import type { DriftField } from './RoleNeedsAdjustmentNotice';

export interface RoleProfileSummaryProps {
  profile: StoredRoleProfile | null | undefined;
  personalities: ReadonlyArray<RoleProfilePersonality>;
  /** What an empty Connector means when forced visible ("Basic", "Inherited", …). */
  emptyConnectorLabel?: string;
  /** When true, mute legacy kept model/effort while a Person holds the role. */
  personHeld?: boolean;
  automationMarked?: boolean;
  automationLabel?: string | null;
  /** Card e8abb985 OL-2c (design §4.4): a "Needs adjustment" line under an affected field. */
  fieldNote?: (field: DriftField) => ReactNode;
}

function Row({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="task-detail-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
      {note ? <dd className="role-profile-summary-note">{note}</dd> : null}
    </div>
  );
}

function optionLabel(key: string): string {
  if (key === 'model') return 'Model';
  if (key === 'effort') return 'Effort';
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function RoleProfileSummary({
  profile,
  personalities,
  emptyConnectorLabel,
  personHeld = false,
  automationMarked = false,
  automationLabel = null,
  fieldNote,
}: RoleProfileSummaryProps) {
  const note = (field: DriftField): ReactNode => fieldNote?.(field) ?? null;
  const connectorNote = note('connector');
  const unitNote = note('unit');
  const unitInputsNote = note('unitInputs');
  const modelNote = note('model');
  const effortNote = note('effort');

  const { connectors } = useConnectors();
  const serviceId = profile?.serviceId ?? null;
  const connector = serviceId ? connectors.find(entry => entry.id === serviceId) : null;
  const showAutomationBadge = Boolean(automationMarked || connector?.automationMarked);
  const badgeText = automationLabel || 'Automation Connector';
  const personality =
    profile?.personalityName
    || (profile?.personalityId
      ? personalities.find(entry => entry.id === profile.personalityId)?.name ?? profile.personalityId
      : null);

  const hasDrift = Boolean(connectorNote || unitNote || unitInputsNote || modelNote || effortNote);

  // When a Human, Group, or Unassigned holds the role without a Connector (and no drift notice),
  // hide all execution fields cleanly.
  if (!serviceId && !hasDrift) {
    return null;
  }

  const options = profile?.options && typeof profile.options === 'object'
    ? Object.entries(profile.options).filter(([, v]) => v !== undefined && v !== null && v !== '')
    : [];
  const optionKeys = new Set(options.map(([k]) => k));
  const extraModel = !optionKeys.has('model') && (profile?.model || modelNote);
  const extraEffort = !optionKeys.has('effort') && (profile?.effort || effortNote);

  return (
    <dl className="role-profile-summary">
      {serviceId || connectorNote ? (
        <Row label="Connector" note={connectorNote}>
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
            : emptyConnectorLabel || 'None'}
        </Row>
      ) : null}
      {profile?.unitRef || unitNote ? (
        <Row label="Unit" note={unitNote}>
          {profile?.unitRef ? <code>{profile.unitRef}</code> : 'None'}
        </Row>
      ) : null}
      {(profile?.unitInputs && Object.keys(profile.unitInputs).length > 0) || unitInputsNote ? (
        <Row label="Unit inputs" note={unitInputsNote}>
          {Object.entries(profile?.unitInputs ?? {}).map(([k, v]) => `${k}: ${String(v)}`).join(', ') || 'None'}
        </Row>
      ) : null}
      {options.map(([key, val]) => {
        const optNote = key === 'model' ? modelNote : key === 'effort' ? effortNote : undefined;
        return (
          <Row key={key} label={optionLabel(key)} note={optNote}>
            {typeof val === 'boolean' ? (val ? 'Yes' : 'No') : String(val)}
          </Row>
        );
      })}
      {extraModel ? (
        personHeld ? (
          <div className="role-profile-summary-held">
            <Row label="Model" note={modelNote}>{profile?.model || 'Default'}</Row>
          </div>
        ) : (
          <Row label="Model" note={modelNote}>{profile?.model || 'Default'}</Row>
        )
      ) : null}
      {extraEffort ? (
        personHeld ? (
          <div className="role-profile-summary-held">
            <Row label="Effort" note={effortNote}>{profile?.effort || 'Default'}</Row>
          </div>
        ) : (
          <Row label="Effort" note={effortNote}>{profile?.effort || 'Default'}</Row>
        )
      ) : null}
      {personality ? <Row label="Personality">{personality}</Row> : null}
    </dl>
  );
}
