import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import {
  clearCustomCss,
  clearCustomJs,
  loadAdvancedAssetText,
  saveCustomCss,
  saveCustomJs,
  type AppearanceView,
} from '../../services/appearance';
import { StepUpDialog } from '../access/StepUpDialog';

interface AppearanceAdvancedTabProps {
  appearance: AppearanceView;
  safeAppearanceActive: boolean;
  onUpdated: () => Promise<void>;
  onError: (msg: string | null) => void;
  onStatus: (msg: string) => void;
}

function useAdvancedAssetText(url: string | null, onError: (message: string | null) => void) {
  const [draft, setDraft] = useState<{ url: string | null; text: string | null } | null>(null);
  const fileRead = useRef(0);
  useLayoutEffect(() => {
    // A selection belongs to the revision that was active when it started.
    return () => { fileRead.current += 1; };
  }, [url]);
  useEffect(() => {
    if (!url) return;
    let current = true;
    void loadAdvancedAssetText(url).then(
      (text) => { if (current) setDraft({ url, text }); },
      () => { if (current) setDraft({ url, text: null }); },
    );
    return () => { current = false; };
  }, [url]);

  const matching = draft?.url === url ? draft : null;
  return {
    text: matching?.text ?? '',
    loading: url !== null && matching === null,
    failed: url !== null && matching?.text === null,
    update: (text: string) => {
      fileRead.current += 1;
      setDraft({ url, text });
    },
    async loadFile(file?: File) {
      if (!file) return;
      const request = ++fileRead.current;
      if (file.size > 64 * 1024) {
        onError('Custom appearance files must be 64 KB or smaller.');
        return;
      }
      try {
        const text = await file.text();
        if (fileRead.current !== request) return;
        setDraft({ url, text });
        onError(null);
      } catch {
        if (fileRead.current === request) onError('Could not read the selected appearance file.');
      }
    },
  };
}

export const AppearanceAdvancedTab: React.FC<AppearanceAdvancedTabProps> = ({
  appearance,
  safeAppearanceActive,
  onUpdated,
  onError,
  onStatus,
}) => {
  const [includeLogin, setIncludeLogin] = useState(Boolean(appearance.effective.customJsOnLogin));
  const [pendingStepUp, setPendingStepUp] = useState<'css-save' | 'css-clear' | 'js-save' | null>(null);
  const [busy, setBusy] = useState(false);

  const customCssAsset = appearance.assets['custom-css'];
  const customJsAsset = appearance.assets['custom-js'];
  const customJsHostEnabled = appearance.customJsHostEnabled === true;
  const css = useAdvancedAssetText(customCssAsset?.url ?? null, onError);
  const js = useAdvancedAssetText(customJsHostEnabled ? customJsAsset?.url ?? null : null, onError);
  const cssDisabled = busy || css.loading || css.failed;
  const jsDisabled = busy || js.loading || js.failed;

  const submitWithStepUp = async (token: string) => {
    const kind = pendingStepUp;
    setPendingStepUp(null);
    if (!kind || busy) return;
    if ((kind === 'css-save' && cssDisabled) || (kind === 'js-save' && jsDisabled)) return;
    setBusy(true);
    onError(null);
    try {
      if (kind === 'css-save') {
        await saveCustomCss({ cssText: css.text, stepUpToken: token });
        onStatus('Saved sanitized Custom CSS as a new version.');
      } else if (kind === 'css-clear') {
        await clearCustomCss({ stepUpToken: token });
        onStatus('Cleared Custom CSS.');
      } else {
        await saveCustomJs({ jsText: js.text, includeLogin, stepUpToken: token });
        onStatus('Saved Custom JS as a new version.');
      }
      await onUpdated();
    } catch (err) {
      onError(
        err instanceof Error
          ? err.message
          : kind === 'css-clear'
            ? 'Could not clear Custom CSS'
            : 'Could not save advanced asset',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleClearJs = async () => {
    setBusy(true);
    onError(null);
    try {
      await clearCustomJs();
      onStatus('Disabled Custom JS.');
      await onUpdated();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not clear advanced asset');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="appearance-advanced-stack">
      <section className="appearance-card appearance-safe-banner" aria-labelledby="appearance-safe-mode-heading">
        <div className="appearance-section-head">
          <h2 id="appearance-safe-mode-heading">Emergency safe recovery</h2>
          <span className={`appearance-wcag-badge ${safeAppearanceActive ? 'appearance-wcag-badge--fail' : 'appearance-wcag-badge--pass'}`}>
            {safeAppearanceActive ? 'Safe mode active (?safeAppearance=1)' : 'Normal runtime'}
          </span>
        </div>
        <p className="appearance-card-note">
          Bookmark <code className="appearance-mono">/dashboard/admin/appearance?safeAppearance=1</code> to bypass custom CSS and custom JS on load if a stylesheet or script ever obscures controls.
        </p>
      </section>

      <section className="appearance-card" aria-labelledby="appearance-custom-css-heading">
        <div className="appearance-section-head">
          <h2 id="appearance-custom-css-heading">Custom CSS (sanitized, 64 KB max)</h2>
          <span className="appearance-hint">
            {customCssAsset ? `Active sha256:${customCssAsset.sha256.slice(0, 12)}` : 'Not configured'}
          </span>
        </div>
        <p className="appearance-card-note">
          Strict allowlist: forbids @import, @namespace, expression(), HTML tags, and external url() targets. Loaded as a same-origin stylesheet and omitted from /cli-handoff.
        </p>
        <label>
          Custom CSS rules
          <textarea
            className="appearance-code-editor"
            rows={8}
            value={css.text}
            disabled={cssDisabled}
            placeholder=":root { --space-4: 1rem; }"
            onChange={(e) => css.update(e.target.value)}
          />
        </label>
        {css.loading && <p role="status">Loading active Custom CSS…</p>}
        {css.failed && <p role="alert">Could not load the active Custom CSS. Reopen this tab to retry.</p>}
        <div className="appearance-advanced-actions">
          <label className="appearance-upload">
            Load .css file
            <input type="file" disabled={cssDisabled} accept=".css,text/css" onChange={(e) => { void css.loadFile(e.target.files?.[0]); e.currentTarget.value = ''; }} />
          </label>
          {customCssAsset && (
            <button type="button" className="appearance-button appearance-button--secondary" disabled={busy} onClick={() => setPendingStepUp('css-clear')}>
              Clear Custom CSS
            </button>
          )}
          <button
            type="button"
            className="appearance-button appearance-button--primary"
            disabled={cssDisabled || !css.text.trim()}
            onClick={() => setPendingStepUp('css-save')}
          >
            Save Custom CSS (Step-Up Required)
          </button>
        </div>
      </section>

      <section className="appearance-card" aria-labelledby="appearance-custom-js-heading">
        <div className="appearance-section-head">
          <h2 id="appearance-custom-js-heading">Custom JavaScript &amp; analytics</h2>
          <span className={`appearance-wcag-badge ${customJsHostEnabled ? 'appearance-wcag-badge--pass' : 'appearance-wcag-badge--neutral'}`}>
            Host flag RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED: {customJsHostEnabled ? 'ON' : 'OFF'}
          </span>
        </div>

        <div className="appearance-warning-banner" role="note">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            Custom JavaScript runs with signed-in users&apos; browser origin permissions. Audit every line carefully.
          </span>
        </div>

        {!customJsHostEnabled ? (
          <p className="appearance-card-note">
            Disabled at the deployment host boundary. Set <code className="appearance-mono">RELAYHALL_APPEARANCE_CUSTOM_JS_ENABLED=true</code> (and optional <code className="appearance-mono">RELAYHALL_APPEARANCE_SCRIPT_ORIGINS</code>) before activating scripts.
          </p>
        ) : (
          <>
            <p className="appearance-card-note">
              {customJsAsset ? `Active sha256:${customJsAsset.sha256.slice(0, 12)} (${Math.ceil(customJsAsset.byteSize / 1024)} KB)` : 'No custom JS bundle uploaded.'}
              {appearance.allowedScriptOrigins && appearance.allowedScriptOrigins.length > 0
                ? ` · Allowed external origins: ${appearance.allowedScriptOrigins.join(', ')}`
                : ' · Same-origin execution only'}
            </p>
            <label>
              Custom JS script (64 KB max)
              <textarea
                className="appearance-code-editor"
                rows={8}
                value={js.text}
                disabled={jsDisabled}
                placeholder="// Optional deferred snippet"
                onChange={(e) => js.update(e.target.value)}
              />
            </label>
            <label className="appearance-checkbox-row">
              <input
                type="checkbox"
                checked={includeLogin}
                onChange={(e) => setIncludeLogin(e.target.checked)}
              />
              <span>Keep runtime preference for login-eligible views (disabled by default; /api/appearance/runtime requires authentication so pre-auth /login and /cli-handoff stay script-free)</span>
            </label>
            {js.loading && <p role="status">Loading active Custom JS…</p>}
            {js.failed && <p role="alert">Could not load the active Custom JS. Reopen this tab to retry.</p>}
            <div className="appearance-advanced-actions">
              <label className="appearance-upload">
                <ShieldAlert size={16} aria-hidden="true" /> Load .js file
                <input type="file" disabled={jsDisabled} accept=".js,application/javascript" onChange={(e) => { void js.loadFile(e.target.files?.[0]); e.currentTarget.value = ''; }} />
              </label>
              {customJsAsset && (
                <button type="button" className="appearance-button appearance-button--secondary" disabled={busy} onClick={() => { void handleClearJs(); }}>
                  Disable Custom JS
                </button>
              )}
              <button
                type="button"
                className="appearance-button appearance-button--primary"
                disabled={jsDisabled || !js.text.trim()}
                onClick={() => setPendingStepUp('js-save')}
              >
                Save Custom JS (Step-Up Required)
              </button>
            </div>
          </>
        )}
      </section>

      {pendingStepUp && (
        <StepUpDialog
          action={
            pendingStepUp === 'css-save'
              ? 'appearance.custom_css.save'
              : pendingStepUp === 'css-clear'
                ? 'appearance.custom_css.clear'
                : 'appearance.custom_js.save'
          }
          targetId="singleton"
          description={
            pendingStepUp === 'css-save'
              ? 'Save sanitized Custom CSS for this deployment.'
              : pendingStepUp === 'css-clear'
                ? 'Clear active Custom CSS for this deployment.'
                : 'Activate Custom JS execution in the RelayHall dashboard.'
          }
          onToken={(token) => { void submitWithStepUp(token); }}
          onCancel={() => setPendingStepUp(null)}
        />
      )}
    </div>
  );
};
