// @vitest-environment jsdom
/**
 * Every poll pauses while the tab is hidden (perf lane). What the shared
 * helper promises, each with the failure it prevents:
 *
 *  - no tick while `document.hidden` (a background tab does not hit the board);
 *  - back to visible: one immediate run, then the interval resumes (the reader
 *    never looks at a value that went stale while hidden);
 *  - stopping removes the interval AND the `visibilitychange` listener (an
 *    unmounted poller cannot be revived by a later tab switch).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  createVisibilityAwareInterval,
  isDocumentHidden,
  useDocumentVisible,
  useVisibleInterval,
  useVisibleRefetchInterval,
} from './visibilityPolling';

let hidden = false;

function setHidden(next: boolean) {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'hidden');
});

describe('isDocumentHidden', () => {
  test('follows document.hidden', () => {
    expect(isDocumentHidden()).toBe(false);
    hidden = true;
    expect(isDocumentHidden()).toBe(true);
  });
});

describe('createVisibilityAwareInterval', () => {
  test('ticks on the interval while visible, and not before the first interval', () => {
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(3);
    stop();
  });

  test('a hidden tab gets no ticks at all', () => {
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    setHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(fn).not.toHaveBeenCalled();
    stop();
  });

  test('created while hidden: nothing until shown, then one run straight away', () => {
    hidden = true;
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    vi.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
    stop();
  });

  test('back to visible: runs once immediately, then resumes the interval', () => {
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    setHidden(true);
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(4);
    stop();
  });

  test('a visibilitychange that stays visible does not add a run or a second interval', () => {
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    setHidden(false);
    setHidden(false);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    stop();
  });

  test('stop removes the interval and the visibilitychange listener', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const fn = vi.fn();
    const stop = createVisibilityAwareInterval(fn, 1000);
    const listener = add.mock.calls.find(([type]) => type === 'visibilitychange')?.[1];
    expect(listener).toBeTypeOf('function');
    stop();
    expect(remove).toHaveBeenCalledWith('visibilitychange', listener);
    vi.advanceTimersByTime(10_000);
    setHidden(true);
    setHidden(false);
    expect(fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a run on return that stops the interval leaves nothing behind', () => {
    const calls: number[] = [];
    let stop = () => {};
    stop = createVisibilityAwareInterval(() => { calls.push(Date.now()); stop(); }, 1000);
    setHidden(true);
    setHidden(false);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('useVisibleInterval', () => {
  test('pauses while hidden, refreshes on return, and cleans up on unmount', () => {
    const remove = vi.spyOn(document, 'removeEventListener');
    const fn = vi.fn();
    const { unmount } = renderHook(() => useVisibleInterval(fn, 1000));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(fn).toHaveBeenCalledTimes(1);
    act(() => { setHidden(true); vi.advanceTimersByTime(5000); });
    expect(fn).toHaveBeenCalledTimes(1);
    act(() => { setHidden(false); });
    expect(fn).toHaveBeenCalledTimes(2);
    unmount();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    act(() => { vi.advanceTimersByTime(5000); setHidden(true); setHidden(false); });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  test('null turns it off, and the latest callback is the one called', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ fn, ms }: { fn: () => void; ms: number | null }) => useVisibleInterval(fn, ms), {
      initialProps: { fn: first, ms: null as number | null },
    });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(first).not.toHaveBeenCalled();
    rerender({ fn: first, ms: 1000 });
    rerender({ fn: second, ms: 1000 });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('useDocumentVisible / useVisibleRefetchInterval', () => {
  test('a react-query interval is off while hidden and back on when shown', () => {
    const { result } = renderHook(() => ({ visible: useDocumentVisible(), interval: useVisibleRefetchInterval(15_000) }));
    expect(result.current).toEqual({ visible: true, interval: 15_000 });
    act(() => { setHidden(true); });
    expect(result.current).toEqual({ visible: false, interval: false });
    act(() => { setHidden(false); });
    expect(result.current).toEqual({ visible: true, interval: 15_000 });
  });
});
