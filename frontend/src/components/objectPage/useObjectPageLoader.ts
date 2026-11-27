import { useCallback, useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '../../utils/auth';
import { isIntentionalAbort } from '../../utils/fetchAbort';
import { OBJECT_PAGE_CONCEALED_STATUSES } from './objectPageRoutes';

export type ObjectPageLoadState<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; value: T }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

export interface ObjectPageLoaderOptions<T> {
  /** The object's name in messages ("Project"); shown lower-cased inside a sentence. */
  noun: string;
  /** The object from a successful answer's body, or null when the body holds none. */
  parse: (data: unknown) => T | null;
  /** Answers shown as "not found" (default 400, 403 and 404). */
  concealedStatuses?: readonly number[];
  /** False when the address's id failed its shape check: not found, and no request. */
  valid?: boolean;
}

export interface ObjectPageLoader<T> {
  state: ObjectPageLoadState<T>;
  /** Read the object again (Retry, or after a write). */
  reload: () => Promise<void>;
  /** A re-read elsewhere on the page no longer finds the object. */
  markUnavailable: () => void;
}

/**
 * THE OBJECT PAGE'S ONE POINT READ (design SK-S1, section 5.1).
 *
 * `url` is built by the caller with its ids already encoded. A generation
 * counter discards an answer that arrives after a newer read began, so a
 * slow answer for an earlier address never replaces the current one.
 */
export function useObjectPageLoader<T>(url: string, {
  noun,
  parse,
  concealedStatuses = OBJECT_PAGE_CONCEALED_STATUSES,
  valid = true,
}: ObjectPageLoaderOptions<T>): ObjectPageLoader<T> {
  const [state, setState] = useState<ObjectPageLoadState<T>>(valid ? { kind: 'loading' } : { kind: 'not-found' });
  const generation = useRef(0);
  // The caller's parser and status list are read at answer time, so an inline
  // function or array does not start a new read on every render.
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const concealedRef = useRef(concealedStatuses);
  concealedRef.current = concealedStatuses;
  const lowerNoun = noun.toLowerCase();

  const load = useCallback(async () => {
    const current = ++generation.current;
    if (!valid) {
      setState({ kind: 'not-found' });
      return;
    }
    setState({ kind: 'loading' });
    try {
      const response = await authenticatedFetch(url);
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      const value = response.ok ? parseRef.current(data) : null;
      if (value !== null) {
        setState({ kind: 'ready', value });
      } else if (concealedRef.current.includes(response.status)) {
        setState({ kind: 'not-found' });
      } else {
        setState({ kind: 'error', message: data?.message || data?.error || `The ${lowerNoun} could not be loaded.` });
      }
    } catch (error) {
      if (current !== generation.current) return;
      if (!isIntentionalAbort(error)) console.error(`Failed to load ${lowerNoun}:`, error);
      setState({ kind: 'error', message: `The ${lowerNoun} could not be loaded. Check your connection and try again.` });
    }
  }, [url, valid, lowerNoun]);

  useEffect(() => { void load(); }, [load]);

  const markUnavailable = useCallback(() => setState({ kind: 'not-found' }), []);

  return { state, reload: load, markUnavailable };
}
