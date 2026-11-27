import type React from 'react';

export interface SearchableSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** Extra search terms matched alongside option label and group heading. */
  keywords?: readonly string[];
}

export interface SearchableSelectGroup {
  label: string;
  options: readonly SearchableSelectOption[];
}

export interface PopoverGeometry {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

export const POPOVER_EDGE_PX = 8;
export const POPOVER_GAP_PX = 4;
export const MAX_POPOVER_HEIGHT = 320;
export const MIN_POPOVER_WIDTH = 220;

export function matchesSelectFilter(
  option: Pick<SearchableSelectOption, 'label' | 'keywords'>,
  groupLabel: string | null,
  needle: string,
): boolean {
  if (!needle) return true;
  if (option.label.toLowerCase().includes(needle)) return true;
  if (groupLabel && groupLabel.toLowerCase().includes(needle)) return true;
  if (option.keywords?.some((kw) => kw.toLowerCase().includes(needle))) return true;
  return false;
}

export function mergeSelectRefs<T>(
  ...refs: Array<React.Ref<T> | undefined>
): React.RefCallback<T> {
  return (instance: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') ref(instance);
      else (ref as React.MutableRefObject<T | null>).current = instance;
    }
  };
}

/**
 * Compute viewport-clamped fixed popover coordinates so menus never clip inside
 * modals, dialogs, or `container-type: inline-size` cards.
 */
export function computePopoverGeometry(
  trigger: HTMLElement,
  minWidth: number = MIN_POPOVER_WIDTH,
  maxHeight: number = MAX_POPOVER_HEIGHT,
): PopoverGeometry | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  const rect = trigger.getBoundingClientRect();
  const viewportW = document.documentElement.clientWidth || window.innerWidth || 1024;
  const viewportH = window.innerHeight || 768;
  const maxAllowedWidth = Math.max(minWidth, viewportW - POPOVER_EDGE_PX * 2);
  const width = Math.min(Math.max(rect.width, minWidth), maxAllowedWidth);
  const left = Math.max(POPOVER_EDGE_PX, Math.min(rect.left, viewportW - width - POPOVER_EDGE_PX));

  const spaceBelow = viewportH - rect.bottom - POPOVER_GAP_PX - POPOVER_EDGE_PX;
  const spaceAbove = rect.top - POPOVER_GAP_PX - POPOVER_EDGE_PX;
  if (spaceBelow >= 200 || spaceBelow >= spaceAbove) {
    return {
      top: rect.bottom + POPOVER_GAP_PX,
      left,
      width,
      maxHeight: Math.min(maxHeight, Math.max(160, spaceBelow)),
    };
  }
  return {
    bottom: viewportH - rect.top + POPOVER_GAP_PX,
    left,
    width,
    maxHeight: Math.min(maxHeight, Math.max(160, spaceAbove)),
  };
}
