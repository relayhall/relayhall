import { isValidElement, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { MoreHorizontal, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '../Button';
import './PageHeader.css';

export interface PageHeaderAction {
  id: string;
  label: string;
  icon?: ReactNode;
  onClick?: () => void;
  to?: string;
  href?: string;
  disabled?: boolean;
  active?: boolean;
  title?: string;
  ariaLabel?: string;
}

export interface PageHeaderFilterChip {
  id: string;
  label: string;
  onRemove: () => void;
}

export interface PageHeaderFiltersConfig {
  open: boolean;
  onToggle: () => void;
  activeCount?: number;
  panelId: string;
  label?: string;
  activeChips?: PageHeaderFilterChip[];
  onClearAll?: () => void;
  children: ReactNode;
}

export interface PageHeaderProps {
  icon?: ReactNode;
  eyebrow?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  subtitle?: ReactNode;
  className?: string;
  titleClassName?: string;
  actionsClassName?: string;
  secondaryActions?: PageHeaderAction[];
  extraActions?: ReactNode;
  primaryAction?: ReactNode;
  filters?: PageHeaderFiltersConfig;
  below?: ReactNode;
  /** Reserves calc(14px + 44px + var(--space-3)) top clearance below 1280px when parent container does not already clear fixed mobile chrome. */
  chromeClearance?: boolean;
  /** Optional explicit override for deterministic testing of progressive folding. */
  forcedVisibleSecondaryCount?: number;
}

const DEFAULT_GAP_PX = 8;
const DEFAULT_MORE_WIDTH_PX = 88;
const DEFAULT_ITEM_WIDTH_PX = 128;

export function computeVisibleHeaderActionCount(
  availableWidth: number,
  itemWidths: readonly number[],
  moreButtonWidth = DEFAULT_MORE_WIDTH_PX,
  gapPx = DEFAULT_GAP_PX,
): number {
  if (itemWidths.length === 0 || availableWidth <= 0) {
    return itemWidths.length;
  }

  const totalIfAllVisible =
    itemWidths.reduce((sum, width) => sum + width, 0) +
    Math.max(0, itemWidths.length - 1) * gapPx;
  if (totalIfAllVisible <= availableWidth) {
    return itemWidths.length;
  }

  for (let count = itemWidths.length - 1; count >= 0; count -= 1) {
    const visibleSum = itemWidths.slice(0, count).reduce((sum, width) => sum + width, 0);
    const gaps = count * gapPx;
    if (visibleSum + gaps + moreButtonWidth <= availableWidth) {
      return count;
    }
  }
  return 0;
}

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function PageHeader({
  icon,
  eyebrow,
  title,
  meta,
  subtitle,
  className,
  titleClassName,
  actionsClassName,
  secondaryActions = [],
  extraActions,
  primaryAction,
  filters,
  below,
  chromeClearance = false,
  forcedVisibleSecondaryCount,
}: PageHeaderProps) {
  const inRouter = useInRouterContext();
  const rowRef = useRef<HTMLDivElement>(null);
  const titleWrapRef = useRef<HTMLDivElement>(null);
  const fixedActionsRef = useRef<HTMLDivElement>(null);
  const overflowWrapRef = useRef<HTMLDivElement>(null);
  const filterWrapRef = useRef<HTMLSpanElement>(null);
  const measuredWidthsRef = useRef<Map<string, number>>(new Map());
  const secondaryActionElsRef = useRef<Map<string, HTMLElement>>(new Map());

  const [visibleCount, setVisibleCount] = useState<number>(() =>
    forcedVisibleSecondaryCount !== undefined
      ? Math.max(0, Math.min(secondaryActions.length, forcedVisibleSecondaryCount))
      : secondaryActions.length,
  );
  const [overflowOpen, setOverflowOpen] = useState(false);

  const secondaryKey = useMemo(
    () => secondaryActions.map((action) => `${action.id}:${action.label}`).join('|'),
    [secondaryActions],
  );

  const recomputeVisibleCount = useCallback(() => {
    if (forcedVisibleSecondaryCount !== undefined) {
      setVisibleCount(Math.max(0, Math.min(secondaryActions.length, forcedVisibleSecondaryCount)));
      return;
    }
    if (secondaryActions.length === 0) {
      setVisibleCount(0);
      return;
    }

    const rowEl = rowRef.current;
    if (!rowEl || rowEl.clientWidth <= 0) {
      setVisibleCount(secondaryActions.length);
      return;
    }

    for (const action of secondaryActions) {
      const el = secondaryActionElsRef.current.get(action.id);
      if (el && el.offsetWidth > 0) {
        measuredWidthsRef.current.set(action.id, el.offsetWidth);
      }
    }

    const rowWidth = rowEl.clientWidth;
    const titleWidth = titleWrapRef.current
      ? Math.min(rowWidth * 0.55, Math.max(220, titleWrapRef.current.scrollWidth))
      : 220;
    const fixedWidth = fixedActionsRef.current?.offsetWidth ?? 0;
    const availableForSecondary = rowWidth < 768
      ? Math.max(0, rowWidth - fixedWidth - DEFAULT_GAP_PX * 2)
      : Math.max(0, rowWidth - titleWidth - fixedWidth - DEFAULT_GAP_PX * 3);

    const widths = secondaryActions.map(
      (action) => measuredWidthsRef.current.get(action.id) ?? DEFAULT_ITEM_WIDTH_PX,
    );
    const next = computeVisibleHeaderActionCount(availableForSecondary, widths);
    setVisibleCount((prev) => (prev === next ? prev : next));
  }, [forcedVisibleSecondaryCount, secondaryActions]);

  useLayoutEffect(() => {
    recomputeVisibleCount();
  }, [recomputeVisibleCount, secondaryKey]);

  useEffect(() => {
    const rowEl = rowRef.current;
    if (!rowEl || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      recomputeVisibleCount();
    });
    observer.observe(rowEl);
    return () => observer.disconnect();
  }, [recomputeVisibleCount]);

  const effectiveVisibleCount = forcedVisibleSecondaryCount !== undefined
    ? Math.max(0, Math.min(secondaryActions.length, forcedVisibleSecondaryCount))
    : Math.min(visibleCount, secondaryActions.length);

  const visibleSecondary = secondaryActions.slice(0, effectiveVisibleCount);
  const overflowSecondary = secondaryActions.slice(effectiveVisibleCount);

  useEffect(() => {
    if (overflowSecondary.length === 0 && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [overflowOpen, overflowSecondary.length]);

  useEffect(() => {
    if (!overflowOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (overflowWrapRef.current && !overflowWrapRef.current.contains(event.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOverflowOpen(false);
        overflowWrapRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [overflowOpen]);

  const handleDrawerKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && filters?.open) {
      event.stopPropagation();
      filters.onToggle();
      filterWrapRef.current?.querySelector('button')?.focus();
    }
  };

  const renderVisibleAction = (action: PageHeaderAction) => {
    const setNodeRef = (el: HTMLElement | null) => {
      if (el) secondaryActionElsRef.current.set(action.id, el);
      else secondaryActionElsRef.current.delete(action.id);
    };

    if (action.to && inRouter) {
      return (
        <span key={action.id} ref={setNodeRef}>
          <Link
            to={action.to}
            className={cx('btn btn-secondary btn-compact', action.active && 'rh-page-header-action--active')}
            aria-label={action.ariaLabel}
            title={action.title}
          >
            {action.icon && <span className="btn-icon">{action.icon}</span>}
            <span>{action.label}</span>
          </Link>
        </span>
      );
    }

    if (action.href) {
      return (
        <span key={action.id} ref={setNodeRef}>
          <a
            href={action.href}
            className="btn btn-secondary btn-compact"
            aria-label={action.ariaLabel}
            title={action.title}
            target="_blank"
            rel="noreferrer noopener"
          >
            {action.icon && <span className="btn-icon">{action.icon}</span>}
            <span>{action.label}</span>
          </a>
        </span>
      );
    }

    return (
      <span key={action.id} ref={setNodeRef}>
        <Button
          variant={action.active ? 'primary' : 'secondary'}
          size="compact"
          icon={action.icon}
          disabled={action.disabled}
          ariaPressed={action.active !== undefined ? action.active : undefined}
          ariaLabel={action.ariaLabel}
          title={action.title}
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      </span>
    );
  };

  const renderOverflowItem = (action: PageHeaderAction) => {
    if (action.to && inRouter) {
      return (
        <Link
          key={action.id}
          role="menuitem"
          to={action.to}
          className="rh-page-header-menu-item"
          onClick={() => setOverflowOpen(false)}
        >
          {action.icon}
          <span>{action.label}</span>
        </Link>
      );
    }

    if (action.href) {
      return (
        <a
          key={action.id}
          role="menuitem"
          href={action.href}
          target="_blank"
          rel="noreferrer noopener"
          className="rh-page-header-menu-item"
          onClick={() => setOverflowOpen(false)}
        >
          {action.icon}
          <span>{action.label}</span>
        </a>
      );
    }

    return (
      <button
        key={action.id}
        type="button"
        role="menuitem"
        className="rh-page-header-menu-item"
        disabled={action.disabled}
        aria-pressed={action.active !== undefined ? action.active : undefined}
        onClick={() => {
          setOverflowOpen(false);
          action.onClick?.();
        }}
      >
        {action.icon}
        <span>{action.label}</span>
      </button>
    );
  };

  const filterActiveCount = filters?.activeCount ?? 0;
  const activeChips = filters?.activeChips ?? [];

  return (
    <header
      className={cx('rh-page-header', chromeClearance && 'rh-page-header--clear-chrome', className)}
      data-rh-page-header="true"
    >
      <div className="rh-page-header-row" ref={rowRef}>
        <div className={cx('rh-page-header-title-wrap', titleClassName)} ref={titleWrapRef}>
          {eyebrow && <p className="rh-page-header-eyebrow">{eyebrow}</p>}
          <div className="rh-page-header-heading-line">
            {icon && <span className="rh-page-header-icon" aria-hidden="true">{icon}</span>}
            {isValidElement(title) && title.type === 'h1' ? title : <h1>{title}</h1>}
            {meta && <span className="rh-page-header-meta">{meta}</span>}
          </div>
          {subtitle && <div className="rh-page-header-subtitle">{subtitle}</div>}
        </div>

        {(visibleSecondary.length > 0 || overflowSecondary.length > 0 || extraActions || filters || primaryAction) && (
          <div className={cx('rh-page-header-actions', actionsClassName)}>
            {visibleSecondary.length > 0 && (
              <div className="rh-page-header-secondary-group">
                {visibleSecondary.map(renderVisibleAction)}
              </div>
            )}

            <div className="rh-page-header-secondary-group" ref={fixedActionsRef}>
              {extraActions}

              {overflowSecondary.length > 0 && (
                <div className="rh-page-header-overflow" ref={overflowWrapRef}>
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={<MoreHorizontal size={16} aria-hidden="true" />}
                    ariaHaspopup="menu"
                    ariaExpanded={overflowOpen}
                    ariaLabel="More actions"
                    onClick={() => setOverflowOpen((prev) => !prev)}
                  >
                    More
                  </Button>
                  {overflowOpen && (
                    <div
                      role="menu"
                      aria-label="More actions"
                      className="rh-page-header-menu"
                    >
                      {overflowSecondary.map(renderOverflowItem)}
                    </div>
                  )}
                </div>
              )}

              {filters && (
                <span ref={filterWrapRef}>
                  <Button
                    variant={filters.open || filterActiveCount > 0 ? 'primary' : 'secondary'}
                    size="compact"
                    icon={<SlidersHorizontal size={16} aria-hidden="true" />}
                    ariaExpanded={filters.open}
                    ariaControls={filters.panelId}
                    ariaLabel={filterActiveCount > 0 ? `${filters.label ?? 'Filters'} (${filterActiveCount} active)` : (filters.label ?? 'Filters')}
                    onClick={filters.onToggle}
                  >
                    {filters.label ?? 'Filters'}
                    {filterActiveCount > 0 && (
                      <span className="rh-page-header-badge" aria-hidden="true">{filterActiveCount}</span>
                    )}
                  </Button>
                </span>
              )}

              {primaryAction}
            </div>
          </div>
        )}
      </div>

      {activeChips.length > 0 && (
        <div className="rh-page-header-chips" role="list" aria-label="Active filters">
          {activeChips.map((chip) => (
            <span key={chip.id} className="rh-page-header-chip" role="listitem">
              <span>{chip.label}</span>
              <button
                type="button"
                className="rh-page-header-chip-clear"
                aria-label={`Remove filter: ${chip.label}`}
                onClick={chip.onRemove}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </span>
          ))}
          {filters?.onClearAll && (
            <button
              type="button"
              className="rh-page-header-chips-reset"
              onClick={filters.onClearAll}
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      {filters?.open && (
        <section
          id={filters.panelId}
          className="rh-page-header-drawer"
          aria-label={filters.label ?? 'Filters'}
          onKeyDown={handleDrawerKeyDown}
        >
          {filters.children}
        </section>
      )}

      {below}
    </header>
  );
}
