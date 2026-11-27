// @vitest-environment jsdom
/**
 * The object page loader (design SK-S1, section 5.1): one point read, a
 * generation guard that discards a late answer, the concealed statuses shown
 * as not found, and an id that failed its shape check never read at all.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

import { authenticatedFetch } from '../../utils/auth';
import { useObjectPageLoader } from './useObjectPageLoader';

interface Thing { id: string; name: string }
const parse = (data: unknown): Thing | null => {
  const body = data as { success?: boolean; thing?: Thing } | null;
  return body?.success && body.thing ? body.thing : null;
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const THING = { id: 't-1', name: 'Lantern' };

const deferred = () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => { vi.mocked(authenticatedFetch).mockReset(); });
afterEach(cleanup);

describe('useObjectPageLoader', () => {
  test('a readable object is ready, read once from exactly the address the caller built', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: true, thing: THING }));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t%2F1', { noun: 'Thing', parse }));
    expect(result.current.state.kind).toBe('loading');
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'ready', value: THING }));
    expect(vi.mocked(authenticatedFetch).mock.calls.map(([url]) => String(url))).toEqual(['/api/things/t%2F1']);
  });

  test('an id that failed its shape check is not found with no request', async () => {
    const { result } = renderHook(() => useObjectPageLoader('/api/things/..%2Ftasks', { noun: 'Thing', parse, valid: false }));
    expect(result.current.state).toEqual({ kind: 'not-found' });
    await act(async () => { await new Promise(done => setTimeout(done, 0)); });
    expect(result.current.state).toEqual({ kind: 'not-found' });
    expect(authenticatedFetch).not.toHaveBeenCalled();
    await act(async () => { await result.current.reload(); });
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });

  test.each([400, 403, 404])('an answer of %i is not found', async (status) => {
    vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: false, error: 'Thing not found' }, status));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t-1', { noun: 'Thing', parse }));
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'not-found' }));
  });

  test('a server failure is an error with its message, never not found', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: false, message: 'Database unavailable' }, 500));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t-1', { noun: 'Thing', parse }));
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'error', message: 'Database unavailable' }));
  });

  test('a failure with no message, and a lost connection, say what could not be loaded', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(reply(null, 502));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t-1', { noun: 'Thing', parse }));
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'error', message: 'The thing could not be loaded.' }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(authenticatedFetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => { await result.current.reload(); });
    expect(result.current.state).toEqual({ kind: 'error', message: 'The thing could not be loaded. Check your connection and try again.' });
    error.mockRestore();
  });

  test('a caller-supplied concealed set replaces the default', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: false }, 403));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t-1', { noun: 'Thing', parse, concealedStatuses: [404] }));
    await waitFor(() => expect(result.current.state.kind).toBe('error'));
  });

  test('a late answer for an earlier address is discarded', async () => {
    const first = deferred();
    const second = deferred();
    vi.mocked(authenticatedFetch).mockImplementation(async (url) => (String(url).endsWith('/a') ? first.promise : second.promise));
    const { result, rerender } = renderHook(({ url }) => useObjectPageLoader(url, { noun: 'Thing', parse }), { initialProps: { url: '/api/things/a' } });
    rerender({ url: '/api/things/b' });
    await act(async () => { second.resolve(reply({ success: true, thing: { id: 'b', name: 'Second' } })); });
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'ready', value: { id: 'b', name: 'Second' } }));
    await act(async () => { first.resolve(reply({ success: true, thing: { id: 'a', name: 'First' } })); });
    expect(result.current.state).toEqual({ kind: 'ready', value: { id: 'b', name: 'Second' } });
  });

  test('a reload re-reads, and a re-read that lost the object marks it unavailable', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(reply({ success: true, thing: THING }));
    const { result } = renderHook(() => useObjectPageLoader('/api/things/t-1', { noun: 'Thing', parse }));
    await waitFor(() => expect(result.current.state.kind).toBe('ready'));
    await act(async () => { await result.current.reload(); });
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    act(() => result.current.markUnavailable());
    expect(result.current.state).toEqual({ kind: 'not-found' });
  });
});
