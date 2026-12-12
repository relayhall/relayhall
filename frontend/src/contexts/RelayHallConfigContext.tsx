import { createContext, useCallback, useContext, useEffect, useState, ReactNode } from 'react';
import { setDeploymentAccentOverride } from '../utils/theme';
import { RelayHallPublicConfig, DEFAULT_CONFIG, fetchConfig } from '../config/relayhall';
import { auth } from '../utils/auth';
import { loadAppearanceRuntime, type AppearanceRuntimeView } from '../services/appearance';
import { applyAppearanceRuntime, canBypassCustomAssets } from '../utils/appearanceRuntime';

interface RelayHallConfigContextType {
  config: RelayHallPublicConfig;
  runtime: AppearanceRuntimeView | null;
  safeAppearanceActive: boolean;
  loading: boolean;
  error: Error | null;
  refreshConfig: () => Promise<void>;
}

const RelayHallConfigContext = createContext<RelayHallConfigContextType>({
  config: DEFAULT_CONFIG,
  runtime: null,
  safeAppearanceActive: false,
  loading: true,
  error: null,
  refreshConfig: async () => {},
});

export function useRelayHallConfig() {
  return useContext(RelayHallConfigContext);
}

interface RelayHallConfigProviderProps {
  children: ReactNode;
  /** The Appearance runtime is only served to a session, so it is fetched again when one starts. */
  authenticated?: boolean;
}

export function RelayHallConfigProvider({ children, authenticated }: RelayHallConfigProviderProps) {
  const [config, setConfig] = useState<RelayHallPublicConfig>(DEFAULT_CONFIG);
  const [runtime, setRuntime] = useState<AppearanceRuntimeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const safeAppearanceActive =
    typeof window !== 'undefined' &&
    canBypassCustomAssets(window.location.pathname, window.location.search).safeModeParam;

  const refreshConfig = useCallback(async () => {
    try {
      const fetchedConfig = await fetchConfig();
      setConfig(fetchedConfig);

      // Only an EXPLICIT deployment accent override reaches CSS, and it is
      // theme-aware (68b1e12f): applyTheme keeps it OUT of high-contrast,
      // whose accent is part of that Theme's contrast contract. null clears
      // any previous override so the Theme's own accent takes over.
      const accent = typeof fetchedConfig.accentColor === 'string' && fetchedConfig.accentColor.startsWith('#')
        ? fetchedConfig.accentColor
        : null;
      setDeploymentAccentOverride(accent);

      const authenticated = auth.isAuthenticated();
      const runtimeView = authenticated ? await loadAppearanceRuntime() : null;
      setRuntime(runtimeView);
      if (typeof window !== 'undefined') {
        applyAppearanceRuntime(runtimeView, {
          authenticated,
          pathname: window.location.pathname,
          search: window.location.search,
        });
      }

      setError(null);
      setLoading(false);
    } catch (err) {
      console.error('Error loading config:', err);
      setError(err instanceof Error ? err : new Error('Unknown error'));
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshConfig();
  }, [refreshConfig, authenticated]);

  return (
    <RelayHallConfigContext.Provider value={{ config, runtime, safeAppearanceActive, loading, error, refreshConfig }}>
      {children}
    </RelayHallConfigContext.Provider>
  );
}
