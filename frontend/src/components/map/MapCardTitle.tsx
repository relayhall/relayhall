import type { ReactNode } from 'react';
import { Button } from '../Button';
import { openInPlace } from '../../utils/openInPlace';

/**
 * What a Map tile's title opens (E796/E797): the page's href, the name the
 * link is read by, and the in-app opener a plain click uses.
 */
export interface MapCardOpen {
  href: string;
  accessibleName: string;
  onOpen: () => void;
}

/**
 * Shared title control for Map aggregates and registry tiles.
 *
 * Without `open` it is the keyboard selection control it always was. With
 * `open` the title is a real link to the tile's page, as a Task tile's opener
 * is (E796): a plain click opens it in place, and middle-click, Ctrl/Cmd+click
 * or "Open link in new tab" open it in a new tab (E795). Focus selects the tile,
 * as focusing a Task tile does, so the §4 reveal stays reachable by keyboard.
 * Not draggable: a native link drag would steal the Map's pan.
 */
export function MapCardTitle({ label, accessibleName, selected, onSelect, open }: {
  label: string; accessibleName: string; selected?: boolean; onSelect: () => void; open?: MapCardOpen | null;
}) {
  if (open) {
    return <a className="btn btn-secondary btn-compact map-aggregate-select"
      href={open.href} aria-label={open.accessibleName} draggable={false}
      onFocus={() => { if (!selected) onSelect(); }}
      onClick={event => openInPlace(event, open.onOpen)}>
      <span className="btn-text"><span className="map-aggregate-name">{label}</span></span>
    </a>;
  }
  return <Button variant="secondary" size="compact" className="map-aggregate-select"
    ariaLabel={accessibleName} ariaPressed={selected} onClick={onSelect}>
    <span className="map-aggregate-name">{label}</span>
  </Button>;
}

/**
 * A Project's or Phase's name drawn as plain ink (a lane header, a band chip)
 * that opens its page (E796): the same link and click rule as the title
 * control, with the ink's own classes and no selection of its own.
 */
export function MapPageLink({ open, className, children }: {
  open: MapCardOpen; className: string; children: ReactNode;
}) {
  return <a className={className} href={open.href} aria-label={open.accessibleName} draggable={false}
    onClick={event => openInPlace(event, open.onOpen)}>{children}</a>;
}
