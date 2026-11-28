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
import { Check, ChevronDown, Search, Users, User, X } from 'lucide-react';
import {
  computePopoverGeometry,
  matchesSelectFilter,
  mergeSelectRefs,
  type PopoverGeometry,
} from './searchableSelectShared';
import './SearchableMultiSelect.css';

export interface SearchableMultiSelectOption {
  value: string;
  label: string;
  description?: string;
  kind?: 'person' | 'group';
  badge?: string;
  warningText?: string;
  disabled?: boolean;
  keywords?: readonly string[];
}

export interface SearchableMultiSelectGroup {
  key: string;
  label: string;
  kind?: 'person' | 'group';
  options: readonly SearchableMultiSelectOption[];
}

export interface SearchableMultiSelectProps {
  id?: string;
  selectedValues: readonly string[];
  onChange: (nextValues: string[]) => void;
  groups: readonly SearchableMultiSelectGroup[];
  options?: readonly SearchableMultiSelectOption[];
  disabled?: boolean;
  loading?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  onSearchChange?: (query: string) => void;
  'data-testid'?: string;
}

/**
 * Control-kit SearchableMultiSelect (E939 / E950 SQ1-SQ6):
 * Multi-select grouped disclosure for picking People and Groups in one pass,
 * rendering removable selected chips and keeping the portal menu open on toggle.
 */
export const SearchableMultiSelect = React.forwardRef<HTMLButtonElement, SearchableMultiSelectProps>(
  (
    {
      id,
      selectedValues,
      onChange,
      groups,
      options = [],
      disabled = false,
      loading = false,
      placeholder = 'Add people or groups...',
      searchPlaceholder = 'Search people or groups...',
      emptyMessage = 'No matching people or groups',
      className = '',
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      onSearchChange,
      'data-testid': dataTestId,
    },
    forwardedRef,
  ) => {
    const generatedId = useId();
    const controlId = id ?? generatedId;
    const srLabelId = useId();
    const listboxId = useId();
    const groupIdPrefix = useId();

    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const listboxRef = useRef<HTMLUListElement>(null);

    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [activeIndex, setActiveIndex] = useState(-1);
    const [geometry, setGeometry] = useState<PopoverGeometry | null>(null);

    const selectedSet = useMemo(() => new Set(selectedValues), [selectedValues]);

    const optionByValue = useMemo(() => {
      const map = new Map<string, SearchableMultiSelectOption>();
      for (const opt of options) map.set(opt.value, opt);
      for (const group of groups) {
        for (const opt of group.options) map.set(opt.value, opt);
      }
      return map;
    }, [options, groups]);

    const needle = query.trim().toLowerCase();

    const filteredStructure = useMemo(() => {
      const flat: SearchableMultiSelectOption[] = [];
      const topItems: Array<{ option: SearchableMultiSelectOption; flatIndex: number }> = [];
      for (const opt of options) {
        if (matchesSelectFilter(opt, null, needle)) {
          topItems.push({ option: opt, flatIndex: flat.length });
          flat.push(opt);
        }
      }
      const groupItems: Array<{
        key: string;
        label: string;
        kind?: 'person' | 'group';
        items: Array<{ option: SearchableMultiSelectOption; flatIndex: number }>;
      }> = [];
      groups.forEach((group, groupIdx) => {
        const kept: Array<{ option: SearchableMultiSelectOption; flatIndex: number }> = [];
        for (const opt of group.options) {
          if (matchesSelectFilter(opt, group.label, needle)) {
            kept.push({ option: opt, flatIndex: flat.length });
            flat.push(opt);
          }
        }
        if (kept.length > 0) {
          groupItems.push({
            key: `${groupIdx}-${group.key}`,
            label: group.label,
            kind: group.kind,
            items: kept,
          });
        }
      });
      return { flat, topItems, groupItems };
    }, [options, groups, needle]);

    const enabledIndices = useMemo(
      () =>
        filteredStructure.flat
          .map((opt, idx) => (opt.disabled ? -1 : idx))
          .filter((idx) => idx >= 0),
      [filteredStructure.flat],
    );

    const toggleValue = useCallback(
      (opt: SearchableMultiSelectOption) => {
        if (opt.disabled) return;
        if (selectedSet.has(opt.value)) {
          onChange(selectedValues.filter((v) => v !== opt.value));
        } else {
          onChange([...selectedValues, opt.value]);
        }
      },
      [onChange, selectedSet, selectedValues],
    );

    const removeValue = useCallback(
      (val: string) => {
        onChange(selectedValues.filter((v) => v !== val));
      },
      [onChange, selectedValues],
    );

    useEffect(() => {
      if (disabled && open) {
        setOpen(false);
        setQuery('');
      }
    }, [disabled, open]);

    useEffect(() => {
      if (!open) return;
      searchInputRef.current?.focus({ preventScroll: true });
    }, [open]);

    useEffect(() => {
      if (!open || activeIndex < 0 || typeof document === 'undefined') return;
      const optionEl = document.getElementById(`${listboxId}-opt-${activeIndex}`);
      optionEl?.scrollIntoView?.({ block: 'nearest' });
    }, [open, activeIndex, listboxId]);

    const updatePosition = useCallback(() => {
      if (!triggerRef.current) return;
      const next = computePopoverGeometry(triggerRef.current, 280, 340);
      if (next) setGeometry(next);
    }, []);

    useLayoutEffect(() => {
      if (!open) {
        setGeometry(null);
        return undefined;
      }
      updatePosition();
      if (typeof window === 'undefined') return undefined;
      const onScroll = (event: Event) => {
        if (listboxRef.current && event.target instanceof Node && listboxRef.current.contains(event.target)) {
          return;
        }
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
        node instanceof Node &&
        (Boolean(rootRef.current?.contains(node)) || Boolean(popoverRef.current?.contains(node)));
      const closeOutside = (node: EventTarget | null) => {
        if (isInside(node)) return;
        setOpen(false);
        setQuery('');
      };
      const onPointerDown = (e: MouseEvent | PointerEvent) => closeOutside(e.target);
      const onFocusIn = (e: FocusEvent) => closeOutside(e.target);
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('mousedown', onPointerDown, true);
      document.addEventListener('focusin', onFocusIn, true);
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('mousedown', onPointerDown, true);
        document.removeEventListener('focusin', onFocusIn, true);
      };
    }, [open]);

    const openMenu = useCallback(
      (preferLast = false) => {
        if (disabled) return;
        setOpen(true);
        if (filteredStructure.flat.length === 0) {
          setActiveIndex(-1);
          return;
        }
        const firstEnabled = filteredStructure.flat.findIndex((o) => !o.disabled);
        const lastEnabled = [...filteredStructure.flat].reverse().findIndex((o) => !o.disabled);
        if (preferLast && lastEnabled >= 0) {
          setActiveIndex(filteredStructure.flat.length - 1 - lastEnabled);
        } else {
          setActiveIndex(firstEnabled);
        }
      },
      [disabled, filteredStructure.flat],
    );

    const closeMenu = useCallback((restoreFocus: boolean) => {
      setOpen(false);
      setQuery('');
      onSearchChange?.('');
      if (restoreFocus) triggerRef.current?.focus();
    }, [onSearchChange]);

    const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (!open) openMenu(false);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (!open) openMenu(true);
      } else if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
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
        closeMenu(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key === 'Backspace' && query === '' && selectedValues.length > 0) {
        removeValue(selectedValues[selectedValues.length - 1]);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (enabledIndices.length === 0) return;
        const pos = enabledIndices.indexOf(activeIndex);
        if (pos === -1) setActiveIndex(enabledIndices[0]);
        else if (pos < enabledIndices.length - 1) setActiveIndex(enabledIndices[pos + 1]);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (enabledIndices.length === 0) return;
        const pos = enabledIndices.indexOf(activeIndex);
        if (pos === -1) setActiveIndex(enabledIndices[enabledIndices.length - 1]);
        else if (pos > 0) setActiveIndex(enabledIndices[pos - 1]);
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        if (enabledIndices.length > 0) setActiveIndex(enabledIndices[0]);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        if (enabledIndices.length > 0) setActiveIndex(enabledIndices[enabledIndices.length - 1]);
        return;
      }
      if (event.key === 'Enter' || (event.key === ' ' && document.activeElement !== searchInputRef.current)) {
        event.preventDefault();
        event.stopPropagation();
        const candidate = activeIndex >= 0 ? filteredStructure.flat[activeIndex] : undefined;
        if (candidate && !candidate.disabled) {
          toggleValue(candidate);
        }
      }
    };

    const handleSearchInput = (event: React.ChangeEvent<HTMLInputElement>) => {
      const next = event.target.value;
      setQuery(next);
      onSearchChange?.(next);
      setActiveIndex(0);
    };

    const listboxLabelProps = ariaLabelledBy
      ? { 'aria-labelledby': ariaLabelledBy }
      : { 'aria-label': ariaLabel || 'Select people or groups' };
    const activeDescendant =
      activeIndex >= 0 && filteredStructure.flat[activeIndex]
        ? `${listboxId}-opt-${activeIndex}`
        : undefined;

    const inlinePopoverStyle: React.CSSProperties | undefined = geometry
      ? {
          left: geometry.left,
          width: geometry.width,
          maxHeight: geometry.maxHeight,
          ...(geometry.top !== undefined ? { top: geometry.top } : {}),
          ...(geometry.bottom !== undefined ? { bottom: geometry.bottom } : {}),
        }
      : undefined;

    const renderOptionItem = (option: SearchableMultiSelectOption, flatIndex: number) => {
      const isSelected = selectedSet.has(option.value);
      const isActive = flatIndex === activeIndex;
      const optionClasses = [
        'searchable-multi-select-option',
        isActive ? 'searchable-multi-select-option--active' : '',
        isSelected ? 'searchable-multi-select-option--selected' : '',
        option.disabled ? 'searchable-multi-select-option--disabled' : '',
      ].filter(Boolean).join(' ');

      return (
        <li
          key={`${flatIndex}-${option.value}`}
          id={`${listboxId}-opt-${flatIndex}`}
          role="option"
          aria-selected={isSelected}
          aria-disabled={option.disabled ? true : undefined}
          className={optionClasses}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => { if (!option.disabled) setActiveIndex(flatIndex); }}
          onClick={() => toggleValue(option)}
        >
          <span className="searchable-multi-select-option-checkbox" aria-hidden="true">
            {isSelected && <Check size={16} />}
          </span>
          <span className="searchable-multi-select-option-body">
            <span className="searchable-multi-select-option-label">{option.label}</span>
            {option.description && (
              <span className="searchable-multi-select-option-desc">{option.description}</span>
            )}
          </span>
          {option.badge && (
            <span className="searchable-multi-select-option-badge">{option.badge}</span>
          )}
        </li>
      );
    };

    const hasMatches = filteredStructure.flat.length > 0;
    const popoverNode = open && !disabled ? (
      <div
        ref={popoverRef}
        role="region"
        aria-label={`${ariaLabel || 'Share target'} options`}
        className="searchable-multi-select-popover"
        style={inlinePopoverStyle}
        onKeyDown={onPopoverKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="searchable-multi-select-search">
          <Search size={16} className="searchable-multi-select-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="searchable-multi-select-search-input"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            aria-controls={listboxId}
            aria-activedescendant={activeDescendant}
            autoComplete="off"
            onChange={handleSearchInput}
          />
        </div>
        <ul
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          aria-multiselectable="true"
          className="searchable-multi-select-list"
          hidden={!hasMatches || loading}
          {...listboxLabelProps}
        >
          {filteredStructure.topItems.map(({ option, flatIndex }) => renderOptionItem(option, flatIndex))}
          {filteredStructure.groupItems.map((group, groupIdx) => {
            const headingId = `${groupIdPrefix}-grp-${groupIdx}`;
            return (
              <li key={group.key} role="presentation" className="searchable-multi-select-group">
                <div role="group" aria-labelledby={headingId}>
                  <div id={headingId} role="presentation" className="searchable-multi-select-group-label">
                    {group.kind === 'group' ? <Users size={16} aria-hidden="true" /> : <User size={16} aria-hidden="true" />}
                    <span>{group.label}</span>
                  </div>
                  <ul role="presentation" className="searchable-multi-select-group-list">
                    {group.items.map(({ option, flatIndex }) => renderOptionItem(option, flatIndex))}
                  </ul>
                </div>
              </li>
            );
          })}
        </ul>
        {loading && (
          <div className="searchable-multi-select-empty" role="status">
            Loading directory targets...
          </div>
        )}
        {!loading && !hasMatches && (
          <div className="searchable-multi-select-empty" role="status">
            {emptyMessage}
          </div>
        )}
      </div>
    ) : null;

    return (
      <div ref={rootRef} className={['searchable-multi-select', className].filter(Boolean).join(' ')}>
        {ariaLabel && !ariaLabelledBy && (
          <span id={srLabelId} className="sr-only">
            {ariaLabel}
          </span>
        )}
        {selectedValues.length > 0 && (
          <ul className="searchable-multi-select-chips" aria-label="Selected targets">
            {selectedValues.map((val) => {
              const opt = optionByValue.get(val);
              const label = opt?.label ?? val;
              return (
                <li key={val} className="searchable-multi-select-chip">
                  <span className="searchable-multi-select-chip-icon" aria-hidden="true">
                    {opt?.kind === 'group' ? <Users size={16} /> : <User size={16} />}
                  </span>
                  <span className="searchable-multi-select-chip-label">{label}</span>
                  <button
                    type="button"
                    className="searchable-multi-select-chip-remove"
                    aria-label={`Remove ${label}`}
                    onClick={() => removeValue(val)}
                    disabled={disabled}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <button
          ref={mergeSelectRefs(triggerRef, forwardedRef)}
          id={controlId}
          type="button"
          className="searchable-multi-select-trigger"
          disabled={disabled}
          data-testid={dataTestId}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-labelledby={ariaLabelledBy || (ariaLabel ? srLabelId : undefined)}
          onClick={() => (open ? closeMenu(false) : openMenu(false))}
          onKeyDown={onTriggerKeyDown}
        >
          <span className="searchable-multi-select-trigger-text">
            {selectedValues.length > 0
              ? `${selectedValues.length} selected \u2014 add more...`
              : placeholder}
          </span>
          <ChevronDown size={16} className="searchable-multi-select-chevron" aria-hidden="true" />
        </button>
        {popoverNode
          ? typeof document !== 'undefined' && document.body
            ? createPortal(popoverNode, document.body)
            : popoverNode
          : null}
      </div>
    );
  },
);

SearchableMultiSelect.displayName = 'SearchableMultiSelect';
