// @vitest-environment jsdom
/**
 * The shared 30 s read pauses while the tab is hidden, for every subscriber at
 * once: a background tab asks nothing, and the first moment it is visible
 * again it reads once, so the bell and the decision notice never show a count
 * that went stale while nobody was looking.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPolledResource } from './polledResource';

let hidden = false;
const setHidden = (next: boolean) => {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'hidden');
});

describe('createPolledResource in a hidden tab', () => {
  test('no read while hidden; one read on return, then the interval resumes', async () => {
    let value = 0;
    const load = vi.fn(async () => ++value);
    const resource = createPolledResource(load, 30_000);
    const a = resource.subscribe(() => undefined);
    const b = resource.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);

    setHidden(true);
    await vi.advanceTimersByTimeAsync(5 * 30_000);
    expect(load).toHaveBeenCalledTimes(1);

    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(resource.getSnapshot()).toEqual({ status: 'ready', value: 2 });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(load).toHaveBeenCalledTimes(3);
    a();
    b();
  });

  test('after the last subscriber leaves, showing the tab reads nothing', async () => {
    const load = vi.fn(async () => 1);
    const resource = createPolledResource(load, 30_000);
    const off = resource.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    off();
    setHidden(true);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
