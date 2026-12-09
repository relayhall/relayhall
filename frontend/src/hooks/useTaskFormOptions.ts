import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { authenticatedFetch } from '../utils/auth';
import type { Project } from '../types/project';
import type { PersonalitySummary } from '../types/personality';
import type { DirectoryPrincipal } from '../components/principals/principalDirectory';
import { useMyPrincipal } from './usePrincipals';
import { inboxPhaseInForce, usePhaseOptions, type PhaseOption } from '../components/tasks/PhaseSelect';
import {
  useConnectors,
  useConnectorDescriptor,
  type ConnectorDescriptor,
  type ConnectorSummary,
} from './useConnectorOptions';
import type { WarrantSuggestion } from '../components/tasks/AccessVehiclePicker';
import type { ReportCandidate } from '../components/tasks/TaskReportLinksField';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

export interface UseTaskFormOptionsParams {
  projectId?: string | null;
  /** Task create mode can pass projectName + phaseChoice so a single hook resolves projectId & inboxPhaseId before fetching warrants. */
  projectName?: string | null;
  phaseChoice?: string | null;
  phaseId?: string | null;
  serviceId?: string | null;
  serviceName?: string | null;
  warrantsEnabled?: boolean;
}

export interface TaskFormOptions {
  projects: ReadonlyArray<Project>;
  phases: ReadonlyArray<PhaseOption>;
  personalities: ReadonlyArray<PersonalitySummary>;
  principals: ReadonlyArray<DirectoryPrincipal>;
  viewerPrincipal?: DirectoryPrincipal | null;
  connectors: ConnectorSummary[];
  connectorsLoading: boolean;
  connectorsError: string | null;
  descriptor: ConnectorDescriptor | null;
  descriptorLoading: boolean;
  descriptorError: string | null;
  warrantSuggestions: WarrantSuggestion[];
  warrantSuggestionsLoading: boolean;
  warrantSuggestionsUnavailable: boolean;
  reportSearchTerm: string;
  onReportSearchTermChange: (term: string) => void;
  reportSearchResults: ReportCandidate[];
  reportsSearching: boolean;
  reportsError: boolean;
}

function useDebouncedValue(value: string, delayMs: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/**
 * Container hook for `TaskForm` (BP-FORM, design §4.1): owns all data fetching
 * for Projects (including `defaultVerifierPrincipalId`), Phases (including
 * `defaultVerifierPrincipalId`), Personalities, Principals, Connectors +
 * active Connector descriptor, Warrant suggestions, and debounced Report
 * search — so `TaskForm` itself executes zero network fetches.
 */
export function useTaskFormOptions(
  input?: string | null | UseTaskFormOptionsParams,
): TaskFormOptions {
  const params: UseTaskFormOptionsParams =
    typeof input === 'string' || input === null || input === undefined
      ? { projectId: input ?? null }
      : input;

  const warrantsEnabled = Boolean(params.warrantsEnabled);

  const projectsQuery = useQuery({
    queryKey: ['task-create-projects'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/projects`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.error || 'Projects could not be loaded.');
      return (data.projects || []) as Project[];
    },
  });

  const projects = projectsQuery.data || [];
  const resolvedProject = params.projectId
    ? projects.find(project => project.id === params.projectId) ?? null
    : params.projectName
      ? projects.find(project => project.name === params.projectName) ?? null
      : null;
  const projectId = params.projectId ?? resolvedProject?.id ?? null;

  const personalitiesQuery = useQuery({
    queryKey: ['task-create-personalities'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${API_BASE_URL}/personalities`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.error || 'Personalities could not be loaded.');
      return (data.personalities || []) as PersonalitySummary[];
    },
  });

  const { me: viewerPrincipal } = useMyPrincipal();
  const principalsQuery = useQuery({
    queryKey: ['task-form-principals'],
    staleTime: 60_000,
    queryFn: async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE_URL}/principals`);
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.success || !Array.isArray(data.principals)) {
          return [] as DirectoryPrincipal[];
        }
        return data.principals as DirectoryPrincipal[];
      } catch {
        return [] as DirectoryPrincipal[];
      }
    },
  });

  const phases = usePhaseOptions(projectId);
  const inboxPhaseId = inboxPhaseInForce(phases, resolvedProject?.inboxPhaseId);
  const phaseId = params.phaseId !== undefined
    ? (params.phaseId || null)
    : params.phaseChoice !== undefined
      ? ((params.phaseChoice ?? inboxPhaseId) || null)
      : null;
  const { connectors, loading: connectorsLoading, error: connectorsError } = useConnectors();

  const resolvedServiceId =
    params.serviceId ||
    (params.serviceName ? connectors.find(c => c.name === params.serviceName || c.slug === params.serviceName)?.id ?? null : null);

  const { descriptor, loading: descriptorLoading, error: descriptorError } = useConnectorDescriptor(resolvedServiceId);

  const [warrantSuggestions, setWarrantSuggestions] = useState<WarrantSuggestion[]>([]);
  const [warrantSuggestionsLoading, setWarrantSuggestionsLoading] = useState(false);
  const [warrantSuggestionsUnavailable, setWarrantSuggestionsUnavailable] = useState(false);

  useEffect(() => {
    if (!warrantsEnabled || !phaseId) {
      setWarrantSuggestions([]);
      setWarrantSuggestionsUnavailable(false);
      setWarrantSuggestionsLoading(false);
      return;
    }
    let live = true;
    setWarrantSuggestionsLoading(true);
    setWarrantSuggestionsUnavailable(false);
    authenticatedFetch(`${API_BASE_URL}/warrants/suggestions?phaseId=${encodeURIComponent(phaseId)}`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error('unavailable'))))
      .then((data) => {
        if (!live) return;
        setWarrantSuggestions(Array.isArray(data?.suggestions) ? data.suggestions : []);
      })
      .catch(() => {
        if (!live) return;
        setWarrantSuggestions([]);
        setWarrantSuggestionsUnavailable(true);
      })
      .finally(() => { if (live) setWarrantSuggestionsLoading(false); });
    return () => { live = false; };
  }, [warrantsEnabled, phaseId]);

  const [reportSearchTerm, setReportSearchTerm] = useState('');
  const debouncedReportTerm = useDebouncedValue(reportSearchTerm.trim(), 250);
  const reportsQuery = useQuery({
    queryKey: ['report-link-candidates', debouncedReportTerm],
    enabled: debouncedReportTerm.length >= 2,
    queryFn: async () => {
      const query = new URLSearchParams({ q: debouncedReportTerm, limit: '20', offset: '0' });
      const response = await authenticatedFetch(`${API_BASE_URL}/reports?${query.toString()}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) throw new Error('Reports could not be searched.');
      return (Array.isArray(data.reports) ? data.reports : []) as ReportCandidate[];
    },
  });

  return {
    projects: projectsQuery.data || [],
    phases,
    personalities: personalitiesQuery.data || [],
    principals: principalsQuery.data || [],
    viewerPrincipal: (viewerPrincipal as DirectoryPrincipal | null) ?? null,
    connectors,
    connectorsLoading,
    connectorsError,
    descriptor,
    descriptorLoading,
    descriptorError,
    warrantSuggestions,
    warrantSuggestionsLoading,
    warrantSuggestionsUnavailable,
    reportSearchTerm,
    onReportSearchTermChange: setReportSearchTerm,
    reportSearchResults: reportsQuery.data || [],
    reportsSearching: reportsQuery.isLoading,
    reportsError: reportsQuery.isError,
  };
}
