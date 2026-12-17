import React from 'react';
import { ChevronRight } from 'lucide-react';
import './KpiGrid.css';

export type KpiTone = 'neutral' | 'brand' | 'idea' | 'positive' | 'notice' | 'danger';

export interface KpiTileItem {
  key: string;
  label: string;
  value: React.ReactNode;
  unit?: string;
  detail?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: KpiTone;
  title?: string;
  onClick?: () => void;
  ariaLabel?: string;
}

export interface KpiGridProps {
  items: readonly KpiTileItem[];
  ariaLabel: string;
  /** `'6'` enforces `6 -> 3x2 -> 2x3` container reflow; `'auto'` uses min-width fit. */
  columns?: 6 | 'auto';
  className?: string;
}

function tileBody(item: KpiTileItem) {
  const toneClass = item.tone ? ` rh-kpi-icon--${item.tone}` : '';
  return (
    <>
      <div className="rh-kpi-top">
        <div className="rh-kpi-value-line">
          <span className="rh-kpi-value" title={item.title}>{item.value}</span>
          {item.unit ? <span className="rh-kpi-unit">{' '}{item.unit}</span> : null}
        </div>
        {item.icon ? (
          <span className={`rh-kpi-icon${toneClass}`} aria-hidden="true">
            {item.icon}
          </span>
        ) : null}
      </div>
      <div className="rh-kpi-meta">
        <span className="rh-kpi-label" title={item.label}>
          {item.label}
        </span>
        {item.detail ? (
          <div className="rh-kpi-detail-row">
            <span className="rh-kpi-detail" title={typeof item.detail === 'string' ? item.detail : undefined}>
              {item.detail}
            </span>
            {item.onClick ? (
              <ChevronRight size={16} className="rh-kpi-chevron" aria-hidden="true" />
            ) : null}
          </div>
        ) : item.onClick ? (
          <div className="rh-kpi-detail-row">
            <span className="rh-kpi-detail">View list</span>
            <ChevronRight size={16} className="rh-kpi-chevron" aria-hidden="true" />
          </div>
        ) : null}
      </div>
    </>
  );
}

export const KpiGrid: React.FC<KpiGridProps> = ({
  items,
  ariaLabel,
  columns = 'auto',
  className,
}) => {
  const layoutClass = columns === 6 ? 'rh-kpi-grid--six' : 'rh-kpi-grid--auto';
  return (
    <div className={`rh-kpi-grid-wrap${className ? ` ${className}` : ''}`}>
      <div className={`rh-kpi-grid ${layoutClass}`} role="region" aria-label={ariaLabel}>
        {items.map((item) => (
          <div key={item.key} className="rh-kpi-slot">
            {item.onClick ? (
              <button
                type="button"
                className="rh-kpi-tile rh-kpi-tile--interactive"
                title={item.title ?? item.label}
                aria-label={item.ariaLabel ?? `${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ''}`}
                onClick={item.onClick}
              >
                {tileBody(item)}
              </button>
            ) : (
              <div className="rh-kpi-tile" title={item.title}>
                {tileBody(item)}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
