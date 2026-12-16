import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Principal } from '../../types/task';
import { branchColorGroupOf, kindMetaOf } from './accessMapKindMeta';
import {
  ACCESS_MAP_SEARCH_MIN_CHARS,
  seedNodeIdForPrincipal,
  type MapNodeDTO,
  type MapNodeKind,
} from './accessMapModel';

export interface AccessMapNodePickerSelection {
  id: string;
  label: string;
}

export interface AccessMapNodePickerProps {
  id: string;
  resultsId: string;
  label: string;
  listboxLabel: string;
  placeholder: string;
  selectedNode: AccessMapNodePickerSelection | null;
  selectedTestId?: string;
  onSelect: (node: MapNodeDTO) => void;
  onClear?: () => void;
  allowedKinds?: readonly MapNodeKind[];
  searchKindsParam?: string;
  identityCandidates: Principal[];
  mapNodes: ReadonlyMap<string, { node: MapNodeDTO }>;
  apiBase: string;
  fetcher: (input: string) => Promise<Response>;
  quickBtn?: { text: string; ariaLabel?: string; onPick: () => void } | null;
  clearLabel?: string;
  clearAriaLabel?: string;
  containerClassName?: string;
}

export const AccessMapNodePicker: React.FC<AccessMapNodePickerProps> = ({
  id,
  resultsId,
  label,
  listboxLabel,
  placeholder,
  selectedNode,
  selectedTestId,
  onSelect,
  onClear,
  allowedKinds,
  searchKindsParam,
  identityCandidates,
  mapNodes,
  apiBase,
  fetcher,
  quickBtn,
  clearLabel,
  clearAriaLabel,
  containerClassName,
}) => {
  const [query, setQuery] = useState(selectedNode?.label ?? '');
  const [results, setResults] = useState<MapNodeDTO[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchSeqRef = useRef(0);
  const lastSyncedRef = useRef<string | null>(selectedNode?.id ?? null);

  useEffect(() => {
    const nextId = selectedNode?.id ?? null;
    const nextLabel = selectedNode?.label ?? '';
    if (nextId !== lastSyncedRef.current) {
      lastSyncedRef.current = nextId;
      setQuery(nextLabel);
      setResults([]);
      setOpen(false);
      setActiveIndex(-1);
    } else if (nextId && nextLabel && query !== nextLabel && !open) {
      setQuery(nextLabel);
    }
  }, [selectedNode?.id, selectedNode?.label, open, query]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, []);

  const isAllowedKind = useCallback((kind: MapNodeKind) => {
    return !allowedKinds || allowedKinds.includes(kind);
  }, [allowedKinds]);

  const runSearch = useCallback(async (queryText: string) => {
    const reqId = ++searchSeqRef.current;
    const trimmed = queryText.trim();
    if (trimmed.length < ACCESS_MAP_SEARCH_MIN_CHARS) {
      setResults([]);
      setOpen(false);
      setActiveIndex(-1);
      return;
    }

    const localMatches: MapNodeDTO[] = [];
    const lower = trimmed.toLowerCase();
    for (const cand of identityCandidates) {
      const seedId = seedNodeIdForPrincipal(cand);
      if (!seedId) continue;
      const kind = seedId.split(':')[0] as MapNodeKind;
      if (!isAllowedKind(kind)) continue;
      const candLabel = cand.displayName || cand.handle;
      if (candLabel.toLowerCase().includes(lower) || cand.handle.toLowerCase().includes(lower)) {
        localMatches.push({ id: seedId, kind, label: candLabel, status: cand.status, attrs: {} });
      }
    }
    for (const entry of mapNodes.values()) {
      if (!isAllowedKind(entry.node.kind)) continue;
      if (entry.node.label.toLowerCase().includes(lower) && !localMatches.some((m) => m.id === entry.node.id)) {
        localMatches.push(entry.node);
      }
    }

    try {
      const params = new URLSearchParams({ q: trimmed, limit: '10' });
      if (searchKindsParam) params.set('kinds', searchKindsParam);
      const res = await fetcher(`${apiBase}/access-map/search?${params.toString()}`);
      const data = (await res.json().catch(() => null)) as { success?: boolean; nodes?: MapNodeDTO[] } | null;
      if (reqId !== searchSeqRef.current) return;
      if (res.ok && data?.success && Array.isArray(data.nodes)) {
        for (const n of data.nodes) {
          if (!isAllowedKind(n.kind)) continue;
          if (!localMatches.some((m) => m.id === n.id)) localMatches.push(n);
        }
      }
    } catch {
      if (reqId !== searchSeqRef.current) return;
    }

    const capped = localMatches.slice(0, 12);
    setResults(capped);
    setOpen(true);
    setActiveIndex(capped.length > 0 ? 0 : -1);
  }, [apiBase, fetcher, identityCandidates, isAllowedKind, mapNodes, searchKindsParam]);

  const pickOption = (node: MapNodeDTO) => {
    searchSeqRef.current += 1;
    lastSyncedRef.current = node.id;
    setQuery(node.label);
    setResults([]);
    setOpen(false);
    setActiveIndex(-1);
    onSelect(node);
  };

  const handleClearClick = () => {
    searchSeqRef.current += 1;
    lastSyncedRef.current = null;
    setQuery('');
    setResults([]);
    setOpen(false);
    setActiveIndex(-1);
    onClear?.();
  };

  const showDropdown = open && query.trim().length >= ACCESS_MAP_SEARCH_MIN_CHARS;
  const activeOptId = showDropdown && activeIndex >= 0 && results[activeIndex]
    ? `${id}-opt-${activeIndex}`
    : undefined;

  return (
    <div
      className={containerClassName ? `access-map-field access-map-connect-field ${containerClassName}` : 'access-map-field access-map-connect-field'}
      ref={containerRef}
    >
      <div className="access-map-connect-label-row">
        <label htmlFor={id}>{label}</label>
        {(quickBtn || (clearLabel && selectedNode && onClear)) && (
          <span className="access-map-connect-quick-group">
            {quickBtn && (
              <button
                type="button"
                className="access-map-connect-quick"
                aria-label={quickBtn.ariaLabel}
                onClick={quickBtn.onPick}
              >
                {quickBtn.text}
              </button>
            )}
            {clearLabel && selectedNode && onClear && (
              <button
                type="button"
                className="access-map-connect-quick"
                aria-label={clearAriaLabel}
                onClick={handleClearClick}
              >
                {clearLabel}
              </button>
            )}
          </span>
        )}
      </div>
      <input
        id={id}
        type="search"
        role="combobox"
        aria-expanded={showDropdown}
        aria-controls={resultsId}
        aria-activedescendant={activeOptId}
        value={query}
        onChange={(e) => {
          const val = e.target.value;
          setQuery(val);
          if (!val.trim() || (selectedNode && val !== selectedNode.label)) {
            lastSyncedRef.current = null;
            onClear?.();
          }
          void runSearch(val);
        }}
        onFocus={() => {
          if (query.trim().length >= ACCESS_MAP_SEARCH_MIN_CHARS && (!selectedNode || query !== selectedNode.label)) {
            setOpen(true);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
            setActiveIndex(-1);
            return;
          }
          if (results.length === 0) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActiveIndex((prev) => (prev + 1) % results.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
            setActiveIndex((prev) => (prev <= 0 ? results.length - 1 : prev - 1));
          } else if (e.key === 'Enter' && showDropdown && activeIndex >= 0 && results[activeIndex]) {
            e.preventDefault();
            pickOption(results[activeIndex]);
          }
        }}
        placeholder={placeholder}
        autoComplete="off"
      />
      {selectedNode && (
        <span className="access-map-connect-selected" data-testid={selectedTestId}>
          Selected: {selectedNode.label}
        </span>
      )}
      {showDropdown && (
        <div id={resultsId} className="access-map-connect-results" aria-live="polite">
          {results.length === 0 ? (
            <p className="access-map-search-status">No readable nodes match.</p>
          ) : (
            <ul role="listbox" aria-label={listboxLabel}>
              {results.map((n, idx) => {
                const meta = kindMetaOf(n.kind);
                const colorGroup = branchColorGroupOf(n.kind);
                const isActive = idx === activeIndex;
                const isSelected = selectedNode?.id === n.id;
                return (
                  <li key={`${id}-${n.id}`} role="presentation">
                    <button
                      id={`${id}-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isActive || isSelected}
                      className={`access-map-search-option${isActive ? ' access-map-search-option--active' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => pickOption(n)}
                    >
                      <span
                        className="access-map-search-badge"
                        data-kind-family={meta.tone}
                        data-color-group={colorGroup}
                      >
                        {meta.label}
                      </span>
                      <span className="access-map-search-title">{n.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
