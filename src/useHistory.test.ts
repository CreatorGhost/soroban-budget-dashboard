import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from './api';
import type { SnapshotHistory } from './api';
import { CANCELLED_MESSAGE, useHistory, useSecondHistory } from './useHistory';

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return { ...actual, fetchSnapshotHistory: vi.fn(), githubFetchInfo: vi.fn() };
});

const fetchHistory = vi.mocked(api.fetchSnapshotHistory);
const info = { fetchedAt: new Date(1000), freshUntil: new Date(61_000) };

function historyOf(commit: string): SnapshotHistory {
  return { snapshots: [{ schema_version: '2.0', network: 'testnet', generated_at: '', commit_sha: commit, functions: [] }] };
}

// Answers each request only when the test says so, in any order.
function controlledFetches() {
  const requests: { resolve: (history: SnapshotHistory) => void; reject: (error: Error) => void; signal?: AbortSignal }[] = [];
  fetchHistory.mockImplementation((_source, options) => new Promise((resolve, reject) => {
    requests.push({ resolve, reject, signal: options?.signal });
  }));
  return requests;
}

describe('useHistory', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.githubFetchInfo).mockReturnValue(info);
  });

  it('loads the sample data first', async () => {
    const history = historyOf('a');
    fetchHistory.mockResolvedValue(history);
    const { result } = renderHook(() => useHistory());

    expect(result.current).toMatchObject({ source: '', state: { status: 'loading' } });
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', history, fetchInfo: null }));
    expect(fetchHistory).toHaveBeenCalledExactlyOnceWith('', { signal: expect.any(AbortSignal) });
  });

  const rateLimit = new api.RateLimitError('limited', null);
  const failure = new Error('broken');
  it.each([
    { name: 'an empty history', answer: () => Promise.resolve({ snapshots: [] }), want: { status: 'empty' } },
    { name: 'a rate limit', answer: () => Promise.reject(rateLimit), want: { status: 'rate-limited', error: rateLimit } },
    { name: 'an error', answer: () => Promise.reject(failure), want: { status: 'failed', error: failure } },
    { name: 'a thrown value that is not an error', answer: () => Promise.reject('text'), want: { status: 'failed', error: new Error('text') } },
  ])('reports $name', async ({ answer, want }) => {
    fetchHistory.mockImplementation(answer);
    const { result } = renderHook(() => useHistory());

    await waitFor(() => expect(result.current.state).toEqual(want));
  });

  it('gives the fetch time for a github:// source only', async () => {
    const history = historyOf('a');
    fetchHistory.mockResolvedValue(history);
    const { result } = renderHook(() => useHistory());

    act(() => result.current.load('github://o/r/main/h.json'));
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', history, fetchInfo: info }));

    act(() => result.current.load('https://example.test/h.json'));
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', history, fetchInfo: null }));
  });

  it('drops the old error at once when another source is loaded', async () => {
    fetchHistory.mockRejectedValueOnce(failure).mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useHistory());
    await waitFor(() => expect(result.current.state.status).toBe('failed'));

    act(() => result.current.load('https://example.test/h.json'));
    expect(result.current.state).toEqual({ status: 'loading' });
  });

  it('loads the same source again', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    await act(async () => requests[0].resolve(historyOf('old')));

    act(() => result.current.load(''));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('old') });
    expect(result.current.refresh).toEqual({ status: 'refreshing' });
    await act(async () => requests[1].resolve(historyOf('new')));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('new') });
    expect(result.current.refresh).toBeNull();
  });

  it.each([failure, rateLimit])('keeps the loaded history when a refresh fails: $message', async error => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    await act(async () => requests[0].resolve(historyOf('old')));

    act(() => result.current.load(''));
    await act(async () => requests[1].reject(error));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('old') });
    expect(result.current.refresh).toEqual({ status: 'failed', error, failedAt: expect.any(Date), loadedAt: expect.any(Date) });

    // A second try starts from the same old data.
    act(() => result.current.load(''));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('old') });
    expect(result.current.refresh).toEqual({ status: 'refreshing' });
    await act(async () => requests[2].resolve(historyOf('new')));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('new') });
    expect(result.current.refresh).toBeNull();
  });

  it('never shows the old history for another source, also when that one fails', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    await act(async () => requests[0].resolve(historyOf('old')));

    act(() => result.current.load('https://example.test/b.json'));
    expect(result.current.state).toEqual({ status: 'loading' });
    expect(result.current.refresh).toBeNull();
    await act(async () => requests[1].reject(failure));
    expect(result.current.state).toEqual({ status: 'failed', error: failure });
    expect(result.current.refresh).toBeNull();

    // Nor when the first source is asked for again: its history was dropped.
    act(() => result.current.load(''));
    expect(result.current.state).toEqual({ status: 'loading' });
  });

  it('shows a refresh that finds an empty history as empty', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    await act(async () => requests[0].resolve(historyOf('old')));
    act(() => result.current.load(''));
    await act(async () => requests[1].resolve({ snapshots: [] }));
    expect(result.current.state).toEqual({ status: 'empty' });

    act(() => result.current.load(''));
    await act(async () => requests[2].reject(failure));
    expect(result.current.state).toEqual({ status: 'failed', error: failure });
  });

  it('ignores an old answer that arrives before the newer one', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    act(() => result.current.load('https://example.test/b.json'));
    act(() => result.current.load('https://example.test/c.json'));

    await act(async () => requests[0].resolve(historyOf('a')));
    await act(async () => requests[1].reject(failure));
    expect(result.current.state).toEqual({ status: 'loading' });

    await act(async () => requests[2].resolve(historyOf('c')));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('c') });
  });

  it('ignores an old answer that arrives after the newer one', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    act(() => result.current.load('https://example.test/b.json'));

    await act(async () => requests[1].resolve(historyOf('b')));
    await act(async () => requests[0].resolve(historyOf('a')));
    expect(result.current.source).toBe('https://example.test/b.json');
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('b') });
  });

  // #109
  it('cancels the old request when another source is loaded, and never shows its error', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());

    act(() => result.current.load('https://example.test/b.json'));
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests[1].signal?.aborted).toBe(false);
    // A cancelled fetch rejects; that is not an error of the new source.
    await act(async () => requests[0].reject(new TypeError('Failed to fetch')));
    expect(result.current.state).toEqual({ status: 'loading' });
    expect(result.current.refresh).toBeNull();

    await act(async () => requests[1].resolve(historyOf('b')));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('b') });
  });

  it('cancels the request when the page goes away', () => {
    const requests = controlledFetches();
    const { unmount } = renderHook(() => useHistory());

    unmount();
    expect(requests[0].signal?.aborted).toBe(true);
  });

  it('cancel() stops the running request and says so', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());

    act(() => result.current.cancel());
    expect(requests[0].signal?.aborted).toBe(true);
    expect(result.current.state).toEqual({ status: 'failed', error: new Error(CANCELLED_MESSAGE) });
    await act(async () => requests[0].reject(new DOMException('cancelled', 'AbortError')));
    expect(result.current.state).toEqual({ status: 'failed', error: new Error(CANCELLED_MESSAGE) });

    // Loading again works as usual.
    act(() => result.current.load(''));
    expect(result.current.state).toEqual({ status: 'loading' });
    await act(async () => requests[1].resolve(historyOf('a')));
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('a') });
  });

  it('cancel() does nothing once the load has finished', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useHistory());
    await act(async () => requests[0].resolve(historyOf('a')));

    act(() => result.current.cancel());
    expect(result.current.state).toMatchObject({ status: 'ready', history: historyOf('a') });
  });
});

describe('useSecondHistory', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.githubFetchInfo).mockReturnValue(info);
  });

  it('loads nothing until a source is given', () => {
    const { result } = renderHook(() => useSecondHistory());
    expect(result.current).toMatchObject({ source: null, state: null });
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('loads a source, keeps a failure to itself, and clears', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useSecondHistory());

    act(() => result.current.load('https://example.test/b.json'));
    expect(result.current).toMatchObject({ source: 'https://example.test/b.json', state: { status: 'loading' } });
    await act(async () => requests[0].reject(new Error('broken')));
    expect(result.current.state).toMatchObject({ status: 'failed', error: { message: 'broken' } });

    act(() => result.current.load('https://example.test/c.json'));
    await act(async () => requests[1].resolve(historyOf('c')));
    expect(result.current.state).toEqual({ status: 'ready', history: historyOf('c'), fetchInfo: null });

    act(() => result.current.clear());
    expect(result.current).toMatchObject({ source: null, state: null });
    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it('ignores an answer that arrives after clearing', async () => {
    const requests = controlledFetches();
    const { result } = renderHook(() => useSecondHistory());
    act(() => result.current.load('https://example.test/b.json'));
    act(() => result.current.clear());
    expect(requests[0].signal?.aborted).toBe(true);
    await act(async () => requests[0].resolve(historyOf('b')));
    expect(result.current.state).toBeNull();
  });
});
