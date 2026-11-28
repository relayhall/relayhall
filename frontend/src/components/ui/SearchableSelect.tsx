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
import { Check, ChevronDown, Search } from 'lucide-react';
import {
  computePopoverGeometry,
  matchesSelectFilter,
  mergeSelectRefs,
  type PopoverGeometry,
  type SearchableSelectGroup,
  type SearchableSelectOption,
} from './searchableSelectShared';
export type { SearchableSelectGroup, SearchableSelectOption } from './searchableSelectShared';
import './SearchableSelect.css';

export interface SearchableSelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options?: readonly SearchableSelectOption[];
  groups?: readonly SearchableSelectGroup[];
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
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



/**
 * Control-kit searchable select (E939 / UI-SEARCHABLE-SELECTS): a button
 * disclosure (`aria-haspopup="listbox"`) opening a viewport-clamped popover
 * with a live search box and an ARIA single-select listbox, supporting both
 * top-level options and optgroup-style named groups without rendering any
 * duplicate hidden native select element.
 */
export const SearchableSelect = React.forwardRef<HTMLButtonElement, SearchableSelectProps>(
  (
    {
      id,
      value,
      onChange,
      options = [],
      groups = [],
      disabled = false,
      required = false,
      placeholder = '',
      searchPlaceholder = 'Search…',
      emptyMessage = 'No matching options',
      size = 'compact',
      className = '',
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      'aria-describedby': ariaDescribedBy,
      title,
      'data-testid': dataTestId,
    },
    forwardedRef,
  ) => {
    const generatedId = useId();
    const controlId = id ?? generatedId;
    const valueId = useId();
    const srLabelId = useId();
    const autoLabelId = useId();
    const listboxId = useId();
    const groupIdPrefix = useId();

    const rootRef = useRef<HTMLSpanElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const listboxRef = useRef<HTMLUListElement>(null);

    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [activeIndex, setActiveIndex] = useState(-1);
    const [geometry, setGeometry] = useState<PopoverGeometry | null>(null);
    const [pairedLabelInfo, setPairedLabelInfo] = useState<{ id: string; text: string } | null>(null);

    const allOptions = useMemo(() => {
      const flat: SearchableSelectOption[] = [...options];
      for (const group of groups) {
        flat.push(...group.options);
      }
      return flat;
    }, [options, groups]);

    const selectedOption = useMemo(
      () => allOptions.find((opt) => opt.value === value),
      [allOptions, value],
    );

    const displayLabel = selectedOption ? selectedOption.label : placeholder;
    const needle = query.trim().toLowerCase();

    const filteredStructure = useMemo(() => {
      const flat: SearchableSelectOption[] = [];
      const topItems: Array<{ option: SearchableSelectOption; flatIndex: number }> = [];
      for (const opt of options) {
        if (matchesSelectFilter(opt, null, needle)) {
          topItems.push({ option: opt, flatIndex: flat.length });
          flat.push(opt);
        }
      }
      const groupItems: Array<{
        key: string;
        label: string;
        items: Array<{ option: SearchableSelectOption; flatIndex: number }>;
      }> = [];
      groups.forEach((group, groupIdx) => {
        const kept: Array<{ option: SearchableSelectOption; flatIndex: number }> = [];
        for (const opt of group.options) {
          if (matchesSelectFilter(opt, group.label, needle)) {
            kept.push({ option: opt, flatIndex: flat.length });
            flat.push(opt);
          }
        }
        if (kept.length > 0) {
          groupItems.push({
            key: `${groupIdx}-${group.label}`,
            label: group.label,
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

    // Pair with an associated <label htmlFor={id}> or wrapping <label> so the
    // trigger exposes BOTH its field label and the current selected option.
    useLayoutEffect(() => {
      if (ariaLabel || ariaLabelledBy || typeof document === 'undefined') {
        setPairedLabelInfo(null);
        return undefined;
      }
      const labels = Array.from(document.querySelectorAll('label'));
      const external = labels.find((lbl) => lbl.htmlFor === controlId);
      const wrapping = triggerRef.current?.closest('label') ?? null;
      const targetLabel = external ?? wrapping;
      if (!targetLabel) {
        setPairedLabelInfo(null);
        return undefined;
      }
      let assignedId = false;
      if (!targetLabel.id) {
        targetLabel.id = autoLabelId;
        assignedId = true;
      }
      const clone = targetLabel.cloneNode(true) as HTMLElement;
      clone.querySelectorAll('.form-searchable-select').forEach((node) => node.remove());
      const text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
      setPairedLabelInfo({ id: targetLabel.id, text });
      return () => {
        if (assignedId && targetLabel.id === autoLabelId) {
          targetLabel.removeAttribute('id');
        }
      };
    }, [ariaLabel, ariaLabelledBy, autoLabelId, controlId]);

    useEffect(() => {
      if (disabled && open) {
        setOpen(false);
        setQuery('');
      }
    }, [disabled, open]);

    const defaultActiveIndex = useCallback(
      (list: readonly SearchableSelectOption[], preferSelected: boolean): number => {
        if (preferSelected) {
          const idx = list.findIndex((opt) => opt.value === value && !opt.disabled);
          if (idx >= 0) return idx;
        }
        return list.findIndex((opt) => !opt.disabled);
      },
      [value],
    );

    const openMenu = useCallback(
      (preferLast = false) => {
        if (disabled) return;
        setQuery('');
        setOpen(true);
        if (preferLast) {
          for (let i = allOptions.length - 1; i >= 0; i -= 1) {
            if (!allOptions[i].disabled) {
              setActiveIndex(i);
              return;
            }
          }
          setActiveIndex(-1);
        } else {
          setActiveIndex(defaultActiveIndex(allOptions, true));
        }
      },
      [allOptions, defaultActiveIndex, disabled],
    );

    const closeMenu = useCallback((restoreFocus: boolean) => {
      setOpen(false);
      setQuery('');
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    }, []);

    const selectOption = useCallback(
      (option: SearchableSelectOption) => {
        if (option.disabled) return;
        setOpen(false);
        setQuery('');
        if (option.value !== value) {
          onChange(option.value);
        }
        triggerRef.current?.focus();
      },
      [onChange, value],
    );

    // Focus the search input immediately on open.
    useEffect(() => {
      if (!open) return;
      searchInputRef.current?.focus({ preventScroll: true });
    }, [open]);

    // Keep the active option scrolled into view when navigating by keyboard.
    useEffect(() => {
      if (!open || activeIndex < 0 || typeof document === 'undefined') return;
      const optionEl = document.getElementById(`${listboxId}-opt-${activeIndex}`);
      optionEl?.scrollIntoView?.({ block: 'nearest' });
    }, [open, activeIndex, listboxId]);

    // Compute fixed viewport-aware placement so cards/modals/containers never clip the menu.
    const updatePosition = useCallback(() => {
      if (!triggerRef.current) return;
      const next = computePopoverGeometry(triggerRef.current);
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

    // Dismiss on outside pointer press or focus moving outside trigger + popover.
    useEffect(() => {
      if (!open || typeof document === 'undefined') return undefined;
      const isInside = (node: EventTarget | null) =>
        node instanceof Node &&
        (Boolean(rootRef.current?.contains(node)) || Boolean(popoverRef.current?.contains(node)));

      const onPointerDown = (event: MouseEvent | PointerEvent) => {
        if (isInside(event.target)) return;
        setOpen(false);
        setQuery('');
      };
      const onFocusIn = (event: FocusEvent) => {
        if (isInside(event.target)) return;
        setOpen(false);
        setQuery('');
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
        setOpen(false);
        setQuery('');
        triggerRef.current?.focus();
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
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        const candidate = activeIndex >= 0 ? filteredStructure.flat[activeIndex] : undefined;
        if (candidate && !candidate.disabled) {
          selectOption(candidate);
        }
      }
    };

    const handleSearchChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      const nextQuery = event.target.value;
      setQuery(nextQuery);
      const nextNeedle = nextQuery.trim().toLowerCase();
      const nextFlat: SearchableSelectOption[] = [];
      for (const opt of options) {
        if (matchesSelectFilter(opt, null, nextNeedle)) nextFlat.push(opt);
      }
      for (const group of groups) {
        for (const opt of group.options) {
          if (matchesSelectFilter(opt, group.label, nextNeedle)) nextFlat.push(opt);
        }
      }
      setActiveIndex(defaultActiveIndex(nextFlat, nextNeedle === ''));
    };

    const onPopoverBlur = (event: React.FocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (!next || !(next instanceof Node)) return;
      if (rootRef.current?.contains(next) || popoverRef.current?.contains(next)) return;
      setOpen(false);
      setQuery('');
    };

    let triggerAriaLabelledBy: string | undefined;
    let listboxLabelProps: { 'aria-labelledby'?: string; 'aria-label'?: string };
    let fieldLabelText = ariaLabel ?? '';

    if (ariaLabelledBy) {
      triggerAriaLabelledBy = `${ariaLabelledBy} ${valueId}`;
      listboxLabelProps = { 'aria-labelledby': ariaLabelledBy };
    } else if (ariaLabel) {
      triggerAriaLabelledBy = `${srLabelId} ${valueId}`;
      listboxLabelProps = { 'aria-label': ariaLabel };
    } else if (pairedLabelInfo) {
      triggerAriaLabelledBy = `${pairedLabelInfo.id} ${valueId}`;
      fieldLabelText = pairedLabelInfo.text;
      listboxLabelProps = { 'aria-label': fieldLabelText || 'Options' };
    } else {
      triggerAriaLabelledBy = undefined;
      listboxLabelProps = { 'aria-label': 'Options' };
    }

    const searchInputAriaLabel = fieldLabelText ? `Search ${fieldLabelText}` : 'Search options';
    const popoverRegionLabel = fieldLabelText ? `${fieldLabelText} options` : 'Select options';
    const activeDescendant =
      activeIndex >= 0 && filteredStructure.flat[activeIndex]
        ? `${listboxId}-opt-${activeIndex}`
        : undefined;

    const renderOptionItem = (option: SearchableSelectOption, flatIndex: number) => {
      const isSelected = option.value === value;
      const isActive = flatIndex === activeIndex;
      const optionClasses = [
        'form-searchable-select-option',
        isActive ? 'form-searchable-select-option--active' : '',
        isSelected ? 'form-searchable-select-option--selected' : '',
        option.disabled ? 'form-searchable-select-option--disabled' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return (
        <li
          key={`${flatIndex}-${option.value}`}
          id={`${listboxId}-opt-${flatIndex}`}
          role="option"
          aria-selected={isSelected}
          aria-disabled={option.disabled ? true : undefined}
          className={optionClasses}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => {
            if (!option.disabled) setActiveIndex(flatIndex);
          }}
          onClick={() => selectOption(option)}
        >
          <span className="form-searchable-select-option-label">{option.label}</span>
          {isSelected && (
            <Check size={16} className="form-searchable-select-option-check" aria-hidden="true" />
          )}
        </li>
      );
    };

    const triggerClasses = [
      'form-searchable-select-trigger',
      size === 'standard' ? 'form-searchable-select-trigger--standard' : '',
      !selectedOption ? 'form-searchable-select-trigger--placeholder' : '',
      className,
    ]
      .filter(Boolean)
      .join(' ');

    const inlinePopoverStyle: React.CSSProperties | undefined = geometry
      ? {
          left: geometry.left,
          width: geometry.width,
          maxHeight: geometry.maxHeight,
          ...(geometry.top !== undefined ? { top: geometry.top } : {}),
          ...(geometry.bottom !== undefined ? { bottom: geometry.bottom } : {}),
        }
      : undefined;

    const hasMatches = filteredStructure.flat.length > 0;

    const popoverNode = open && !disabled ? (
      <div
        ref={popoverRef}
        role="region"
        aria-label={popoverRegionLabel}
        className="form-searchable-select-popover"
        style={inlinePopoverStyle}
        onKeyDown={onPopoverKeyDown}
        onBlur={onPopoverBlur}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="form-searchable-select-search">
          <Search size={16} className="form-searchable-select-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="form-searchable-select-search-input"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={searchInputAriaLabel}
            aria-controls={listboxId}
            aria-activedescendant={activeDescendant}
            autoComplete="off"
            onChange={handleSearchChange}
          />
        </div>
        <ul
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          aria-multiselectable="false"
          className="form-searchable-select-list"
          hidden={!hasMatches}
          {...listboxLabelProps}
        >
          {filteredStructure.topItems.map(({ option, flatIndex }) =>
            renderOptionItem(option, flatIndex),
          )}
          {filteredStructure.groupItems.map((group, groupIdx) => {
            const headingId = `${groupIdPrefix}-grp-${groupIdx}`;
            return (
              <li key={group.key} role="presentation" className="form-searchable-select-group">
                <div role="group" aria-labelledby={headingId}>
                  <div
                    id={headingId}
                    role="presentation"
                    className="form-searchable-select-group-label"
                  >
                    {group.label}
                  </div>
                  <ul role="presentation" className="form-searchable-select-group-list">
                    {group.items.map(({ option, flatIndex }) =>
                      renderOptionItem(option, flatIndex),
                    )}
                  </ul>
                </div>
              </li>
            );
          })}
        </ul>
        {!hasMatches && (
          <div role="status" className="form-searchable-select-empty">
            {emptyMessage}
          </div>
        )}
      </div>
    ) : null;

    return (
      <span ref={rootRef} className="form-searchable-select">
        {ariaLabel && !ariaLabelledBy && (
          <span id={srLabelId} className="sr-only">
            {ariaLabel}
          </span>
        )}
        <button
          ref={mergeSelectRefs(triggerRef, forwardedRef)}
          id={controlId}
          type="button"
          className={triggerClasses}
          disabled={disabled}
          data-required={required ? 'true' : undefined}
          data-value={value}
          data-testid={dataTestId}
          title={title}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-labelledby={triggerAriaLabelledBy}
          aria-describedby={ariaDescribedBy}
          onClick={() => (open ? closeMenu(false) : openMenu(false))}
          onKeyDown={onTriggerKeyDown}
        >
          <span id={valueId} className="form-searchable-select-value">
            {displayLabel}
          </span>
          <ChevronDown size={16} className="form-searchable-select-chevron" aria-hidden="true" />
        </button>
        {popoverNode
          ? typeof document !== 'undefined' && document.body
            ? createPortal(popoverNode, document.body)
            : popoverNode
          : null}
      </span>
    );
  },
);

SearchableSelect.displayName = 'SearchableSelect';
