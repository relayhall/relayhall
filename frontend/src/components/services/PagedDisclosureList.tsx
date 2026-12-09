import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '../Button';
import './PagedDisclosureList.css';

export interface RoleOption {
  value: string;
  label: string;
}

export interface PagedDisclosureListProps<T> {
  title: string;
  items: T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => React.ReactNode;
  filterText?: (item: T) => string;
  searchPlaceholder?: string;
  roleValue?: (item: T) => string | undefined;
  roleOptions?: RoleOption[];
  tone?: 'warning' | 'neutral';
  pageSize?: number;
  listClassName?: string;
  testId?: string;
}

const DEFAULT_PAGE_SIZE = 20;

/**
 * Collapsible, searchable, role-filterable, paginated disclosure block used across
 * Admin Services preflight and Gateway border lists so large boards stay fast.
 */
export function PagedDisclosureList<T>({
  title,
  items,
  itemKey,
  renderItem,
  filterText,
  searchPlaceholder = 'Filter items...',
  roleValue,
  roleOptions,
  tone = 'neutral',
  pageSize = DEFAULT_PAGE_SIZE,
  listClassName = 'pdl-list',
  testId,
}: PagedDisclosureListProps<T>): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    if (!open) return items;
    const normalized = query.trim().toLowerCase();
    return items.filter((item) => {
      if (roleValue && roleFilter !== 'all' && roleValue(item) !== roleFilter) {
        return false;
      }
      if (!normalized || !filterText) return true;
      return filterText(item).toLowerCase().includes(normalized);
    });
  }, [open, items, query, roleFilter, roleValue, filterText]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  const end = Math.min(start + pageSize, filtered.length);
  const visibleItems = open ? filtered.slice(start, end) : [];
  const hasFilters = Boolean(filterText || (roleValue && roleOptions && roleOptions.length > 0));

  return (
    <div
      className={`pdl-card${tone === 'warning' ? ' pdl-card--warning' : ''}`}
      data-testid={testId}
    >
      <button
        type="button"
        className="pdl-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="pdl-toggle-main">
          <span className="pdl-title">{title}</span>
          <span
            className={`pdl-badge${tone === 'warning' && items.length > 0 ? ' pdl-badge--warning' : ''}`}
          >
            {items.length}
          </span>
        </span>
        <span className="pdl-toggle-action">
          <span>{open ? 'Hide items' : 'Review items'}</span>
          {open ? (
            <ChevronDown size={16} aria-hidden="true" />
          ) : (
            <ChevronRight size={16} aria-hidden="true" />
          )}
        </span>
      </button>

      {open && (
        <div className="pdl-body">
          {hasFilters && (
            <div className="pdl-toolbar">
              {filterText && (
                <input
                  type="search"
                  className="pdl-search"
                  aria-label={`Filter ${title}`}
                  placeholder={searchPlaceholder}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(1);
                  }}
                />
              )}
              {roleValue && roleOptions && roleOptions.length > 0 && (
                <select
                  className="pdl-select"
                  aria-label={`Filter ${title} by role`}
                  value={roleFilter}
                  onChange={(e) => {
                    setRoleFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="all">All roles</option>
                  {roleOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {visibleItems.length === 0 ? (
            <p className="pdl-empty">No matching items.</p>
          ) : (
            <ul className={listClassName}>
              {visibleItems.map((item) => (
                <React.Fragment key={itemKey(item)}>{renderItem(item)}</React.Fragment>
              ))}
            </ul>
          )}

          {(filtered.length > pageSize || query.trim() !== '' || roleFilter !== 'all') && (
            <div className="pdl-pagination">
              <span className="pdl-page-info">
                {filtered.length === 0
                  ? `Showing 0 of ${items.length}`
                  : `Showing ${start + 1}\u2013${end} of ${filtered.length}`}
              </span>
              {totalPages > 1 && (
                <div className="pdl-page-buttons">
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    disabled={safePage <= 1}
                    onClick={() => setPage(Math.max(1, safePage - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage(Math.min(totalPages, safePage + 1))}
                  >
                    Next
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
