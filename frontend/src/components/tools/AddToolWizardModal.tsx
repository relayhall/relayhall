import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import {
  TOOL_AREA_INFO,
  type ConnectorToolEntry,
  type ShareableTargetOption,
  type ToolArea,
  type UnitKind,
} from '../../types/tool';
import { createGuidedConnectorTool, fetchShareableTargets } from '../../services/tools';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { IdentityPicker } from '../principals/IdentityPicker';
import { StepUpDialog } from '../access/StepUpDialog';
import './AddToolWizardModal.css';

interface AddToolWizardModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (connector: ConnectorToolEntry) => void | Promise<void>;
}

function slugifyName(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export const AddToolWizardModal: React.FC<AddToolWizardModalProps> = ({
  open,
  onClose,
  onCreated,
}) => {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [area, setArea] = useState<ToolArea>('rest');
  const [deliveryMode, setDeliveryMode] = useState<'poll' | 'webhook'>('poll');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [visibilityTier, setVisibilityTier] = useState<'unrestricted' | 'assigned-only'>('unrestricted');
  const [ownerPrincipalId, setOwnerPrincipalId] = useState('');
  const [ownerOptions, setOwnerOptions] = useState<ShareableTargetOption[]>([]);
  const [includeUnit, setIncludeUnit] = useState(true);
  const [unitRef, setUnitRef] = useState('');
  const [unitTitle, setUnitTitle] = useState('');
  const [unitKind, setUnitKind] = useState<UnitKind>('workflow');
  const [unitSummary, setUnitSummary] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [awaitingStepUp, setAwaitingStepUp] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    fetchShareableTargets('', 100, controller.signal)
      .then((opts) => {
        setOwnerOptions(opts.filter((o) => o.subjectType === 'account'));
      })
      .catch(() => {
        setOwnerOptions([]);
      });
    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !awaitingStepUp && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, awaitingStepUp, busy, onClose]);

  if (!open) return null;

  const handleNameChange = (value: string) => {
    setName(value);
    if (!slugEdited) {
      setSlug(slugifyName(value));
    }
  };

  const validateBeforeStepUp = (): string | null => {
    if (!name.trim()) return 'Enter a human-readable tool name.';
    const cleanSlug = slug.trim();
    if (!/^[a-z][a-z0-9-]{1,62}[a-z0-9]$/.test(cleanSlug)) {
      return 'Slug must be 3-64 lowercase letters, digits, or hyphens and start with a letter.';
    }
    if (!description.trim()) return 'Enter a short description of what this Connector tool does.';
    if (deliveryMode === 'webhook' && !endpointUrl.trim()) {
      return 'Webhook delivery requires a public http(s) Connector endpoint URL.';
    }
    if (includeUnit) {
      if (!unitRef.trim()) return 'Enter a unit reference (e.g. deploy.web) or uncheck Initial capability unit.';
      if (!unitTitle.trim()) return 'Enter a human title for the initial capability unit.';
    }
    return null;
  };

  const handleBeginSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const validationError = validateBeforeStepUp();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setAwaitingStepUp(true);
  };

  const handleStepUpToken = async (stepUpToken: string) => {
    setAwaitingStepUp(false);
    setBusy(true);
    setError(null);
    try {
      const units = includeUnit
        ? [
            {
              unitRef: unitRef.trim(),
              kind: unitKind,
              title: unitTitle.trim(),
              ...(unitSummary.trim() ? { summary: unitSummary.trim() } : {}),
              area,
              roles: ['implementer' as const],
            },
          ]
        : [];
      const res = await createGuidedConnectorTool({
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim(),
        kind: 'connector',
        area,
        deliveryMode,
        ...(endpointUrl.trim() ? { endpointUrl: endpointUrl.trim() } : {}),
        ...(ownerPrincipalId.trim() ? { ownerPrincipalId: ownerPrincipalId.trim() } : {}),
        visibilityTier,
        units,
        stepUpToken,
      });
      await onCreated(res.connector);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add Connector tool.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="add-tool-backdrop" role="presentation" onClick={() => { if (!busy && !awaitingStepUp) onClose(); }}>
      <div
        className="add-tool-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-tool-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="add-tool-header">
          <div>
            <h2 id="add-tool-modal-title">Add external Connector tool</h2>
            <p className="add-tool-subtitle">
              RelayHall wraps external tools in a Connector so identity, outbound URL checks, and sharing stay governed.
              New tools arrive <strong>disabled</strong> and shared with <strong>nobody</strong> until you turn them on and choose people or groups.
            </p>
          </div>
          <IconButton icon={<X size={20} />} ariaLabel="Close add tool dialog" onClick={onClose} disabled={busy} />
        </div>

        <form className="add-tool-form" onSubmit={handleBeginSubmit} noValidate>
          <div className="add-tool-grid">
            <div className="add-tool-field">
              <label htmlFor="add-tool-name">Tool name</label>
              <input
                id="add-tool-name"
                type="text"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="e.g. Acme Deployment Connector"
                required
              />
            </div>
            <div className="add-tool-field">
              <label htmlFor="add-tool-slug">Technical slug</label>
              <input
                id="add-tool-slug"
                type="text"
                value={slug}
                onChange={(e) => {
                  setSlugEdited(true);
                  setSlug(e.target.value);
                }}
                placeholder="acme-deploy"
                required
              />
            </div>
          </div>

          <div className="add-tool-field">
            <label htmlFor="add-tool-description">What it does (plain language)</label>
            <textarea
              id="add-tool-description"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Explain what capability this Connector exposes to people and agents."
              required
            />
          </div>

          <div className="add-tool-grid">
            <div className="add-tool-field">
              <label htmlFor="add-tool-area">Area</label>
              <Select
                id="add-tool-area"
                aria-label="Area"
                value={area}
                onChange={(e) => setArea(e.target.value as ToolArea)}
              >
                {TOOL_AREA_INFO.map((entry) => (
                  <option key={entry.area} value={entry.area}>{entry.title}</option>
                ))}
              </Select>
            </div>
            <div className="add-tool-field">
              <label htmlFor="add-tool-delivery">Delivery mode</label>
              <Select
                id="add-tool-delivery"
                aria-label="Delivery mode"
                value={deliveryMode}
                onChange={(e) => setDeliveryMode(e.target.value as 'poll' | 'webhook')}
              >
                <option value="poll">Connector polls RelayHall (recommended)</option>
                <option value="webhook">RelayHall posts to Connector webhook</option>
              </Select>
            </div>
          </div>

          <div className="add-tool-grid">
            <div className="add-tool-field">
              <label htmlFor="add-tool-endpoint">
                Connector endpoint URL {deliveryMode === 'webhook' ? '(required)' : '(optional)'}
              </label>
              <input
                id="add-tool-endpoint"
                type="url"
                value={endpointUrl}
                onChange={(e) => setEndpointUrl(e.target.value)}
                placeholder="https://connector.example.com/relayhall"
              />
              <span className="add-tool-hint">
                Bare web URLs without a Connector are refused. Private, loopback, and metadata IPs are blocked.
              </span>
            </div>
            <div className="add-tool-field">
              <label htmlFor="add-tool-visibility">Service catalog visibility</label>
              <Select
                id="add-tool-visibility"
                aria-label="Service catalog visibility"
                value={visibilityTier}
                onChange={(e) => setVisibilityTier(e.target.value as 'unrestricted' | 'assigned-only')}
              >
                <option value="unrestricted">Unrestricted (governed by tool shares)</option>
                <option value="assigned-only">Assigned-only (hidden unless owner/assigned)</option>
              </Select>
            </div>
          </div>

          <div className="add-tool-field">
            <label htmlFor="add-tool-owner">Who owns it</label>
            <IdentityPicker
              id="add-tool-owner"
              aria-label="Who owns it"
              value={ownerPrincipalId}
              onChange={setOwnerPrincipalId}
              leadingOptions={[{ value: '', label: 'Me (current signed-in account)' }]}
              candidates={ownerOptions.map((opt) => ({
                id: opt.subjectId, kind: 'human', handle: opt.handle ?? opt.label, displayName: opt.label, status: 'active', parentPrincipalId: null,
              }))}
              labelFor={(opt) => opt.displayName ?? opt.handle}
            />
            <span className="add-tool-hint">
              Active human account responsible for this Connector and its sharing list.
            </span>
          </div>

          <div className="add-tool-unit-box">
            <label className="add-tool-checkbox">
              <input
                type="checkbox"
                checked={includeUnit}
                onChange={(e) => setIncludeUnit(e.target.checked)}
              />
              <span>Declare an initial capability unit now</span>
            </label>

            {includeUnit && (
              <div className="add-tool-grid">
                <div className="add-tool-field">
                  <label htmlFor="add-tool-unit-title">Unit title</label>
                  <input
                    id="add-tool-unit-title"
                    type="text"
                    value={unitTitle}
                    onChange={(e) => setUnitTitle(e.target.value)}
                    placeholder="e.g. Deploy Staging Environment"
                  />
                </div>
                <div className="add-tool-field">
                  <label htmlFor="add-tool-unit-ref">Unit reference</label>
                  <input
                    id="add-tool-unit-ref"
                    type="text"
                    value={unitRef}
                    onChange={(e) => setUnitRef(e.target.value)}
                    placeholder="e.g. deploy.staging"
                  />
                </div>
                <div className="add-tool-field">
                  <label htmlFor="add-tool-unit-kind">Unit kind</label>
                  <Select
                    id="add-tool-unit-kind"
                    aria-label="Unit kind"
                    value={unitKind}
                    onChange={(e) => setUnitKind(e.target.value as UnitKind)}
                  >
                    <option value="workflow">Workflow</option>
                    <option value="template">Template</option>
                    <option value="flow">Flow</option>
                    <option value="graph">Graph</option>
                    <option value="agent">Agent</option>
                  </Select>
                </div>
                <div className="add-tool-field">
                  <label htmlFor="add-tool-unit-summary">1-line unit summary</label>
                  <input
                    id="add-tool-unit-summary"
                    type="text"
                    maxLength={140}
                    value={unitSummary}
                    onChange={(e) => setUnitSummary(e.target.value)}
                    placeholder="Short plain-language summary (max 140 chars)"
                  />
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="add-tool-error" role="alert">
              {error}
            </div>
          )}

          <div className="add-tool-actions">
            <Button variant="secondary" type="button" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? 'Creating Connector…' : 'Create Connector (disabled)'}
            </Button>
          </div>
        </form>

        {awaitingStepUp && (
          <StepUpDialog
            action="tool.connector.create"
            targetId="connector-create"
            description={`Register new Connector tool "${name.trim()}" (arrives disabled and restricted to nobody)`}
            onToken={(token) => { void handleStepUpToken(token); }}
            onCancel={() => setAwaitingStepUp(false)}
          />
        )}
      </div>
    </div>
  );
};
