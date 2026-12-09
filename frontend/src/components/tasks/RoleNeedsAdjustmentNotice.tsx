/**
 * Card e8abb985 OL-2b / OL-2c (Connector option lifecycle, design v0.2 §4.4):
 * the inline "Needs adjustment" notice of a role.
 *
 * Two parts:
 *   - `RoleNeedsAdjustmentFieldNote`: the compact line UNDER THE AFFECTED FIELD
 *     (Connector, Unit, Unit inputs, Model, Effort) with its "Clear";
 *   - `RoleNeedsAdjustmentNotice`: the role-level part. With `fieldNotes` it
 *     renders only what belongs to the whole role ("Automatic runs are held
 *     until this is adjusted.", "Use the Project default"); without it (the
 *     role's editor) it lists every line at the top of the editor.
 *
 * It renders ONLY what the read gives this reader (§4.2):
 *   - C2 concealment: descriptor detail (labels, versions, dates) is shown only
 *     when the server sent the detailed projection, which it marks with
 *     `serviceId`. Without it the notice says that the role needs adjustment
 *     and whether runs are held, and nothing about the descriptor, even if an
 *     `items` list were present.
 *   - C3 unit inputs: the notice never prints a held value. It names a choice
 *     by the label the Connector declared, never by what a person typed.
 * It computes no drift of its own and reads no descriptor.
 */
import { Button } from '../Button';
import { formatDate } from '../../utils/dateFormat';
import type { ExecutionDriftClass, RoleNeedsAdjustment, RoleNeedsAdjustmentItem } from '../../types/task';
import type { BlueprintDraftNeedsAdjustment } from '../../types/blueprint';
import './RoleNeedsAdjustmentNotice.css';

const BLOCKING: ReadonlySet<ExecutionDriftClass> = new Set<ExecutionDriftClass>([
  'VERSION_RETIRED',
  'UNIT_WITHDRAWN',
  'CHOICE_WITHDRAWN',
  'CHOICE_UNAVAILABLE',
  'REQUIRED_MISSING',
]);

export const ESTIMATE_WITHDRAWN_TEXT = 'The estimated effort is no longer offered; the Connector will choose.';
export const RUNS_HELD_TEXT = 'Automatic runs are held until this is adjusted.';
export const CREATED_PARKED_TEXT = 'The Task was created parked: one of its roles holds a Connector choice that is no longer offered. Adjust it under Execution & Roles, then arm the Task.';
export const CONCEALED_NEEDS_ADJUSTMENT_TEXT = 'Needs adjustment: a Connector choice this role holds is no longer offered.';
export const NEEDS_ADJUSTMENT_BADGE_TEXT = 'Needs adjustment';

/** The fields a role's summary shows, under which a line is placed. */
export type DriftField = 'connector' | 'unit' | 'unitInputs' | 'model' | 'effort';

/** True when a create answer says the Task was created parked for adjustment (design §4.1 row 1). */
export function createdParkedForAdjustment(answer: unknown): boolean {
  const warnings = (answer as { warnings?: unknown } | null)?.warnings;
  return Array.isArray(warnings)
    && warnings.some((w) => Boolean(w) && typeof w === 'object' && (w as { code?: unknown }).code === 'ROLE_NEEDS_ADJUSTMENT');
}

/** "3 Dec 2026", through the product's one date formatter. */
export function formatRetiredDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return formatDate(iso) || null;
}

/** True when some class of this role holds its automatic runs (not a quiet notice). */
export function isBlockingDrift(drift: RoleNeedsAdjustment | undefined): boolean {
  return Boolean(drift && Array.isArray(drift.classes) && drift.classes.some((c) => BLOCKING.has(c)));
}

/** The summary field a drifted choice belongs under; anything without its own field sits under the Connector. */
export function driftFieldOf(item: RoleNeedsAdjustmentItem): DriftField {
  const address = typeof item.address === 'string' ? item.address : '';
  if (address.startsWith('model=')) return 'model';
  if (address.startsWith('effort=')) return 'effort';
  if (item.class === 'REQUIRED_MISSING') return 'connector';
  if (address.startsWith('unit:')) return 'unit';
  if (address.startsWith('unitInput:')) return 'unitInputs';
  return 'connector';
}

/** The words for one drifted choice (§4.4), from its declared label only (C3). */
export function itemText(item: RoleNeedsAdjustmentItem, currentVersion: number | undefined): string {
  const label = item.legacyLabel;
  const day = formatRetiredDay(item.retiredAt);
  const current = typeof currentVersion === 'number' ? ` v${currentVersion}` : ' the current version';
  switch (item.class) {
    case 'CHOICE_WITHDRAWN':
    case 'UNIT_WITHDRAWN': {
      const when = typeof item.retiredInVersion === 'number'
        ? ` in v${item.retiredInVersion}${day ? ` (${day})` : ''}`
        : day ? ` (${day})` : '';
      return `Needs adjustment: ${label} was withdrawn${when}. Pick a replacement.`;
    }
    case 'VERSION_RETIRED':
      return `Needs adjustment: the options version ${label} this role is pinned to was retired${day ? ` (${day})` : ''}. Pick current choices.`;
    case 'CHOICE_UNAVAILABLE':
      return `Needs adjustment: ${label} is not available with this role's other choices in${current}. Pick a replacement.`;
    case 'REQUIRED_MISSING':
      return `Needs adjustment:${current} requires ${label}. Pick a value.`;
    case 'NEVER_OFFERED':
      return `${label} is not offered by this Connector, so it is not sent to the run.`;
    case 'ESTIMATE_WITHDRAWN':
      return ESTIMATE_WITHDRAWN_TEXT;
    case 'PIN_BEHIND':
      return newerOptionsText(currentVersion);
    default:
      return CONCEALED_NEEDS_ADJUSTMENT_TEXT;
  }
}

/** §4.4: `PIN_BEHIND` shows a quiet "Newer options available (v9)". */
export function newerOptionsText(currentVersion: number | undefined): string {
  return `Newer options available${typeof currentVersion === 'number' ? ` (v${currentVersion})` : ''}.`;
}

/**
 * The words when no item line is shown: class names only. A reader without
 * read on the Connector (C2) never gets a version; the detailed projection
 * may add the current version to "Newer options available".
 */
export function concealedTexts(classes: readonly ExecutionDriftClass[], currentVersion?: number): string[] {
  const out: string[] = [];
  if (classes.some((c) => BLOCKING.has(c))) out.push(CONCEALED_NEEDS_ADJUSTMENT_TEXT);
  if (classes.includes('NEVER_OFFERED')) out.push('A choice this role holds is not offered by its Connector, so it is not sent to the run.');
  if (classes.includes('ESTIMATE_WITHDRAWN')) out.push(ESTIMATE_WITHDRAWN_TEXT);
  if (out.length === 0 && classes.includes('PIN_BEHIND')) out.push(newerOptionsText(currentVersion));
  return out;
}

interface Line {
  key: string;
  text: string;
  quiet: boolean;
  field: DriftField;
  item?: RoleNeedsAdjustmentItem;
}

/** Every line of a role's notice, each with the field it belongs under. */
export function driftLines(drift: RoleNeedsAdjustment | undefined): Line[] {
  if (!drift || !Array.isArray(drift.classes) || drift.classes.length === 0) return [];
  // C2: only the server's detailed projection (it carries serviceId) may show descriptor detail.
  const detailed = typeof drift.serviceId === 'string' && drift.serviceId.length > 0 && Array.isArray(drift.items);
  const lines: Line[] = [];
  if (detailed) {
    const seen = new Set<string>();
    for (const item of drift.items ?? []) {
      const text = itemText(item, drift.currentVersion);
      if (seen.has(text)) continue;
      seen.add(text);
      lines.push({ key: `${item.class}:${item.address}`, text, quiet: !BLOCKING.has(item.class), field: driftFieldOf(item), item });
    }
  }
  if (lines.length === 0) {
    for (const text of concealedTexts(drift.classes, detailed ? drift.currentVersion : undefined)) {
      lines.push({ key: text, text, quiet: text !== CONCEALED_NEEDS_ADJUSTMENT_TEXT, field: 'connector' });
    }
  }
  return lines;
}

/** The fields of a role that carry a line (so a summary can show a row it would otherwise omit). */
export function driftFieldsOf(drift: RoleNeedsAdjustment | undefined): Set<DriftField> {
  return new Set(driftLines(drift).map((line) => line.field));
}

function noticeName(roleLabel: string, blocking: boolean): string {
  // A quiet notice (newer options, a withdrawn estimate) does not need adjustment.
  return blocking ? `${roleLabel} needs adjustment` : `${roleLabel} options notice`;
}

interface ClearProps {
  /** Clears one drifted choice; offered only for items `canClear` accepts. */
  onClearItem?: (item: RoleNeedsAdjustmentItem) => void;
  canClear?: (item: RoleNeedsAdjustmentItem) => boolean;
  disabled?: boolean;
}

function LineList({ lines, onClearItem, canClear, disabled }: { lines: Line[] } & ClearProps) {
  return (
    <ul className="role-needs-adjustment-list">
      {lines.map((line) => (
        <li key={line.key} className={line.quiet ? 'role-needs-adjustment-quiet' : 'role-needs-adjustment-line'}>
          <span>{line.text}</span>
          {line.item && onClearItem && canClear?.(line.item) ? (
            <>
              {' '}
              <Button
                variant="secondary"
                size="compact"
                disabled={disabled}
                onClick={() => onClearItem(line.item as RoleNeedsAdjustmentItem)}
              >
                Clear
              </Button>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export interface RoleNeedsAdjustmentFieldNoteProps extends ClearProps {
  roleLabel: string;
  drift: RoleNeedsAdjustment | undefined;
  field: DriftField;
}

/** The compact line(s) under one affected field (§4.4). Renders nothing for an unaffected field. */
export function RoleNeedsAdjustmentFieldNote({ roleLabel, drift, field, onClearItem, canClear, disabled = false }: RoleNeedsAdjustmentFieldNoteProps) {
  const lines = driftLines(drift).filter((line) => line.field === field);
  if (lines.length === 0) return null;
  const blocking = lines.some((line) => !line.quiet);
  return (
    <div
      className={['role-needs-adjustment', 'role-needs-adjustment--field', blocking ? '' : 'role-needs-adjustment--quiet'].filter(Boolean).join(' ')}
      role="note"
      aria-label={noticeName(roleLabel, blocking)}
      data-drift-field={field}
      data-drift-detail={drift?.serviceId ? 'connector-reader' : 'concealed'}
    >
      <LineList lines={lines} onClearItem={onClearItem} canClear={canClear} disabled={disabled} />
    </div>
  );
}

export interface RoleNeedsAdjustmentNoticeProps extends ClearProps {
  /** Role label, for the accessible name ("Assignee", "Shepherd", "Verifier"). */
  roleLabel: string;
  drift: RoleNeedsAdjustment | undefined;
  /** The Task is armed (`autoStart`): say that its automatic runs are held. */
  armed?: boolean;
  /** The lines sit under their fields (`RoleNeedsAdjustmentFieldNote`); render only the role-level part. */
  fieldNotes?: boolean;
  /** "Use the Project default" (§4.4), where a usable default exists. */
  onUseDefault?: () => void;
  useDefaultLabel?: string;
}

export function RoleNeedsAdjustmentNotice({
  roleLabel,
  drift,
  armed = false,
  fieldNotes = false,
  onUseDefault,
  useDefaultLabel = 'Use the Project default',
  onClearItem,
  canClear,
  disabled = false,
}: RoleNeedsAdjustmentNoticeProps) {
  const lines = driftLines(drift);
  if (lines.length === 0 || !drift) return null;
  const blocking = isBlockingDrift(drift);
  const showHeld = armed && drift.blocksAutoRun === true;
  const showDefault = blocking && Boolean(onUseDefault);
  if (fieldNotes && !showHeld && !showDefault) return null;

  return (
    <div
      className={[
        'role-needs-adjustment',
        fieldNotes ? 'role-needs-adjustment--role' : '',
        blocking ? '' : 'role-needs-adjustment--quiet',
      ].filter(Boolean).join(' ')}
      role="group"
      aria-label={noticeName(roleLabel, blocking)}
      data-drift-detail={drift.serviceId ? 'connector-reader' : 'concealed'}
    >
      {fieldNotes ? null : <LineList lines={lines} onClearItem={onClearItem} canClear={canClear} disabled={disabled} />}
      {showHeld ? <p className="role-needs-adjustment-held">{RUNS_HELD_TEXT}</p> : null}
      {showDefault ? (
        <div className="role-needs-adjustment-actions">
          <Button variant="secondary" size="compact" disabled={disabled} onClick={onUseDefault}>
            {useDefaultLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** The small board-card badge (§4.4): the list flag only, nothing about which role or why (C2). */
export function NeedsAdjustmentBadge() {
  return (
    <span
      className="needs-adjustment-badge"
      title="A role holds a Connector choice that is no longer offered; automatic runs are held until a person adjusts it"
    >
      {NEEDS_ADJUSTMENT_BADGE_TEXT}
    </span>
  );
}

/**
 * The builder fields that render a line of their own (model, effort: always shown for a
 * role entry); every other choice, the unit included, is named under the Connector field,
 * which always renders, so no mark can be lost to a field the builder has not drawn.
 */
const BLUEPRINT_OWN_FIELD = /^(defaults\.model|thinking|roleProfiles\.(implementer|shepherd|verifier)\.(model|effort))$/;

/** The words for one Blueprint draft choice: a Blueprint has no pin, so it is "not in the current version" (§2.3). */
export function blueprintItemText(item: NonNullable<BlueprintDraftNeedsAdjustment['items']>[number], mark: BlueprintDraftNeedsAdjustment): string {
  const where = `${mark.connectorName ?? 'this Connector'}${typeof mark.currentVersion === 'number' ? ` v${mark.currentVersion}` : ''}`;
  if (item.class === 'REQUIRED_MISSING') return `Needs adjustment: ${where} requires ${item.legacyLabel}. Pick a value.`;
  if (item.class === 'CHOICE_UNAVAILABLE') return `Needs adjustment: ${item.legacyLabel} is not available with this role's other choices in ${where}. Pick a replacement.`;
  if (item.class === 'NEVER_OFFERED') return `${item.legacyLabel} is not offered by ${where}, so it would not be sent to the run.`;
  const day = formatRetiredDay(item.retiredAt);
  const when = typeof item.retiredInVersion === 'number' ? ` (withdrawn in v${item.retiredInVersion}${day ? `, ${day}` : ''})` : '';
  return `Needs adjustment: ${item.legacyLabel} is not in ${where}${when}. Pick a replacement.`;
}

export const BLUEPRINT_CHECKED_AT_SETUP_TEXT = 'Checked at setup: the Connector is chosen when the Blueprint is set up.';

/**
 * Card e8abb985 OL-2c: the Blueprint builder mark under a role entry's field
 * (design §4.4). Model and effort lines sit under their own field; every
 * other choice is named under the role's Connector field, which always
 * renders. Labels come only from the server's judgement, which already left
 * out any Connector this reader cannot read (C2) and every held value (C3).
 */
export function BlueprintDriftFieldNote({ marks, taskKey, field }: { marks: readonly BlueprintDraftNeedsAdjustment[] | undefined; taskKey: string | undefined; field: string }) {
  if (!marks || !taskKey) return null;
  const lines: Array<{ key: string; text: string; quiet: boolean }> = [];
  for (const mark of marks) {
    if (mark.taskKey !== taskKey) continue;
    if (mark.checkedAtSetup) {
      if (mark.field === field) lines.push({ key: `${mark.role}:setup`, text: BLUEPRINT_CHECKED_AT_SETUP_TEXT, quiet: true });
      continue;
    }
    for (const item of mark.items ?? []) {
      const home = BLUEPRINT_OWN_FIELD.test(item.field) ? item.field : mark.field;
      if (home !== field) continue;
      lines.push({ key: `${mark.role}:${item.class}:${item.address}`, text: blueprintItemText(item, mark), quiet: item.class === 'NEVER_OFFERED' || item.class === 'ESTIMATE_WITHDRAWN' });
    }
  }
  if (lines.length === 0) return null;
  const blocking = lines.some((line) => !line.quiet);
  return (
    <div
      className={['role-needs-adjustment', 'role-needs-adjustment--field', blocking ? '' : 'role-needs-adjustment--quiet'].filter(Boolean).join(' ')}
      role="note"
      aria-label={blocking ? 'Blueprint role entry needs adjustment' : 'Blueprint role entry notice'}
      data-drift-field={field}
    >
      <ul className="role-needs-adjustment-list">
        {lines.map((line) => (
          <li key={line.key} className={line.quiet ? 'role-needs-adjustment-quiet' : 'role-needs-adjustment-line'}>{line.text}</li>
        ))}
      </ul>
    </div>
  );
}
