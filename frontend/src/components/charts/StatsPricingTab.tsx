import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import {
  addPricingVersion,
  createPricingEntry,
  fetchPricingCatalogue,
  fetchPricingRecalculations,
  formatAmount,
  previewPricingChange,
  recalculateHistoricalPricing,
  updateBillingSettings,
  type FxConversionMode,
  type PriceScopeKind,
} from '../../utils/telemetryProjection';
import { formatDateTime } from '../../utils/dateFormat';
import { ScrollTable } from '../ui/ScrollTable';

export const StatsPricingTab: React.FC = () => {
  const baseId = useId();
  const queryClient = useQueryClient();

  const catalogueQuery = useQuery({
    queryKey: ['stats-pricing-catalogue'],
    queryFn: () => fetchPricingCatalogue(false),
  });

  const canManage = Boolean(catalogueQuery.data?.canManagePricing);

  const recalcsQuery = useQuery({
    queryKey: ['stats-pricing-recalculations'],
    queryFn: () => fetchPricingRecalculations(),
    enabled: canManage,
  });

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Billing settings state
  const [tzInput, setTzInput] = useState('');
  const [currencyInput, setCurrencyInput] = useState('');
  const [fxModeInput, setFxModeInput] = useState<FxConversionMode>('separate');

  // New Entry + Version state
  const [scopeKind, setScopeKind] = useState<PriceScopeKind>('organization');
  const [scopeId, setScopeId] = useState('default');
  const [provider, setProvider] = useState('');
  const [api, setApi] = useState('*');
  const [modelPattern, setModelPattern] = useState('');
  const [modelVersion, setModelVersion] = useState('');
  const [isCustomOrLocal, setIsCustomOrLocal] = useState(false);
  const [effectiveFrom, setEffectiveFrom] = useState('2026-12-01T00:00:00Z');
  const [currency, setCurrency] = useState('USD');
  const [inputRate, setInputRate] = useState('3.00');
  const [cachedReadRate, setCachedReadRate] = useState('0.50');
  const [outputRate, setOutputRate] = useState('9.00');
  const [cachedInInput, setCachedInInput] = useState(true);
  const [discountPercent, setDiscountPercent] = useState('0');
  const [provenanceSource, setProvenanceSource] = useState('manual-contract');

  // Add Version to Existing Entry state
  const [selectedEntryId, setSelectedEntryId] = useState('');
  const [verEffectiveFrom, setVerEffectiveFrom] = useState('2026-12-01T00:00:00Z');
  const [verInputRate, setVerInputRate] = useState('3.00');
  const [verCachedReadRate, setVerCachedReadRate] = useState('0.50');
  const [verOutputRate, setVerOutputRate] = useState('9.00');
  const [verClosePrior, setVerClosePrior] = useState(true);
  const [previewResult, setPreviewResult] = useState<Awaited<ReturnType<typeof previewPricingChange>>['preview'] | null>(null);

  // Audited Recalculation state
  const [recalcReason, setRecalcReason] = useState('');
  const [recalcFrom, setRecalcFrom] = useState('');
  const [recalcTo, setRecalcTo] = useState('');

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['stats-pricing-catalogue'] });
    await queryClient.invalidateQueries({ queryKey: ['stats-pricing-recalculations'] });
    await queryClient.invalidateQueries({ queryKey: ['stats-usage-cost'] });
  };

  const settingsMutation = useMutation({
    mutationFn: () =>
      updateBillingSettings({
        billingTimezone: tzInput.trim() || catalogueQuery.data?.settings.billingTimezone || 'UTC',
        defaultCurrency: (currencyInput.trim() || catalogueQuery.data?.settings.defaultCurrency || 'USD').toUpperCase(),
        fxConversionMode: fxModeInput,
      }),
    onSuccess: async (res) => {
      setErrorMessage(null);
      setStatusMessage(`Updated billing settings (${res.settings.billingTimezone}, ${res.settings.defaultCurrency}).`);
      await invalidate();
    },
    onError: (err: Error) => {
      setStatusMessage(null);
      setErrorMessage(err.message);
    },
  });

  const createEntryMutation = useMutation({
    mutationFn: () =>
      createPricingEntry({
        scopeKind,
        scopeId: scopeKind === 'group' ? scopeId : 'default',
        provider,
        api,
        modelPattern,
        modelVersion,
        isCustomOrLocal,
        provenanceSource,
        initialVersion: {
          effectiveFrom,
          currency,
          perUnitTokens: 1_000_000,
          inputRate,
          cachedReadRate: cachedReadRate.trim() || null,
          outputRate,
          cachedReadsIncludedInInput: cachedInInput,
          discountPercent,
        },
      }),
    onSuccess: async (res) => {
      setErrorMessage(null);
      setStatusMessage(`Created price entry ${res.entry.provider}/${res.entry.modelPattern} (v${res.version.versionNumber}).`);
      await invalidate();
    },
    onError: (err: Error) => {
      setStatusMessage(null);
      setErrorMessage(err.message);
    },
  });

  const addVersionMutation = useMutation({
    mutationFn: () =>
      addPricingVersion(selectedEntryId, {
        effectiveFrom: verEffectiveFrom,
        currency: 'USD',
        perUnitTokens: 1_000_000,
        inputRate: verInputRate,
        cachedReadRate: verCachedReadRate.trim() || null,
        outputRate: verOutputRate,
        cachedReadsIncludedInInput: cachedInInput,
        closePriorOpenVersion: verClosePrior,
      }),
    onSuccess: async (res) => {
      setErrorMessage(null);
      setPreviewResult(null);
      setStatusMessage(`Recorded immutable rate version v${res.version.versionNumber} effective ${res.version.effectiveFrom}.`);
      await invalidate();
    },
    onError: (err: Error) => {
      setStatusMessage(null);
      setErrorMessage(err.message);
    },
  });

  const previewMutation = useMutation({
    mutationFn: () =>
      previewPricingChange({
        entryId: selectedEntryId,
        version: {
          effectiveFrom: verEffectiveFrom,
          currency: 'USD',
          perUnitTokens: 1_000_000,
          inputRate: verInputRate,
          cachedReadRate: verCachedReadRate.trim() || null,
          outputRate: verOutputRate,
          cachedReadsIncludedInInput: cachedInInput,
          closePriorOpenVersion: verClosePrior,
        },
      }),
    onSuccess: (res) => {
      setErrorMessage(null);
      setPreviewResult(res.preview);
    },
    onError: (err: Error) => {
      setErrorMessage(err.message);
    },
  });

  const recalcMutation = useMutation({
    mutationFn: () =>
      recalculateHistoricalPricing({
        reason: recalcReason,
        from: recalcFrom.trim() || null,
        to: recalcTo.trim() || null,
      }),
    onSuccess: async (res) => {
      setErrorMessage(null);
      setRecalcReason('');
      setStatusMessage(
        `Recalculation ${res.run.id}: evaluated ${res.run.eventsEvaluated}, updated ${res.run.eventsRepriced} (${res.run.eventsUnpriced} unpriced). Prior estimates preserved.`,
      );
      await invalidate();
    },
    onError: (err: Error) => {
      setStatusMessage(null);
      setErrorMessage(err.message);
    },
  });

  const data = catalogueQuery.data;

  return (
    <div className="stats-pricing-tab">
      {statusMessage && (
        <div className="telemetry-note" role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="telemetry-error" role="alert">
          <AlertTriangle size={20} aria-hidden="true" />
          <div>
            <strong>Pricing action failed.</strong>
            <p>{errorMessage}</p>
          </div>
        </div>
      )}

      {catalogueQuery.isPending && (
        <p className="telemetry-status" role="status" aria-live="polite">
          Loading model price catalogue…
        </p>
      )}

      {data && (
        <>
          <section className="telemetry-section" aria-label="Organization billing configuration">
            <h2>Organization Billing Timezone &amp; Currency Policy</h2>
            <p className="telemetry-note">
              Active timezone: <strong>{data.settings.billingTimezone}</strong> · Default currency:{' '}
              <strong>{data.settings.defaultCurrency}</strong> · Multi-currency mode:{' '}
              <strong>{data.settings.fxConversionMode}</strong> (currencies are never silently summed).
            </p>
            {canManage && (
              <div className="stats-page-controls" style={{ marginTop: 'var(--space-3)' }}>
                <label className="telemetry-filter-field" htmlFor={`${baseId}-tz`}>
                  <span>Billing timezone (IANA)</span>
                  <input
                    id={`${baseId}-tz`}
                    type="text"
                    placeholder={data.settings.billingTimezone}
                    value={tzInput}
                    onChange={(e) => setTzInput(e.target.value)}
                  />
                </label>
                <label className="telemetry-filter-field" htmlFor={`${baseId}-cur`}>
                  <span>Default currency</span>
                  <input
                    id={`${baseId}-cur`}
                    type="text"
                    placeholder={data.settings.defaultCurrency}
                    value={currencyInput}
                    onChange={(e) => setCurrencyInput(e.target.value)}
                  />
                </label>
                <label className="telemetry-filter-field" htmlFor={`${baseId}-fx-mode`}>
                  <span>FX handling</span>
                  <select
                    id={`${baseId}-fx-mode`}
                    value={fxModeInput}
                    onChange={(e) => setFxModeInput(e.target.value as FxConversionMode)}
                  >
                    <option value="separate">Separate currencies (no FX mixing)</option>
                    <option value="explicit_dated_fx">Explicit dated FX conversion</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-primary stats-action-btn"
                  disabled={settingsMutation.isPending}
                  onClick={() => settingsMutation.mutate()}
                >
                  Save billing settings
                </button>
              </div>
            )}
          </section>

          <section className="telemetry-section" aria-label="Model price catalogue">
            <h2>Model Price Catalogue &amp; Effective Versions</h2>
            <ScrollTable label="Model price catalogue table">
              <table className="telemetry-table">
                <thead>
                  <tr>
                    <th scope="col">Scope</th>
                    <th scope="col">Provider / API</th>
                    <th scope="col">Model / Version</th>
                    <th scope="col">Provenance &amp; Source Date</th>
                    <th scope="col">Version Window (UTC)</th>
                    <th scope="col">Rates (per 1M / Fixed / Time)</th>
                    <th scope="col" className="telemetry-numeric">Discount</th>
                    <th scope="col">Recorded</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.flatMap((entry) =>
                    entry.versions.length === 0
                      ? [
                          <tr key={entry.id}>
                            <td>{entry.scopeKind}</td>
                            <td>
                              {entry.provider} / {entry.api}
                            </td>
                            <td>
                              {entry.modelPattern} {entry.modelVersion}
                            </td>
                            <td>{entry.provenanceSource ?? '—'}</td>
                            <td colSpan={4}>No active versions</td>
                          </tr>,
                        ]
                      : entry.versions.map((v) => (
                          <tr key={v.id}>
                            <td>
                              {entry.scopeKind}
                              {entry.isCustomOrLocal ? ' (custom/local)' : ''}
                            </td>
                            <td>
                              {entry.provider} · {entry.api}
                            </td>
                            <td>
                              {entry.modelPattern}
                              {entry.modelVersion ? ` (${entry.modelVersion})` : ''}
                            </td>
                            <td>
                              {entry.provenanceSource ?? '—'}
                              {entry.sourceDate ? ` (${entry.sourceDate})` : ''}
                            </td>
                            <td className="telemetry-mono">
                              {v.effectiveFrom} → {v.effectiveTo ?? 'open'}
                            </td>
                            <td>
                              {v.currency} in {formatAmount(v.inputRate)}
                              {v.cachedReadRate ? `, cacheR ${formatAmount(v.cachedReadRate)}` : ''}
                              {v.cachedWriteRate ? `, cacheW ${formatAmount(v.cachedWriteRate)}` : ''}
                              {`, out ${formatAmount(v.outputRate)}`}
                              {v.cachedReadsIncludedInInput ? ' [cache in input]' : ' [additive cache]'}
                            </td>
                            <td className="telemetry-numeric">{formatAmount(v.discountPercent)}%</td>
                            <td>
                              {v.recordedByHandle ?? 'seed'} · {formatDateTime(v.recordedAt)}
                            </td>
                          </tr>
                        )),
                  )}
                </tbody>
              </table>
            </ScrollTable>
          </section>

          {canManage && (
            <>
              <section className="telemetry-section" aria-label="Create model price entry">
                <h2>Add Price Entry (Reference, Org Override, Group Override, or Custom/Local)</h2>
                <div className="stats-page-controls">
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-scope-kind`}>
                    <span>Scope kind</span>
                    <select
                      id={`${baseId}-scope-kind`}
                      value={scopeKind}
                      onChange={(e) => setScopeKind(e.target.value as PriceScopeKind)}
                    >
                      <option value="organization">Organization override</option>
                      <option value="group">Group override</option>
                      <option value="reference">Reference</option>
                    </select>
                  </label>
                  {scopeKind === 'group' && (
                    <label className="telemetry-filter-field" htmlFor={`${baseId}-scope-id`}>
                      <span>Group UUID</span>
                      <input
                        id={`${baseId}-scope-id`}
                        type="text"
                        value={scopeId}
                        onChange={(e) => setScopeId(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-provider`}>
                    <span>Provider</span>
                    <input
                      id={`${baseId}-entry-provider`}
                      type="text"
                      placeholder="openai"
                      value={provider}
                      onChange={(e) => setProvider(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-api`}>
                    <span>API</span>
                    <input
                      id={`${baseId}-entry-api`}
                      type="text"
                      value={api}
                      onChange={(e) => setApi(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-model`}>
                    <span>Model</span>
                    <input
                      id={`${baseId}-entry-model`}
                      type="text"
                      placeholder="gpt-5"
                      value={modelPattern}
                      onChange={(e) => setModelPattern(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-ver`}>
                    <span>Model version</span>
                    <input
                      id={`${baseId}-entry-ver`}
                      type="text"
                      value={modelVersion}
                      onChange={(e) => setModelVersion(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-eff`}>
                    <span>Effective from (UTC ISO)</span>
                    <input
                      id={`${baseId}-entry-eff`}
                      type="text"
                      value={effectiveFrom}
                      onChange={(e) => setEffectiveFrom(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-cur`}>
                    <span>Currency</span>
                    <input
                      id={`${baseId}-entry-cur`}
                      type="text"
                      value={currency}
                      onChange={(e) => setCurrency(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-in`}>
                    <span>Input rate / 1M</span>
                    <input
                      id={`${baseId}-entry-in`}
                      type="text"
                      value={inputRate}
                      onChange={(e) => setInputRate(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-cr`}>
                    <span>Cached read / 1M</span>
                    <input
                      id={`${baseId}-entry-cr`}
                      type="text"
                      value={cachedReadRate}
                      onChange={(e) => setCachedReadRate(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-out`}>
                    <span>Output rate / 1M</span>
                    <input
                      id={`${baseId}-entry-out`}
                      type="text"
                      value={outputRate}
                      onChange={(e) => setOutputRate(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-disc`}>
                    <span>Discount %</span>
                    <input
                      id={`${baseId}-entry-disc`}
                      type="text"
                      value={discountPercent}
                      onChange={(e) => setDiscountPercent(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-entry-prov`}>
                    <span>Provenance</span>
                    <input
                      id={`${baseId}-entry-prov`}
                      type="text"
                      value={provenanceSource}
                      onChange={(e) => setProvenanceSource(e.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={cachedInInput}
                      onChange={(e) => setCachedInInput(e.target.checked)}
                    />{' '}
                    Cached reads included in input
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={isCustomOrLocal}
                      onChange={(e) => setIsCustomOrLocal(e.target.checked)}
                    />{' '}
                    Custom / local model
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary stats-action-btn"
                    disabled={createEntryMutation.isPending || !provider.trim() || !modelPattern.trim()}
                    onClick={() => createEntryMutation.mutate()}
                  >
                    Create price entry
                  </button>
                </div>
              </section>

              <section className="telemetry-section" aria-label="Schedule version change and preview">
                <h2>Add Effective-Dated Rate Version &amp; Preview Impact</h2>
                <div className="stats-page-controls">
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-ver-entry`}>
                    <span>Catalogue entry</span>
                    <select
                      id={`${baseId}-ver-entry`}
                      value={selectedEntryId}
                      onChange={(e) => setSelectedEntryId(e.target.value)}
                    >
                      <option value="">Select entry…</option>
                      {data.entries.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.scopeKind} · {entry.provider}/{entry.api}/{entry.modelPattern}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-ver-from`}>
                    <span>New effective from (UTC)</span>
                    <input
                      id={`${baseId}-ver-from`}
                      type="text"
                      value={verEffectiveFrom}
                      onChange={(e) => setVerEffectiveFrom(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-ver-in`}>
                    <span>Input rate</span>
                    <input
                      id={`${baseId}-ver-in`}
                      type="text"
                      value={verInputRate}
                      onChange={(e) => setVerInputRate(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-ver-cr`}>
                    <span>Cached read rate</span>
                    <input
                      id={`${baseId}-ver-cr`}
                      type="text"
                      value={verCachedReadRate}
                      onChange={(e) => setVerCachedReadRate(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-ver-out`}>
                    <span>Output rate</span>
                    <input
                      id={`${baseId}-ver-out`}
                      type="text"
                      value={verOutputRate}
                      onChange={(e) => setVerOutputRate(e.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={verClosePrior}
                      onChange={(e) => setVerClosePrior(e.target.checked)}
                    />{' '}
                    Close prior open-ended version cleanly at new start
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary stats-action-btn"
                    disabled={!selectedEntryId || previewMutation.isPending}
                    onClick={() => previewMutation.mutate()}
                  >
                    Preview impact
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary stats-action-btn"
                    disabled={!selectedEntryId || addVersionMutation.isPending}
                    onClick={() => addVersionMutation.mutate()}
                  >
                    Save version
                  </button>
                </div>

                {previewResult && (
                  <p className="telemetry-note" role="status" aria-live="polite" style={{ marginTop: 'var(--space-3)' }}>
                    <strong>Preview (no writes):</strong> evaluated {previewResult.evaluatedEvents} events,{' '}
                    {previewResult.changedEvents} changed, {previewResult.newlyPricedEvents} newly priced. Current:{' '}
                    {JSON.stringify(previewResult.currentTotalsByCurrency)} → Proposed:{' '}
                    {JSON.stringify(previewResult.proposedTotalsByCurrency)}.
                  </p>
                )}
              </section>

              <section className="telemetry-section" aria-label="Audited historical recalculation">
                <h2>Audited Historical Recalculation (Preserves Prior Estimates)</h2>
                <div className="stats-page-controls">
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-recalc-reason`}>
                    <span>Audit reason (required)</span>
                    <input
                      id={`${baseId}-recalc-reason`}
                      type="text"
                      placeholder="e.g. Backdated enterprise discount addendum #42"
                      value={recalcReason}
                      onChange={(e) => setRecalcReason(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-recalc-from`}>
                    <span>Window start (optional ISO)</span>
                    <input
                      id={`${baseId}-recalc-from`}
                      type="text"
                      value={recalcFrom}
                      onChange={(e) => setRecalcFrom(e.target.value)}
                    />
                  </label>
                  <label className="telemetry-filter-field" htmlFor={`${baseId}-recalc-to`}>
                    <span>Window end (optional ISO)</span>
                    <input
                      id={`${baseId}-recalc-to`}
                      type="text"
                      value={recalcTo}
                      onChange={(e) => setRecalcTo(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary stats-action-btn"
                    disabled={recalcMutation.isPending || !recalcReason.trim()}
                    onClick={() => recalcMutation.mutate()}
                  >
                    Run audited recalculation
                  </button>
                </div>

                {recalcsQuery.data && recalcsQuery.data.runs.length > 0 && (
                  <ScrollTable label="Recalculation audit runs table">
                    <table className="telemetry-table">
                      <thead>
                        <tr>
                          <th scope="col">Run Time</th>
                          <th scope="col">Requested By</th>
                          <th scope="col">Reason</th>
                          <th scope="col" className="telemetry-numeric">Evaluated / Repriced / Unpriced</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recalcsQuery.data.runs.map((run) => (
                          <tr key={run.id}>
                            <td>{formatDateTime(run.createdAt)}</td>
                            <td>{run.requestedByHandle}</td>
                            <td>{run.reason}</td>
                            <td className="telemetry-numeric">
                              {run.eventsEvaluated} / {run.eventsRepriced} / {run.eventsUnpriced}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollTable>
                )}
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
};
