import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, HelpCircle, X } from 'lucide-react';
import { PRODUCT_URL } from '../../utils/build';
import './HelpTip.css';

const EDGE_PX = 8;
const GAP_PX = 8;

export interface HelpTipProps {
  /** Accessible button label for screen readers (e.g. "Help: Selectability"). */
  label: string;
  /** Optional short heading shown at the top of the popover. */
  title?: string;
  /** Plain-language explanation (kept concise, 1-2 short sentences). */
  children: React.ReactNode;
  /** Relative doc path on relayhall.com (e.g. "/docs/connectors#selectability"). */
  docPath?: string;
  /** Full external doc URL override (used if docPath is not given). */
  docUrl?: string;
  /** Link text for the doc link; defaults to "Learn more at relayhall.com". */
  docLabel?: string;
  className?: string;
}

export function resolveHelpDocUrl(docPath?: string, docUrl?: string): string | null {
  if (docUrl && /^https?:\/\//i.test(docUrl)) return docUrl;
  if (!docPath) return null;
  const normalized = docPath.startsWith('/') ? docPath : `/${docPath}`;
  return `${PRODUCT_URL}${normalized}`;
}

/**
 * Product-wide `?` help trigger and accessible non-modal popover (`E1502`, 5.3).
 *
 * Uses a click/keyboard `role="dialog"` portal rather than a hover-only
 * `role="tooltip"` so mobile touch users and keyboard users can open the
 * popover and activate interactive `relayhall.com` doc links inside it without
 * premature blur dismissal (WCAG 1.4.13 / 2.1.1).
 */
export const HelpTip: React.FC<HelpTipProps> = ({
  label,
  title,
  children,
  docPath,
  docUrl,
  docLabel = 'Learn more at relayhall.com',
  className,
}) => {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const titleId = useId();
  const resolvedDocUrl = resolveHelpDocUrl(docPath, docUrl);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    const box = trigger.getBoundingClientRect();
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(EDGE_PX, Math.min(box.left, vw - width - EDGE_PX));
    let top = box.bottom + GAP_PX;
    if (top + height > vh - EDGE_PX && box.top - height - GAP_PX >= EDGE_PX) {
      top = box.top - height - GAP_PX;
    } else if (top + height > vh - EDGE_PX) {
      top = Math.max(EDGE_PX, vh - height - EDGE_PX);
    }
    setPlace({ left, top });
  }, [open, children, title, resolvedDocUrl]);

  useEffect(() => {
    if (!open) return undefined;
    popoverRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      close(false);
    };
    const onReposition = () => {
      const trigger = triggerRef.current;
      const popover = popoverRef.current;
      if (!trigger || !popover) return;
      const box = trigger.getBoundingClientRect();
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.max(EDGE_PX, Math.min(box.left, vw - popover.offsetWidth - EDGE_PX));
      let top = box.bottom + GAP_PX;
      if (top + popover.offsetHeight > vh - EDGE_PX && box.top - popover.offsetHeight - GAP_PX >= EDGE_PX) {
        top = box.top - popover.offsetHeight - GAP_PX;
      }
      setPlace({ left, top });
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, close]);

  return (
    <span ref={rootRef} className={`help-tip${className ? ` ${className}` : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="help-tip-trigger"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((was) => !was)}
      >
        <HelpCircle size={16} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          aria-modal="false"
          aria-labelledby={title ? titleId : undefined}
          aria-label={title ? undefined : label}
          tabIndex={-1}
          className="help-tip-popover"
          style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}
        >
          <div className="help-tip-head">
            {title && (
              <strong id={titleId} className="help-tip-title">
                {title}
              </strong>
            )}
            <button
              type="button"
              className="help-tip-close"
              aria-label="Close help"
              onClick={() => close(true)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="help-tip-body">{children}</div>
          {resolvedDocUrl && (
            <div className="help-tip-footer">
              <a
                href={resolvedDocUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="help-tip-link"
              >
                <span>{docLabel}</span>
                <ExternalLink size={16} aria-hidden="true" />
              </a>
            </div>
          )}
        </div>,
        document.body,
      )}
    </span>
  );
};

export interface HelpLabelProps {
  children: React.ReactNode;
  helpLabel: string;
  helpTitle?: string;
  helpText: React.ReactNode;
  docPath?: string;
  docUrl?: string;
  className?: string;
}

/**
 * Keeps a setting label and its `?` help button inline without orphan line
 * wrapping on narrow screens (`E1502`).
 */
export const HelpLabel: React.FC<HelpLabelProps> = ({
  children,
  helpLabel,
  helpTitle,
  helpText,
  docPath,
  docUrl,
  className,
}) => (
  <span className={`help-label${className ? ` ${className}` : ''}`}>
    <span className="help-label-text">{children}</span>
    <HelpTip label={helpLabel} title={helpTitle} docPath={docPath} docUrl={docUrl}>
      {helpText}
    </HelpTip>
  </span>
);
