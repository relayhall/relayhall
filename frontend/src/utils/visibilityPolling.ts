import { useEffect, useRef, useState } from 'react';

/**
 * PAUSE EVERY POLL WHILE THE TAB IS HIDDEN.
 *
 * A dashboard left open in a background tab used to keep asking the server
 * for counts, health, plugin data and timelines nobody could see. Every
 * interval that hits the network goes through this module instead:
 *
 *  - no tick fires while `document.hidden` is true;
 *  - when the tab becomes visible again, the callback runs ONCE straight away
 *    (so the reader never looks at a value that went stale while hidden) and
 *    the interval resumes from there;
 *  - stopping removes both the interval and the `visibilitychange` listener.
 *
 * Without a `document` (server render, node-environment tests) the tab counts
 * as visible and this is a plain interval.
 */

/** True only when a document exists and says it is hidden. */
export function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

/**
 * Call `fn` every `ms` milliseconds while the tab is visible. Returns the stop
 * function. The first tick comes after `ms`; callers that want an immediate
 * read make it themselves, as they did with `setInterval`.
 */
export function createVisibilityAwareInterval(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const start = () => {
    if (timer === null) timer = setInterval(() => { if (!isDocumentHidden()) fn(); }, ms);
  };
  const pause = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const onVisibilityChange = () => {
    if (stopped) return;
    if (isDocumentHidden()) {
      pause();
      return;
    }
    if (timer !== null) return;
    fn();
    // `fn` may have stopped this interval (a poll that decides it is done).
    if (!stopped) start();
  };

  if (!isDocumentHidden()) start();
  const hasDocument = typeof document !== 'undefined';
  if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    if (stopped) return;
    stopped = true;
    pause();
    if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

/**
 * The hook form: `fn` every `ms` while the component is mounted and the tab is
 * visible. `ms === null` turns it off. The latest `fn` is always the one
 * called, so the caller need not memoise it.
 */
export function useVisibleInterval(fn: () => void, ms: number | null): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (ms === null) return undefined;
    return createVisibilityAwareInterval(() => latest.current(), ms);
  }, [ms]);
}

/** Whether the tab is visible now, re-rendering when that changes. */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);
  return visible;
}

/**
 * A react-query `refetchInterval` that is off while the tab is hidden. Pair it
 * with `refetchIntervalInBackground: false`; the refetch on return comes from
 * react-query's own window-focus refetch of the now-stale query.
 */
export function useVisibleRefetchInterval(ms: number): number | false {
  return useDocumentVisible() ? ms : false;
}
