import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight, Search } from 'lucide-react';
import type { ConnectorSummary } from '../../hooks/useConnectorOptions';
import {
  computePopoverGeometry,
  mergeSelectRefs,
  usePairedFieldLabel,
  type PopoverGeometry,
} from '../ui/searchableSelectShared';
import { popoverHostFor } from '../principals/IdentityPicker';
import {
  buildConnectorTree,
  type ConnectorTreeGroup,
  type ConnectorTreeLeaf,
  type ConnectorTreePrincipal,
} from './connectorTree';
import '../ui/SearchableSelect.css';
import '../principals/IdentityPicker.css';
import './ConnectorTreePicker.css';

export interface ConnectorPickerOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface ConnectorTreePickerProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  connectors: readonly ConnectorSummary[];
  principals?: readonly ConnectorTreePrincipal[];
  viewerPrincipal?: ConnectorTreePrincipal | null;
  valueFor?: (connector: ConnectorSummary) => string;
  emptyLabel?: string;
  leadingOptions?: readonly ConnectorPickerOption[];
  trailingOptions?: readonly ConnectorPickerOption[];
  disabled?: boolean;
  searchPlaceholder?: string;
  emptyMessage?: string;
  size?: 'standard' | 'compact';
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  title?: string;
  'data-testid'?: string;
}

const COLLAPSE_AFTER_CHILDREN = 10;

type Row =
  | { kind: 'option'; option: ConnectorPickerOption }
  | { kind: 'group'; group: ConnectorTreeGroup }
  | { kind: 'leaf'; leaf: ConnectorTreeLeaf; parentId: string };

const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((el) => !el.closest('[hidden], [aria-hidden="true"], [inert]'));
}

function fixedContainingBlock(host: HTMLElement): DOMRect | null {
  if (typeof window === 'undefined') return null;
  for (let el: HTMLElement | null = host; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    const contain = style.contain || '';
    if ((style.transform && style.transform !== 'none')
      || (style.filter && style.filter !== 'none')
      || (style.perspective && style.perspective !== 'none')
      || /paint|layout|strict|content/.test(contain)
      || /transform|filter|perspective/.test(style.willChange || '')) {
      return el.getBoundingClientRect();
    }
  }
  return null;
}

function ConnectorTreePickerInner(
  {
    id,
    value,
    onChange,
    connectors,
    principals = [],
    viewerPrincipal = null,
    valueFor,
    emptyLabel = 'Basic (no Connector)',
    leadingOptions,
    trailingOptions = [],
    disabled = false,
    searchPlaceholder = 'Search Connectors or owners…',
    emptyMessage = 'No selectable Connectors match',
    size = 'compact',
    className = '',
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'aria-describedby': ariaDescribedBy,
    title,
    'data-testid': dataTestId,
  }: ConnectorTreePickerProps,
  forwardedRef: React.ForwardedRef<HTMLButtonElement>,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const valueId = useId();
  const srLabelId = useId();
  const treeId = useId();

  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLUListElement>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [geometry, setGeometry] = useState<PopoverGeometry | null>(null);

  const pairedLabel = usePairedFieldLabel(triggerRef, controlId, Boolean(ariaLabel || ariaLabelledBy));

  const submitOf = useCallback(
    (connector: ConnectorSummary) => (valueFor ? valueFor(connector) : connector.id),
    [valueFor],
  );

  const resolvedLeading = useMemo<readonly ConnectorPickerOption[]>(
    () => leadingOptions ?? [{ value: '', label: emptyLabel }],
    [leadingOptions, emptyLabel],
  );

  const treeResult = useMemo(
    () =>
      buildConnectorTree({
        connectors,
        principals,
        viewerPrincipal,
        query,
        currentValue: value,
        valueFor: submitOf,
      }),
    [connectors, principals, viewerPrincipal, query, value, submitOf],
  );

  const selectedConnector = useMemo(
    () => (value === '' ? undefined : connectors.find((c) => submitOf(c) === value)),
    [connectors, submitOf, value],
  );
  const selectedOption = useMemo(
    () => [...resolvedLeading, ...trailingOptions].find((opt) => opt.value === value),
    [resolvedLeading, trailingOptions, value],
  );

  const selectabilityTag = selectedConnector?.selectability === 'on_approval'
    ? 'needs approval'
    : selectedConnector?.selectability === 'shared'
      ? 'shared'
      : '';
  const selectedTagParts = [
    ...(selectabilityTag ? [selectabilityTag] : []),
    ...(selectedConnector?.automationMarked ? ['Automation Connector'] : []),
  ];
  const selectedTag = selectedTagParts.length > 0 ? ` (${selectedTagParts.join(', ')})` : '';

  const displayLabel = selectedOption
    ? selectedOption.label
    : selectedConnector
      ? `${selectedConnector.name}${selectedTag}`
      : value || emptyLabel;

  const hasSelection = Boolean(selectedConnector || (selectedOption && selectedOption.value !== '') || value !== '');
  const needle = query.trim().toLowerCase();

  const isExpanded = useCallback(
    (group: ConnectorTreeGroup) => {
      if (needle) return true;
      const override = expandedOverrides[group.id];
      if (override !== undefined) return override;
      return group.children.length <= COLLAPSE_AFTER_CHILDREN || group.isViewer;
    },
    [expandedOverrides, needle],
  );

  const matchesOption = useCallback(
    (opt: ConnectorPickerOption) => !needle || opt.label.toLowerCase().includes(needle),
    [needle],
  );

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    for (const option of resolvedLeading) if (matchesOption(option)) out.push({ kind: 'option', option });
    for (const group of treeResult.groups) {
      out.push({ kind: 'group', group });
      if (isExpanded(group)) {
        for (const leaf of group.children) {
          out.push({ kind: 'leaf', leaf, parentId: group.id });
        }
      }
    }
    for (const option of trailingOptions) if (matchesOption(option)) out.push({ kind: 'option', option });
    return out;
  }, [resolvedLeading, trailingOptions, matchesOption, treeResult.groups, isExpanded]);

  const rowKey = (row: Row): string => {
    if (row.kind === 'option') return `o:${row.option.value}`;
    if (row.kind === 'group') return `g:${row.group.id}`;
    return `c:${row.leaf.connector.id}`;
  };
  const rowDomId = (key: string) => `${treeId}-row-${key.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const rowSelectable = (row: Row) => {
    if (row.kind === 'option') return !row.option.disabled;
    return row.kind === 'leaf';
  };
  const rowValue = (row: Row) => {
    if (row.kind === 'option') return row.option.value;
    if (row.kind === 'leaf') return row.leaf.submitValue;
    return '';
  };

  const activeIndex = activeKey === null ? -1 : rows.findIndex((row) => rowKey(row) === activeKey);

  useEffect(() => {
    if (!open) return;
    if (activeIndex >= 0) return;
    const selectedIdx = rows.findIndex((row) => rowSelectable(row) && rowValue(row) === value);
    const first = selectedIdx >= 0 ? selectedIdx : rows.findIndex(rowSelectable);
    setActiveKey(first >= 0 ? rowKey(rows[first]) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rows, activeIndex, value]);

  useEffect(() => {
    if (disabled && open) { setOpen(false); setQuery(''); }
  }, [disabled, open]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setQuery('');
    setActiveKey(null);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    setQuery('');
    setActiveKey(null);
    setOpen(true);
  }, [disabled]);

  const choose = useCallback((row: Row) => {
    if (!rowSelectable(row)) return;
    const next = rowValue(row);
    closeMenu(true);
    if (next !== value) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeMenu, onChange, value]);

  const setExpanded = (groupId: string, next: boolean) =>
    setExpandedOverrides((prev) => ({ ...prev, [groupId]: next }));

  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open || !activeKey || typeof document === 'undefined') return;
    document.getElementById(rowDomId(activeKey))?.scrollIntoView?.({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeKey]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    const next = computePopoverGeometry(triggerRef.current, 260, 380);
    if (!next) return;
    const host = popoverHostFor(triggerRef.current);
    const block = host && host !== document.body ? fixedContainingBlock(host) : null;
    if (block) {
      const viewportH = window.innerHeight || 768;
      next.left -= block.left;
      if (next.top !== undefined) next.top -= block.top;
      if (next.bottom !== undefined) next.bottom -= viewportH - block.bottom;
    }
    setGeometry(next);
  }, []);

  useLayoutEffect(() => {
    if (!open) { setGeometry(null); return undefined; }
    updatePosition();
    if (typeof window === 'undefined') return undefined;
    const onScroll = (event: Event) => {
      if (treeRef.current && event.target instanceof Node && treeRef.current.contains(event.target)) return;
      updatePosition();
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const isInside = (node: EventTarget | null) =>
      node instanceof Node
      && (Boolean(rootRef.current?.contains(node)) || Boolean(popoverRef.current?.contains(node)));
    const onPointerDown = (event: MouseEvent | PointerEvent) => {
      if (!isInside(event.target)) { setOpen(false); setQuery(''); }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isInside(event.target)) { setOpen(false); setQuery(''); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [open]);

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) openMenu();
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    }
  };

  const moveTo = (index: number) => {
    if (index >= 0 && index < rows.length) setActiveKey(rowKey(rows[index]));
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const row = activeIndex >= 0 ? rows[activeIndex] : undefined;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveTo(activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + 1));
        return;
      case 'ArrowUp':
        event.preventDefault();
        moveTo(activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - 1));
        return;
      case 'Home':
        if (event.ctrlKey || !query) { event.preventDefault(); moveTo(0); }
        return;
      case 'End':
        if (event.ctrlKey || !query) { event.preventDefault(); moveTo(rows.length - 1); }
        return;
      case 'ArrowRight':
        if (row?.kind === 'group') {
          event.preventDefault();
          if (!isExpanded(row.group)) setExpanded(row.group.id, true);
          else if (row.group.children.length > 0) moveTo(activeIndex + 1);
        }
        return;
      case 'ArrowLeft':
        if (row?.kind === 'group' && isExpanded(row.group) && !needle) {
          event.preventDefault();
          setExpanded(row.group.id, false);
        } else if (row?.kind === 'leaf') {
          event.preventDefault();
          setActiveKey(`g:${row.parentId}`);
        }
        return;
      case 'Enter':
        event.preventDefault();
        event.stopPropagation();
        if (row) choose(row);
        return;
      default:
    }
  };

  const onPopoverKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      const inside = popoverRef.current ? focusableWithin(popoverRef.current) : [];
      const at = inside.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && at <= 0) {
        event.preventDefault();
        closeMenu(true);
      } else if (!event.shiftKey && at === inside.length - 1) {
        event.preventDefault();
        const host = popoverHostFor(triggerRef.current);
        const around = host
          ? focusableWithin(host).filter((el) => !popoverRef.current?.contains(el))
          : [];
        const from = triggerRef.current ? around.indexOf(triggerRef.current) : -1;
        const next = from >= 0 ? around[from + 1] ?? (host !== document.body ? around[0] : undefined) : undefined;
        closeMenu(!next);
        next?.focus();
      }
    }
  };

  let triggerLabelledBy: string | undefined;
  let fieldLabelText = ariaLabel ?? '';
  if (ariaLabelledBy) triggerLabelledBy = `${ariaLabelledBy} ${valueId}`;
  else if (ariaLabel) triggerLabelledBy = `${srLabelId} ${valueId}`;
  else if (pairedLabel) { triggerLabelledBy = `${pairedLabel.id} ${valueId}`; fieldLabelText = pairedLabel.text; }
  const treeLabelProps = ariaLabelledBy
    ? { 'aria-labelledby': ariaLabelledBy }
    : { 'aria-label': fieldLabelText || 'Connectors' };
  const searchLabel = fieldLabelText ? `Search ${fieldLabelText}` : 'Search Connectors';
  const activeDescendant = activeIndex >= 0 ? rowDomId(rowKey(rows[activeIndex])) : undefined;

  const renderOptionRow = (option: ConnectorPickerOption) => {
    const key = `o:${option.value}`;
    const selected = option.value === value;
    return (
      <li
        key={key}
        id={rowDomId(key)}
        role="treeitem"
        data-value={option.value}
        aria-level={1}
        aria-selected={selected}
        aria-disabled={option.disabled ? true : undefined}
        className={[
          'identity-picker-row',
          activeKey === key ? 'identity-picker-row--active' : '',
          selected ? 'identity-picker-row--selected' : '',
          option.disabled ? 'identity-picker-row--disabled' : '',
        ].filter(Boolean).join(' ')}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setActiveKey(key)}
        onClick={() => choose({ kind: 'option', option })}
      >
        <span className="identity-picker-row-line">
          <span className="identity-picker-twisty" aria-hidden="true" />
          <span className="identity-picker-row-label">{option.label}</span>
          {selected ? <Check className="identity-picker-check" size={16} aria-hidden="true" /> : null}
        </span>
      </li>
    );
  };

  const renderGroupNode = (group: ConnectorTreeGroup) => {
    const key = `g:${group.id}`;
    const expanded = isExpanded(group);
    return (
      <li
        key={key}
        id={rowDomId(key)}
        role="treeitem"
        aria-level={1}
        aria-expanded={expanded}
        aria-selected={false}
        className={[
          'identity-picker-row',
          'identity-picker-row--context',
          activeKey === key ? 'identity-picker-row--active' : '',
        ].filter(Boolean).join(' ')}
      >
        <span
          className="identity-picker-row-line"
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => setActiveKey(key)}
          onClick={() => setExpanded(group.id, !expanded)}
        >
          <span
            className="identity-picker-twisty"
            aria-hidden="true"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded(group.id, !expanded);
            }}
          >
            {expanded
              ? <ChevronDown size={16} aria-hidden="true" />
              : <ChevronRight size={16} aria-hidden="true" />}
          </span>
          <span className="identity-picker-row-label">
            {group.label}
            {group.isViewer ? ' (You)' : ''}
            <span className="identity-picker-row-meta"> · {group.children.length}</span>
          </span>
        </span>
        {expanded ? (
          <ul className="identity-picker-group" role="group">
            {group.children.map((leaf) => {
              const leafKey = `c:${leaf.connector.id}`;
              const selected = leaf.submitValue === value;
              return (
                <li
                  key={leafKey}
                  id={rowDomId(leafKey)}
                  role="treeitem"
                  data-value={leaf.submitValue}
                  aria-level={2}
                  aria-selected={selected}
                  className={[
                    'identity-picker-row',
                    activeKey === leafKey ? 'identity-picker-row--active' : '',
                    selected ? 'identity-picker-row--selected' : '',
                  ].filter(Boolean).join(' ')}
                >
                  <span
                    className="identity-picker-row-line"
                    style={{ paddingInlineStart: 'var(--space-5)' }}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveKey(leafKey)}
                    onClick={() => choose({ kind: 'leaf', leaf, parentId: group.id })}
                  >
                    <span className="identity-picker-twisty" aria-hidden="true" />
                    <span className="identity-picker-row-label">
                      {leaf.label}
                      {leaf.handleOrSlug && leaf.handleOrSlug !== leaf.label ? (
                        <span className="identity-picker-row-meta"> · {leaf.handleOrSlug}</span>
                      ) : null}
                      {leaf.deviceSummary?.visibleDeviceLabel ? (
                        <span className="identity-picker-row-meta"> · Device: {leaf.deviceSummary.visibleDeviceLabel}</span>
                      ) : null}
                    </span>
                    {leaf.deviceSummary && leaf.deviceSummary.availability !== 'unknown' ? (
                      <span
                        className={`connector-tree-badge ${leaf.deviceSummary.launchReadiness === 'ready' ? 'connector-tree-badge--ready' : 'connector-tree-badge--muted'}`}
                        title={`Availability: ${leaf.deviceSummary.availability}; Reporting: ${leaf.deviceSummary.reportingFreshness}; Launch: ${leaf.deviceSummary.launchReadiness}`}
                      >
                        {leaf.deviceSummary.availability === 'online'
                          ? (leaf.deviceSummary.launchReadiness === 'ready'
                            ? 'Online · Ready'
                            : `Online · ${leaf.deviceSummary.launchReadiness === 'manual_only' ? 'Manual only' : 'Not ready'}`)
                          : 'Offline · Not ready'}
                      </span>
                    ) : null}
                    {leaf.connector.automationMarked ? (
                      <span className="connector-tree-badge">Automation Connector</span>
                    ) : null}
                    {leaf.requiresApproval ? (
                      <span className="connector-tree-badge connector-tree-badge--approval">On approval</span>
                    ) : leaf.selectability === 'shared' ? (
                      <span className="connector-tree-badge connector-tree-badge--shared">Shared</span>
                    ) : null}
                    {selected ? <Check className="identity-picker-check" size={16} aria-hidden="true" /> : null}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
      </li>
    );
  };

  const sizeClass = size === 'standard' ? 'form-searchable-select--standard' : 'form-searchable-select--compact';
  const popoverStyle: React.CSSProperties | undefined = geometry
    ? { left: geometry.left, width: geometry.width, maxHeight: geometry.maxHeight, ...(geometry.top !== undefined ? { top: geometry.top } : { bottom: geometry.bottom }) }
    : undefined;
  const popoverHost = open ? popoverHostFor(triggerRef.current) : null;

  const popover = open && popoverHost ? createPortal(
    <div
      ref={popoverRef}
      className="form-searchable-select-popover identity-picker-popover connector-tree-popover"
      style={popoverStyle}
      onKeyDown={onPopoverKeyDown}
    >
      <div className="form-searchable-select-search">
        <Search className="form-searchable-select-search-icon" size={16} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          className="form-searchable-select-search-input"
          value={query}
          placeholder={searchPlaceholder}
          aria-label={searchLabel}
          aria-controls={treeId}
          aria-activedescendant={activeDescendant}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveKey(null);
          }}
          onKeyDown={onSearchKeyDown}
        />
      </div>
      <ul
        ref={treeRef}
        id={treeId}
        role="tree"
        className="form-searchable-select-list identity-picker-tree"
        {...treeLabelProps}
      >
        {rows.length === 0 ? (
          <li className="form-searchable-select-empty">{emptyMessage}</li>
        ) : (
          <>
            {resolvedLeading.filter(matchesOption).map(renderOptionRow)}
            {treeResult.groups.map(renderGroupNode)}
            {trailingOptions.filter(matchesOption).map(renderOptionRow)}
          </>
        )}
      </ul>
    </div>,
    popoverHost,
  ) : null;

  return (
    <span ref={rootRef} className={`form-searchable-select identity-picker connector-tree-picker ${sizeClass} ${className}`.trim()}>
      {ariaLabel && !ariaLabelledBy ? <span id={srLabelId} className="sr-only">{ariaLabel}</span> : null}
      <button
        ref={mergeSelectRefs(triggerRef, forwardedRef)}
        id={controlId}
        type="button"
        disabled={disabled}
        title={title}
        value={value}
        data-value={value}
        data-testid={dataTestId}
        aria-haspopup="tree"
        aria-expanded={open}
        aria-controls={open ? treeId : undefined}
        aria-labelledby={triggerLabelledBy}
        aria-label={!triggerLabelledBy ? emptyLabel : undefined}
        aria-describedby={ariaDescribedBy}
        className={`form-searchable-select-trigger${hasSelection ? '' : ' form-searchable-select-trigger--placeholder'}`}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        <span id={valueId} className="form-searchable-select-value">
          {displayLabel}
        </span>
        <ChevronDown className="form-searchable-select-chevron" size={16} aria-hidden="true" />
      </button>
      {popover}
    </span>
  );
}

export const ConnectorTreePicker = React.forwardRef(ConnectorTreePickerInner);
