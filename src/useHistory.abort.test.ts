import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearGithubCache } from './api';
import { useHistory } from './useHistory';

// #109, with the real fetchSnapshotHistory: switching sources quickly cancels the old request, and
// the new source never shows an error that belongs to the old one.
describe('useHistory switching sources quickly', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearGithubCache();
  });

  const history = { snapshots: [{ schema_version: '2.0', network: 'testnet', generated_at: '', commit_sha: 'new', functions: [] }] };

  it.each([
    { name: 'https:// sources', slow: 'https://example.test/slow.json', next: 'https://example.test/next.json', nextUrl: 'https://example.test/next.json' },
    {
      name: 'github:// sources',
      slow: 'github://o/r/main/slow.json',
      next: 'github://o/r/main/next.json',
      nextUrl: 'https://api.github.com/repos/o/r/contents/next.json?ref=main',
    },
  ])('cancels the old request between $name', async ({ slow, next, nextUrl }) => {
    // The slow server sends nothing until its request is cancelled, then fails the way fetch does.
    const signals = new Map<string, AbortSignal>();
    const network = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (init?.signal) signals.set(url, init.signal);
      if (url === nextUrl) return Promise.resolve(new Response(JSON.stringify(history)));
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new TypeError('NetworkError when attempting to fetch resource.')));
      });
    });
    vi.stubGlobal('fetch', network);
    const { result } = renderHook(() => useHistory());

    act(() => result.current.load(slow));
    await waitFor(() => expect(network).toHaveBeenCalledTimes(1));
    act(() => result.current.load(next));

    await waitFor(() => expect(result.current.state).toMatchObject({ status: 'ready', history }));
    expect(result.current.source).toBe(next);
    expect(result.current.refresh).toBeNull();
    expect([...signals.entries()].filter(([, signal]) => signal.aborted).map(([url]) => url)).toHaveLength(1);
    expect(signals.get(nextUrl)?.aborted).toBe(false);
  });
});
