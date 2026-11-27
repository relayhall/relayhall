import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FileText, X } from 'lucide-react';

import { useFocusTrap } from '../../hooks/useFocusTrap';
import { IconButton } from '../ui/IconButton';
import { MAP_LEGEND, MAP_LEGEND_INTRO, MAP_LEGEND_NOTE, type MapLegendSwatch } from './mapLegend';

/**
 * What the Map's colours and line styles mean (card af674b06, E682). Display
 * only, on the dashboard: the other planes draw no Map, so they have nothing
 * for it to explain.
 *
 * Each swatch is drawn with the Map's own classes, so it paints whatever the Map
 * paints; mapLegend.ts holds the words and how they are kept true. A swatch is
 * decoration to a screen reader, because each row says everything in text.
 */

const FILL_BOX: React.CSSProperties = { left: 0, top: 0, width: '100%', height: '100%' };

const Swatch: React.FC<{ swatch: MapLegendSwatch }> = ({ swatch }) => {
  const { form, className, attrs, within, text, child, childWidth, icon, style } = swatch;
  if (form === 'line') {
    return (
      <svg className="map-legend-svg" viewBox="0 0 96 32" aria-hidden="true">
        <path className={className} d="M 4 24 C 32 4, 64 28, 92 8" fill="none" style={style as React.CSSProperties} {...attrs} />
      </svg>
    );
  }
  if (form === 'ground') {
    return (
      <svg className="map-legend-svg" viewBox="0 0 96 32" aria-hidden="true">
        <rect className={className} x={4} y={4} width={88} height={24} rx={6} />
      </svg>
    );
  }
  if (form === 'core') {
    return (
      <svg className="map-legend-svg" viewBox="0 0 96 32" aria-hidden="true">
        <g className={className}><ellipse cx={48} cy={16} rx={40} ry={12} /></g>
      </svg>
    );
  }
  const ink = (
    <span
      className={className}
      style={{ ...(form === 'fill' ? FILL_BOX : { position: 'static' as const }), ...style } as React.CSSProperties}
      {...attrs}
    >
      {child ? <span className={child} style={childWidth ? { width: childWidth } : undefined} /> : null}
      {icon === 'report' ? <FileText size={16} aria-hidden="true" /> : null}
      {text}
    </span>
  );
  return within
    ? <span className={`${within} map-legend-host`} style={{ position: 'static' }}>{ink}</span>
    : ink;
};

export const MapLegend: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Focus lands inside, Tab cycles within, and focus returns to the opener.
  useFocusTrap(dialogRef);
  // On the document, so Escape still closes after a press on plain text has
  // taken focus off every control.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="map-legend"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={event => event.stopPropagation()}
      >
        <div className="map-legend-header">
          <h2 id={titleId} className="map-legend-title">Map legend</h2>
          <IconButton icon={<X size={16} />} ariaLabel="Close map legend" onClick={onClose} />
        </div>
        {/* Keyboard readers scroll a long legend from here. */}
        <div className="map-legend-body" tabIndex={0} role="group" aria-labelledby={titleId}>
          <p className="map-legend-note">{MAP_LEGEND_INTRO}</p>
          {MAP_LEGEND.map(section => (
            <section key={section.id} className="map-legend-section" aria-labelledby={`${titleId}-${section.id}`}>
              <h3 id={`${titleId}-${section.id}`} className="map-legend-section-title">{section.title}</h3>
              <ul className="map-legend-list">
                {section.entries.map(entry => (
                  <li key={entry.id} className="map-legend-row" data-legend-entry={entry.id}>
                    <span className="map-legend-swatch" aria-hidden="true">
                      <Swatch swatch={entry.swatch} />
                    </span>
                    <span className="map-legend-words">
                      <span className="map-legend-look">{entry.look}</span>
                      <span className="map-legend-meaning">{entry.meaning}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <p className="map-legend-note">{MAP_LEGEND_NOTE}</p>
        </div>
      </div>
    </div>,
    document.body,
  );
};
