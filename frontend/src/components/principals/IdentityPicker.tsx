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
import {
  computePopoverGeometry,
  mergeSelectRefs,
  usePairedFieldLabel,
  type PopoverGeometry,
} from '../ui/searchableSelectShared';
import {
  buildIdentityTree,
  defaultIdentityLabel,
  identityKindLabel,
  isSpawnedAgent,
  visibleIdentityRows,
  type IdentityTreeNode,
  type IdentityTreePrincipal,
} from './identityTree';
import '../ui/SearchableSelect.css';
import './IdentityPicker.css';

export type { IdentityTreePrincipal } from './identityTree';

/** A non-identity choice the picker also offers ("Unassigned", "Keep current
 *  Shepherd", a parameter placeholder, …), listed flat above or below the tree. */
export interface IdentityPickerOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface IdentityPickerProps<P extends IdentityTreePrincipal = IdentityTreePrincipal> {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** The identities this field may submit — the surface's own filter, unchanged. */
  candidates: readonly P[];
  /** Further principals used only to place candidates under their Account and
   *  Connector; never selectable. */
  context?: readonly IdentityTreePrincipal[];
  /** What the field submits for a candidate (default: its principal id). */
  valueFor?: (principal: P) => string;
  /** The row and trigger text for a candidate (default: display name or handle). */
  labelFor?: (principal: P) => string;
  leadingOptions?: readonly IdentityPickerOption[];
  trailingOptions?: readonly IdentityPickerOption[];
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  showActiveAgents?: boolean;
  onSearchChange?: (query: string) => void;
  size?: 'standard' | 'compact';
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  title?: string;
  'data-testid'?: string;
}

/** The dialog a picker sits in. Its popover is portaled INTO that dialog, so
 *  it stays inside the aria-modal subtree and the dialog's focus trap
 *  (review V-12 B1); outside any dialog it goes to the document body. */
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], dialog';

export function popoverHostFor(trigger: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return (trigger?.closest(DIALOG_SELECTOR) as HTMLElement | null) ?? document.body;
}

/** The box `position: fixed` resolves against inside `host`: the nearest
 *  transformed / filtered / contained ancestor (a dialog's open animation
 *  leaves a transform), or null for the viewport. */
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

const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keyboard-reachable elements inside `root`, in document order. */
function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((el) => !el.closest('[hidden], [aria-hidden="true"], [inert]'));
}

/** A Connector with more visible children than this starts collapsed. */
const COLLAPSE_AFTER_CHILDREN = 8;

type Row<P extends IdentityTreePrincipal> =
  | { kind: 'option'; option: IdentityPickerOption }
  | { kind: 'node'; node: IdentityTreeNode<P>; parentId: string | null };

/**
 * THE SHARED IDENTITY PICKER (card c081e504, ruling E1184): the control-kit
 * searchable select's trigger and search box, over a tree — Person, that
 * Person's Connectors, each Connector's Agents. Disabled and spawned Agents
 * stay behind the "Show disabled / spawned agents" toggle. It submits exactly
 * what the native select it replaces did (`valueFor`, default principal id).
 */
function IdentityPickerInner<P extends IdentityTreePrincipal>(
  {
    id,
    value,
    onChange,
    candidates,
    context,
    valueFor,
    labelFor,
    leadingOptions = [],
    trailingOptions = [],
    disabled = false,
    required = false,
    placeholder = 'Choose an identity…',
    searchPlaceholder = 'Search people, connectors and agents…',
    emptyMessage = 'No matching identities',
    showActiveAgents = false,
    onSearchChange,
    size = 'compact',
    className = '',
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'aria-describedby': ariaDescribedBy,
    title,
    'data-testid': dataTestId,
  }: IdentityPickerProps<P>,
  forwardedRef: React.ForwardedRef<HTMLButtonElement>,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const valueId = useId();
  const srLabelId = useId();
  const treeId = useId();
  const toggleId = useId();

  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLUListElement>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [geometry, setGeometry] = useState<PopoverGeometry | null>(null);

  const pairedLabel = usePairedFieldLabel(triggerRef, controlId, Boolean(ariaLabel || ariaLabelledBy));

  const submitOf = useCallback((p: P) => (valueFor ? valueFor(p) : p.id), [valueFor]);
  const textOf = useCallback((p: P) => (labelFor ? labelFor(p) : defaultIdentityLabel(p)), [labelFor]);

  const selectedCandidate = useMemo(
    () => (value === '' ? undefined : candidates.find((p) => submitOf(p) === value)),
    [candidates, submitOf, value],
  );
  const selectedOption = useMemo(
    () => [...leadingOptions, ...trailingOptions].find((opt) => opt.value === value),
    [leadingOptions, trailingOptions, value],
  );
  const displayLabel = selectedOption
    ? selectedOption.label
    : selectedCandidate
      ? textOf(selectedCandidate)
      : placeholder;
  const hasSelection = Boolean(selectedOption || selectedCandidate);

  const needle = query.trim().toLowerCase();
  const keepVisible = useMemo(
    () => new Set(selectedCandidate ? [selectedCandidate.id] : []),
    [selectedCandidate],
  );
  const tree = useMemo(
    () => buildIdentityTree<P>({ candidates, context, showHidden, showActiveAgents, query: needle, keepVisible, labelOf: textOf }),
    [candidates, context, showHidden, showActiveAgents, needle, keepVisible, textOf],
  );

  const isExpanded = useCallback(
    (node: IdentityTreeNode<P>) => {
      if (needle) return true;
      const override = expandedOverrides[node.principal.id];
      if (override !== undefined) return override;
      return node.children.length <= COLLAPSE_AFTER_CHILDREN;
    },
    [expandedOverrides, needle],
  );

  const matchesOption = useCallback(
    (opt: IdentityPickerOption) => !needle || opt.label.toLowerCase().includes(needle),
    [needle],
  );

  const rows: Row<P>[] = useMemo(() => {
    const out: Row<P>[] = [];
    for (const option of leadingOptions) if (matchesOption(option)) out.push({ kind: 'option', option });
    for (const entry of visibleIdentityRows(tree.roots, isExpanded)) out.push({ kind: 'node', ...entry });
    for (const option of trailingOptions) if (matchesOption(option)) out.push({ kind: 'option', option });
    return out;
  }, [leadingOptions, trailingOptions, matchesOption, tree.roots, isExpanded]);

  const rowKey = (row: Row<P>) => (row.kind === 'option' ? `o:${row.option.value}` : `n:${row.node.principal.id}`);
  const rowDomId = (key: string) => `${treeId}-row-${key.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const rowSelectable = (row: Row<P>) => (row.kind === 'option' ? !row.option.disabled : row.node.selectable);
  const rowValue = (row: Row<P>) => (row.kind === 'option' ? row.option.value : submitOf(row.node.principal));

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

  const choose = useCallback((row: Row<P>) => {
    if (!rowSelectable(row)) return;
    const next = rowValue(row);
    closeMenu(true);
    if (next !== value) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeMenu, onChange, value, submitOf]);

  const setExpanded = (nodeId: string, next: boolean) =>
    setExpandedOverrides((prev) => ({ ...prev, [nodeId]: next }));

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
    const next = computePopoverGeometry(triggerRef.current, 280, 400);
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
        if (row?.kind === 'node' && row.node.children.length > 0) {
          event.preventDefault();
          if (!isExpanded(row.node)) setExpanded(row.node.principal.id, true);
          else moveTo(activeIndex + 1);
        }
        return;
      case 'ArrowLeft':
        if (row?.kind === 'node') {
          if (row.node.children.length > 0 && isExpanded(row.node) && !needle) {
            event.preventDefault();
            setExpanded(row.node.principal.id, false);
          } else if (row.parentId) {
            event.preventDefault();
            setActiveKey(`n:${row.parentId}`);
          }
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
      // Tab moves between the search box and the toggle; past either end it
      // leaves the popover for the field's own place in the page or dialog,
      // never for whatever follows the portal (review V-12 B1). A dialog's
      // trap cannot do this itself: a fixed popover has no offsetParent.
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
    : { 'aria-label': fieldLabelText || 'Identities' };
  const searchLabel = fieldLabelText ? `Search ${fieldLabelText}` : 'Search identities';
  const activeDescendant = activeIndex >= 0 ? rowDomId(rowKey(rows[activeIndex])) : undefined;

  const renderOptionRow = (option: IdentityPickerOption) => {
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
          {selected && <Check size={16} className="identity-picker-check" aria-hidden="true" />}
        </span>
      </li>
    );
  };

  const renderNode = (node: IdentityTreeNode<P>, parentId: string | null): React.ReactNode => {
    const p = node.principal;
    const key = `n:${p.id}`;
    const domId = rowDomId(key);
    const labelId = `${domId}-label`;
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren ? isExpanded(node) : undefined;
    const selected = node.selectable && submitOf(p) === value;
    const label = node.selectable ? textOf(p) : defaultIdentityLabel(p);
    const notes = [identityKindLabel(p)];
    if (p.status && p.status !== 'active') notes.push(p.status);
    if (isSpawnedAgent(p)) notes.push('spawned');
    if (label !== p.handle && !label.includes(p.handle)) notes.push(`@${p.handle}`);
    return (
      <li
        key={key}
        id={domId}
        role="treeitem"
        data-value={node.selectable ? submitOf(p) : undefined}
        aria-level={node.depth + 1}
        aria-labelledby={labelId}
        aria-expanded={expanded}
        aria-selected={selected}
        aria-disabled={node.selectable ? undefined : true}
        className={[
          'identity-picker-row',
          activeKey === key ? 'identity-picker-row--active' : '',
          selected ? 'identity-picker-row--selected' : '',
          node.selectable ? '' : 'identity-picker-row--context',
        ].filter(Boolean).join(' ')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          if (node.selectable) choose({ kind: 'node', node, parentId });
          else if (hasChildren) setExpanded(p.id, !expanded);
        }}
      >
        <span
          className="identity-picker-row-line"
          style={{ paddingInlineStart: `calc(${node.depth} * var(--space-4))` }}
          onMouseEnter={() => setActiveKey(key)}
        >
          {hasChildren ? (
            <span
              className="identity-picker-twisty"
              aria-hidden="true"
              onClick={(event) => { event.stopPropagation(); setExpanded(p.id, !expanded); }}
            >
              {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </span>
          ) : <span className="identity-picker-twisty" aria-hidden="true" />}
          <span id={labelId} className="identity-picker-row-label">
            {label}
            <span className="identity-picker-row-meta"> · {notes.join(' · ')}</span>
          </span>
          {selected && <Check size={16} className="identity-picker-check" aria-hidden="true" />}
        </span>
        {hasChildren && expanded && (
          <ul role="group" className="identity-picker-group">
            {node.children.map((child) => renderNode(child, p.id))}
          </ul>
        )}
      </li>
    );
  };

  const leadingShown = leadingOptions.filter(matchesOption);
  const trailingShown = trailingOptions.filter(matchesOption);
  const hasRows = rows.length > 0;
  const toggleVisible = showHidden || tree.hiddenCount > 0;

  const inlinePopoverStyle: React.CSSProperties | undefined = geometry
    ? {
        left: geometry.left,
        width: geometry.width,
        maxHeight: geometry.maxHeight,
        ...(geometry.top !== undefined ? { top: geometry.top } : {}),
        ...(geometry.bottom !== undefined ? { bottom: geometry.bottom } : {}),
      }
    : undefined;

  const popoverNode = open && !disabled ? (
    <div
      ref={popoverRef}
      role="region"
      aria-label={fieldLabelText ? `${fieldLabelText} identities` : 'Identities'}
      className="form-searchable-select-popover identity-picker-popover"
      style={inlinePopoverStyle}
      onKeyDown={onPopoverKeyDown}
      onClick={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); }}
    >
      <div className="form-searchable-select-search">
        <Search size={16} className="form-searchable-select-search-icon" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          className="form-searchable-select-search-input"
          value={query}
          placeholder={searchPlaceholder}
          aria-label={searchLabel}
          aria-controls={treeId}
          aria-activedescendant={activeDescendant}
          autoComplete="off"
          onChange={(event) => {
            const nextQuery = event.target.value;
            setQuery(nextQuery);
            setActiveKey(null);
            onSearchChange?.(nextQuery);
          }}
          onKeyDown={onSearchKeyDown}
        />
      </div>
      {toggleVisible && (
        <div className="identity-picker-toggle">
          <input
            id={toggleId}
            type="checkbox"
            checked={showHidden}
            onChange={(event) => { setShowHidden(event.target.checked); setActiveKey(null); }}
          />
          <label htmlFor={toggleId}>
            Show disabled / spawned agents{!showHidden && tree.hiddenCount > 0 ? ` (${tree.hiddenCount} hidden)` : ''}
          </label>
        </div>
      )}
      <ul
        ref={treeRef}
        id={treeId}
        role="tree"
        className="form-searchable-select-list identity-picker-tree"
        hidden={!hasRows}
        {...treeLabelProps}
      >
        {leadingShown.map(renderOptionRow)}
        {tree.roots.map((node) => renderNode(node, null))}
        {trailingShown.map(renderOptionRow)}
      </ul>
      {!hasRows && (
        <div role="status" className="form-searchable-select-empty">
          {tree.hiddenCount > 0
            ? `${emptyMessage}: ${tree.hiddenCount} matching ${tree.hiddenCount === 1 ? 'identity is' : 'identities are'} hidden. Turn on Show disabled / spawned agents to see ${tree.hiddenCount === 1 ? 'it' : 'them'}.`
            : emptyMessage}
        </div>
      )}
    </div>
  ) : null;

  return (
    <span ref={rootRef} className="form-searchable-select identity-picker">
      {ariaLabel && !ariaLabelledBy && <span id={srLabelId} className="sr-only">{ariaLabel}</span>}
      <button
        ref={mergeSelectRefs(triggerRef, forwardedRef)}
        id={controlId}
        type="button"
        className={[
          'form-searchable-select-trigger',
          size === 'standard' ? 'form-searchable-select-trigger--standard' : '',
          hasSelection ? '' : 'form-searchable-select-trigger--placeholder',
          className,
        ].filter(Boolean).join(' ')}
        disabled={disabled}
        data-required={required ? 'true' : undefined}
        value={value}
        data-value={value}
        data-testid={dataTestId}
        title={title}
        aria-haspopup="tree"
        aria-expanded={open}
        aria-controls={open ? treeId : undefined}
        aria-labelledby={triggerLabelledBy}
        aria-describedby={ariaDescribedBy}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        <span id={valueId} className="form-searchable-select-value">{displayLabel}</span>
        <ChevronDown size={16} className="form-searchable-select-chevron" aria-hidden="true" />
      </button>
      {popoverNode
        ? typeof document !== 'undefined' && document.body
          ? createPortal(popoverNode, popoverHostFor(triggerRef.current) ?? document.body)
          : popoverNode
        : null}
    </span>
  );
}

export const IdentityPicker = React.forwardRef(IdentityPickerInner) as <P extends IdentityTreePrincipal = IdentityTreePrincipal>(
  props: IdentityPickerProps<P> & { ref?: React.Ref<HTMLButtonElement> },
) => React.ReactElement;
