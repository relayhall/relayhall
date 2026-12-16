import { useEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { IconButton } from '../ui/IconButton';

/**
 * E1295 (unifying E387(3) and E1198.2+3): Details, Work, and Timeline expand
 * inline below the Task header with one shared keyboard and focus contract.
 * Escape restores the three-column layout and returns focus to the toggle
 * button unless an inner editor or modal dialog handled the key first.
 */
export function handleColumnExpandEscape(
  event: KeyboardEvent<HTMLElement>,
  expanded: boolean,
  onRestore: () => void,
  toggleRef?: RefObject<HTMLButtonElement>,
): void {
  if (event.key !== 'Escape' || !expanded || event.defaultPrevented) return;
  if (typeof document !== 'undefined' && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
  event.stopPropagation();
  onRestore();
  toggleRef?.current?.focus();
}

/**
 * The heading of the section the reader has scrolled to inside `panelRef`:
 * the last `selector` heading whose top has passed the column's sticky header.
 * The column scrolls itself on a wide screen and with the window below it, so
 * both are watched.
 */
export function useCurrentSection(panelRef: RefObject<HTMLElement>, selector: string, headerRef: RefObject<HTMLElement>, remountKey?: unknown): string {
  const [current, setCurrent] = useState('');
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const line = (headerRef.current?.getBoundingClientRect().bottom ?? panel.getBoundingClientRect().top) + 8;
      let name = '';
      for (const heading of Array.from(panel.querySelectorAll<HTMLElement>(selector))) {
        if (heading.getBoundingClientRect().top <= line) name = heading.textContent?.trim() ?? '';
        else break;
      }
      setCurrent(name);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(measure); };
    measure();
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(schedule)
      : null;
    observer?.observe(panel, { childList: true, subtree: true });
    panel.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      panel.removeEventListener('scroll', schedule);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    };
  }, [panelRef, selector, headerRef, remountKey]);
  return current;
}

export function TaskDetailColumnHeader({ headingId, heading, headingHidden = false, current, expanded, onToggle, headerRef, controlsId, buttonRef, headerClassName, buttonClassName }: {
  headingId: string;
  heading: string;
  /** Keep the h2 for structure but show only the current section (the Work column). */
  headingHidden?: boolean;
  current: string;
  expanded: boolean;
  onToggle: () => void;
  headerRef: RefObject<HTMLDivElement>;
  controlsId: string;
  buttonRef?: RefObject<HTMLButtonElement>;
  headerClassName?: string;
  buttonClassName?: string;
}) {
  const containerClass = headerClassName ? `${headerClassName} task-detail-column-header` : 'task-detail-column-header';
  const expandClass = buttonClassName ? `${buttonClassName} task-detail-column-expand` : 'task-detail-column-expand';
  return <div ref={headerRef} className={containerClass}>
    <h2 id={headingId} className={headingHidden ? 'sr-only' : undefined}>{heading}</h2>
    {current && current !== heading
      ? <span className="task-detail-column-current" title={current}>{headingHidden ? current : `· ${current}`}</span>
      : null}
    <IconButton
      ref={buttonRef}
      className={expandClass}
      variant="ghost"
      ariaLabel={expanded ? `Restore ${heading} width` : `Expand ${heading} to full width`}
      ariaPressed={expanded}
      ariaControls={controlsId}
      icon={expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
      onClick={onToggle}
    />
  </div>;
}
