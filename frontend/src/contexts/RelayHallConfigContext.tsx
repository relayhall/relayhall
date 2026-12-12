import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from 'react';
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
  const requestId = useRef(0);
  const signedIn = authenticated ?? auth.isAuthenticated();
  const [error, setError] = useState<Error | null>(null);
  const safeAppearanceActive =
    typeof window !== 'undefined' &&
    canBypassCustomAssets(window.location.pathname, window.location.search).safeModeParam;

  const refreshConfig = useCallback(async () => {
    const request = ++requestId.current;
    try {
      const fetchedConfig = await fetchConfig();
      const runtimeView = signedIn ? await loadAppearanceRuntime() : null;
      if (request !== requestId.current) return;

      setConfig(fetchedConfig);
      const accent = typeof fetchedConfig.accentColor === 'string' && fetchedConfig.accentColor.startsWith('#')
        ? fetchedConfig.accentColor
        : null;
      setDeploymentAccentOverride(accent);
      setRuntime(runtimeView);
      if (typeof window !== 'undefined') {
        applyAppearanceRuntime(runtimeView, {
          authenticated: signedIn,
          pathname: window.location.pathname,
          search: window.location.search,
        });
      }
      setError(null);
    } catch (err) {
      if (request !== requestId.current) return;
      console.error('Error loading config:', err);
      setError(err instanceof Error ? err : new Error('Unknown error'));
    } finally {
      if (request === requestId.current) setLoading(false);
    }
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) {
      setRuntime(null);
      if (typeof window !== 'undefined') {
        applyAppearanceRuntime(null, {
          authenticated: false,
          pathname: window.location.pathname,
          search: window.location.search,
        });
      }
    }
    void refreshConfig();
    return () => { requestId.current += 1; };
  }, [refreshConfig, signedIn]);

  return (
    <RelayHallConfigContext.Provider value={{ config, runtime, safeAppearanceActive, loading, error, refreshConfig }}>
      {children}
    </RelayHallConfigContext.Provider>
  );
}
