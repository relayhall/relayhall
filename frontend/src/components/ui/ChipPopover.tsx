import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Info } from 'lucide-react';
import { Button } from '../Button';
import './ChipPopover.css';

/**
 * The compact filter chips of a search row (E583): the chip kit the Knowledge
 * Search tab is built from. A chip is the control-kit compact secondary Button,
 * the same recipe the Tasks board filters use, so it needs no new look.
 *
 * ChipPopover - a chip that reads "<name>: <summary>" and opens a small
 *   non-modal popover of checkboxes. It is a disclosure of a dialog: the
 *   trigger carries aria-haspopup="dialog" and aria-expanded, the popover is a
 *   labelled role="dialog". Enter or Space on the chip opens it and focus moves
 *   to its first control; Escape closes it and returns focus to the chip; a
 *   press outside it, or tabbing out of it, closes it. A modal dialog opened
 *   from inside the popover (a portal elsewhere in the page) keeps it open: a
 *   press anywhere while that modal is open is the modal's own, focus moving
 *   into it is not "tabbing out", and an Escape pressed in it is the modal's.
 *
 * ToggleChip - a chip for one on/off choice; aria-pressed carries the state.
 *
 * InfoTip - a small info button whose words are a role="tooltip" the button is
 *   described by. It shows on hover, on keyboard focus and on a press (a tap
 *   on a phone); leaving it, blurring it, scrolling, resizing or Escape
 *   dismisses it (WCAG 1.4.13), and the pointer may travel onto the words. The
 *   words are a fixed-position portal clamped to the screen edges (WCAG
 *   1.4.10), as the phone label of ui/LabelTip is; they stay reachable to a
 *   screen reader whether or not they are drawn.
 */

const FOCUSABLE = 'input:not([disabled]), button:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const EDGE_PX = 8;
const GAP_PX = 8;
/** How long the words stay when the pointer leaves, so it can reach them. */
export const INFO_TIP_LEAVE_GRACE_MS = 150;

interface ChipPopoverProps {
  /** The filter's name; the chip reads "<name>: <summary>" and the popover is labelled with the name. */
  name: string;
  /** The current selection in words ("all", "code, docs"). */
  summary: string;
  /** The popover's controls. */
  children: React.ReactNode;
  /** Drawn under the controls, separated by a rule. */
  footer?: React.ReactNode;
  disabled?: boolean;
}

export function ChipPopover({ name, summary, children, footer, disabled = false }: ChipPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) rootRef.current?.querySelector<HTMLButtonElement>(':scope > button')?.focus();
  }, []);

  // Opening moves focus to the first control of the popover.
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [open]);

  // A press outside the chip and its popover closes it - unless a modal dialog
  // is open (the popover's own footer may have opened one): then the press, on
  // the dialog or on its scrim, belongs to that dialog.
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || rootRef.current?.contains(target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    // A portal child's key events bubble through React; only this chip's own DOM counts.
    if (event.key !== 'Escape' || !open || !(event.target instanceof Node) || !rootRef.current?.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  };
  const onBlur = (event: React.FocusEvent) => {
    const next = event.relatedTarget;
    if (!open || !(next instanceof Element)) return;
    if (rootRef.current?.contains(next) || next.closest('[role="dialog"]')) return;
    setOpen(false);
  };

  return (
    <div className="chip-popover" ref={rootRef} onKeyDown={onKeyDown} onBlur={onBlur}>
      <Button
        variant="secondary"
        size="compact"
        className="chip-trigger"
        ariaExpanded={open}
        ariaHaspopup="dialog"
        ariaControls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        {name}: {summary}
        <ChevronDown size={16} className="chip-chevron" aria-hidden="true" />
      </Button>
      {open && (
        // A dialog opened from the popover's footer is a React child of the popover: a form submitted in it
        // must not reach the form the chip row sits in, so submit stops here.
        <div id={menuId} ref={menuRef} role="dialog" aria-label={name} className="chip-popover-menu" onSubmit={(event) => event.stopPropagation()}>
          <div className="chip-popover-body">{children}</div>
          {footer && <div className="chip-popover-footer">{footer}</div>}
        </div>
      )}
    </div>
  );
}

interface ToggleChipProps {
  children: React.ReactNode;
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  disabled?: boolean;
}

export function ToggleChip({ children, pressed, onPressedChange, disabled = false }: ToggleChipProps) {
  return (
    <Button
      variant="secondary"
      size="compact"
      className="chip-trigger"
      ariaPressed={pressed}
      disabled={disabled}
      onClick={() => onPressedChange(!pressed)}
    >
      {children}
    </Button>
  );
}

interface InfoTipProps {
  /** The accessible name of the info button. */
  label: string;
  /** The words of the tooltip. */
  children: React.ReactNode;
}

export function InfoTip({ label, children }: InfoTipProps) {
  const [shown, setShown] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const tipId = useId();

  const show = () => {
    window.clearTimeout(leaveTimer.current);
    setShown(true);
  };
  const hide = () => {
    window.clearTimeout(leaveTimer.current);
    setShown(false);
  };
  const hideSoon = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setShown(false), INFO_TIP_LEAVE_GRACE_MS);
  };
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  // Below the button, or above it when there is no room; left-aligned to the
  // button, then clamped so the words never leave the screen.
  useLayoutEffect(() => {
    if (!shown) {
      setPlace(null);
      return;
    }
    const trigger = triggerRef.current;
    const bubble = bubbleRef.current;
    if (!trigger || !bubble) return;
    const box = trigger.getBoundingClientRect();
    const width = bubble.offsetWidth;
    const height = bubble.offsetHeight;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = window.innerHeight;
    const left = Math.max(EDGE_PX, Math.min(box.left, viewportWidth - width - EDGE_PX));
    let top = box.bottom + GAP_PX;
    if (top + height > viewportHeight - EDGE_PX) top = Math.max(EDGE_PX, box.top - height - GAP_PX);
    setPlace({ left, top });
  }, [shown]);

  // While shown: Escape, a scroll or a resize dismiss it.
  useEffect(() => {
    if (!shown) return undefined;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', hide);
    window.addEventListener('scroll', hide, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('scroll', hide, true);
    };
  }, [shown]);

  return (
    <span className="info-tip" onMouseEnter={show} onMouseLeave={hideSoon}>
      <button
        ref={triggerRef}
        type="button"
        className="info-tip-trigger"
        aria-label={label}
        aria-describedby={tipId}
        onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) show(); }}
        onBlur={hide}
        onClick={show}
      >
        <Info size={16} aria-hidden="true" />
      </button>
      {createPortal(
        <span
          ref={bubbleRef}
          id={tipId}
          role="tooltip"
          className="info-tip-bubble"
          hidden={!shown}
          style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}
          onMouseEnter={show}
          onMouseLeave={hideSoon}
        >
          {children}
        </span>,
        document.body
      )}
    </span>
  );
}
