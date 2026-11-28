import { useId } from 'react';
import type { BlueprintDocument, BlueprintValue } from '../../types/blueprint';
import { Select } from '../ui/Select';
import {
  canMarkBlueprintField,
  getFieldMarkState,
  setFieldMark,
  updateParameterMetadata,
  type BlueprintMark,
  type BlueprintPath,
  type BlueprintReferenceCatalog,
  type FieldMarkContext,
} from './blueprintMarks';
import './FieldMarkAdornment.css';

export interface FieldMarkAdornmentProps {
  document: BlueprintDocument;
  path: BlueprintPath;
  fieldLabel: string;
  onChangeDocument: (next: BlueprintDocument) => void;
  context?: FieldMarkContext;
  referenceCatalog?: BlueprintReferenceCatalog;
  readOnly?: boolean;
  fallbackValue?: unknown;
}

export function FieldMarkAdornment({
  document,
  path,
  fieldLabel,
  onChangeDocument,
  context,
  referenceCatalog,
  readOnly = false,
  fallbackValue,
}: FieldMarkAdornmentProps) {
  const selectId = useId();
  const capability = canMarkBlueprintField(path, {
    ...context,
    targetMode: context?.targetMode ?? document.target?.mode,
  });
  const state = getFieldMarkState(document, path);
  const param = state.parameter;
  const isDisabled = readOnly || !capability.allowed;
  const isRefParam = Boolean(param?.type.endsWith('-ref'));

  return (
    <div className="field-mark-adornment" data-mark={state.mark}>
      <div className="field-mark-row">
        <label className="field-mark-label" htmlFor={selectId}>
          Mark
        </label>
        <Select
          id={selectId}
          aria-label={`${fieldLabel} mark`}
          value={state.mark}
          disabled={isDisabled}
          onChange={event => {
            const nextMark = event.target.value as BlueprintMark;
            onChangeDocument(
              setFieldMark(document, path, nextMark, {
                ...context,
                targetMode: context?.targetMode ?? document.target?.mode,
                label: fieldLabel,
                fallbackValue,
                referenceCatalog,
              }),
            );
          }}
        >
          {capability.fixedAllowed !== false ? <option value="fixed">Fixed</option> : null}
          <option value="can-change">Can change</option>
          <option value="must-fill">Must fill</option>
        </Select>
        {state.mark !== 'fixed' && state.parameterKey ? (
          <code className="field-mark-key">{`{{${state.parameterKey}}}`}</code>
        ) : null}
      </div>

      {capability.reason ? (
        <p className="field-mark-reason">{capability.reason}</p>
      ) : null}

      {state.mark !== 'fixed' && param ? (
        <div className="field-mark-meta">
          {state.mark === 'can-change' && !isRefParam ? (
            <label className="field-mark-meta-field">
              <span className="field-mark-meta-caption">
                Default: {param.default == null || param.default === '' ? '(empty)' : String(param.default)}
              </span>
              {param.type === 'enum' && param.constraints?.enum?.length ? (
                <Select
                  aria-label={`${fieldLabel} default`}
                  value={String(param.default ?? '')}
                  disabled={readOnly}
                  onChange={event =>
                    onChangeDocument(
                      updateParameterMetadata(
                        document,
                        param.key,
                        { default: event.target.value },
                        capability,
                      ),
                    )
                  }
                >
                  {param.constraints.enum.map(choice => (
                    <option key={choice} value={choice}>{choice}</option>
                  ))}
                </Select>
              ) : param.type === 'boolean' ? (
                <Select
                  aria-label={`${fieldLabel} default`}
                  value={param.default === true ? 'true' : 'false'}
                  disabled={readOnly}
                  onChange={event =>
                    onChangeDocument(
                      updateParameterMetadata(
                        document,
                        param.key,
                        { default: event.target.value === 'true' },
                        capability,
                      ),
                    )
                  }
                >
                  <option value="false">No</option>
                  <option value="true">Yes</option>
                </Select>
              ) : (
                <input
                  aria-label={`${fieldLabel} default`}
                  type={param.type === 'integer' ? 'number' : param.type === 'date' ? 'date' : 'text'}
                  min={param.constraints?.min ?? undefined}
                  max={param.constraints?.max ?? undefined}
                  value={param.default == null ? '' : String(param.default)}
                  disabled={readOnly}
                  onChange={event => {
                    const raw = event.target.value;
                    const val: BlueprintValue =
                      param.type === 'integer'
                        ? (raw === '' ? null : Number(raw))
                        : raw;
                    onChangeDocument(
                      updateParameterMetadata(
                        document,
                        param.key,
                        { default: val },
                        capability,
                      ),
                    );
                  }}
                />
              )}
            </label>
          ) : null}

          <label className="field-mark-meta-field">
            <span className="field-mark-meta-caption">Prompt label</span>
            <input
              aria-label={`${fieldLabel} parameter label`}
              value={param.label}
              disabled={readOnly}
              onChange={event =>
                onChangeDocument(
                  updateParameterMetadata(document, param.key, { label: event.target.value }, capability),
                )
              }
            />
          </label>

          <label className="field-mark-meta-field">
            <span className="field-mark-meta-caption">Help text</span>
            <input
              aria-label={`${fieldLabel} parameter help`}
              value={param.help ?? ''}
              placeholder="Optional guidance for users"
              disabled={readOnly}
              onChange={event =>
                onChangeDocument(
                  updateParameterMetadata(document, param.key, { help: event.target.value }, capability),
                )
              }
            />
          </label>
        </div>
      ) : null}
    </div>
  );
}
