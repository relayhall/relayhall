import type React from 'react';
import { useCallback } from 'react';
import { useHref } from 'react-router-dom';

/**
 * OPEN IN PLACE, OR LET THE BROWSER OPEN IT ELSEWHERE (E795).
 *
 * A card that opens a page is a real link with a real address, so the
 * browser's own gestures work on it: middle-click, Ctrl+click (Cmd+click on
 * macOS), Shift+click and "Open link in new tab" all open that address in a
 * new tab or window. Only the one gesture that means "go there here" — an
 * unmodified primary-button click — is taken over, so the dashboard keeps its
 * in-app navigation (the board origin it records, no full reload).
 */
export interface ClickLike {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}

/** True only for an unmodified primary-button click nobody has cancelled. */
export function isPlainLeftClick(event: ClickLike): boolean {
  return !event.defaultPrevented && event.button === 0
    && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * The click handler of an opener link. A plain click opens in place; every
 * other click is left alone, so the browser follows the href its own way. A
 * click the Map swallowed after a drag arrives already cancelled and opens
 * nothing.
 */
export function openInPlace(event: React.MouseEvent<HTMLAnchorElement>, open: () => void): void {
  if (!isPlainLeftClick(event)) return;
  event.preventDefault();
  open();
}

/**
 * Turns a router path ('/tasks/<id>') into the href the browser needs, the
 * dashboard's base path included. One hook call serves any number of links.
 */
export function useRouteHref(): (path: string) => string {
  const root = useHref('/');
  return useCallback((path: string) => `${root.replace(/\/+$/, '')}${path}`, [root]);
}
