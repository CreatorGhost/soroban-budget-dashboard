import { describe, it, expect, vi, afterEach } from 'vitest';
import { clearGithubCache, fetchSnapshotHistory, githubFetchInfo, githubRepoFromUrl, maxAgeSeconds, parseHistory, rateLimitFrom, RateLimitError, REQUEST_TIMEOUT_MS, TimeoutError } from './api';
import { historyOrderInfo } from './snapshotOrder';

// Stands in for the network on github:// reads; a response body can be read only once, so each
// call gets a new Response.
const githubFetch = vi.fn<typeof fetch>();

function githubResponds(body: string, headers: Record<string, string> = {}, status = 200) {
  vi.stubGlobal('fetch', githubFetch);
  githubFetch.mockImplementation(async () => new Response(body, {
    status,
    headers: { 'content-type': 'application/vnd.github.v3.raw; charset=utf-8', ...headers },
  }));
}

function headers(values: Record<string, string | undefined>) {
  return (name: string) => values[name] ?? null;
}

function snapshot(version: unknown, extra: Record<string, unknown> = {}) {
  return { schema_version: version, network: 'testnet', generated_at: '', commit_sha: 'abcdef0123', functions: [], ...extra };
}

function validFn(extra: Record<string, unknown> = {}) {
  return {
    name: 'mint',
    fixture_id: 'test1',
    cpu_instructions: 1000,
    memory_bytes: 500,
    read_bytes: 200,
    write_bytes: 100,
    pct_of_network_cap: 0.05,
    ...extra,
  };
}

describe('parseHistory', () => {
  it.each([
    { name: 'accepts a history with schema 1.0', data: { snapshots: [snapshot('1.0')] } },
    { name: 'accepts a history with schema 2.0', data: { snapshots: [snapshot('2.0')] } },
    { name: 'accepts schema 1.0', data: { snapshots: [snapshot('1.0', { functions: [validFn({ memory_bytes: 0 })] })] } },
    { name: 'accepts schema 2.0 with null memory_bytes and omitted entry counts', data: { snapshots: [snapshot('2.0', { functions: [validFn({ memory_bytes: null })] })] } },
    { name: 'accepts schema 2.0 with null or numeric entry counts', data: { snapshots: [snapshot('2.0', { functions: [validFn({ read_entries: null, write_entries: 0 })] })] } },
    { name: 'accepts an empty history', data: { snapshots: [] } },
  ])('$name', ({ data }) => {
    expect(parseHistory(data)).toBe(data);
  });

  it.each([
    { name: 'a schema 1.0 snapshot', version: '1.0' },
    { name: 'a schema 2.0 snapshot', version: '2.0' },
  ])('accepts $name as a one-entry history', ({ version }) => {
    const single = snapshot(version);
    expect(parseHistory(single)).toEqual({ snapshots: [single] });
  });

  it('keeps the file order of a list when any snapshot has no valid time', () => {
    const later = snapshot('2.0', { generated_at: '2026-10-27T14:07:44Z', commit_sha: 'later' });
    const earlier = snapshot('2.0', { generated_at: '2026-10-27T14:07:42Z', commit_sha: 'earlier' });
    const undated = snapshot('1.0', { generated_at: '', commit_sha: 'undated' });

    const parsed = parseHistory([later, undated, earlier]);

    expect(parsed.snapshots.map(s => s.commit_sha)).toEqual(['later', 'undated', 'earlier']);
    expect(historyOrderInfo(parsed)).toEqual({ allTimes: false, reordered: false, repeated: [] });
  });

  it('orders a list by generated_at when every time is valid and says it reordered', () => {
    const later = snapshot('2.0', { generated_at: '2026-10-27T14:07:44Z', commit_sha: 'later' });
    const earlier = snapshot('2.0', { generated_at: '2026-10-27T14:07:42Z', commit_sha: 'earlier' });

    const parsed = parseHistory([later, earlier]);

    expect(parsed.snapshots.map(s => s.commit_sha)).toEqual(['earlier', 'later']);
    expect(historyOrderInfo(parsed)?.reordered).toBe(true);
  });

  it('orders a history object by generated_at when every time is valid, keeping other fields', () => {
    const later = snapshot('2.0', { generated_at: '2026-10-27T14:07:44Z', commit_sha: 'later' });
    const earlier = snapshot('2.0', { generated_at: '2026-10-27T14:07:42Z', commit_sha: 'earlier' });
    const data = { snapshots: [later, earlier], dashboard_note: { not_measured: 'sample' } };

    const parsed = parseHistory(data);

    expect(parsed.snapshots.map(s => s.commit_sha)).toEqual(['earlier', 'later']);
    expect(parsed.dashboard_note).toEqual({ not_measured: 'sample' });
    expect(historyOrderInfo(parsed)?.reordered).toBe(true);
  });

  it('keeps the last copy of a repeated commit and records which measurement counts', () => {
    const first = snapshot('1.0', { generated_at: '2026-10-27T14:07:40Z', commit_sha: 'aaaaaaa', functions: [validFn({ cpu_instructions: 1000 })] });
    const earlier = snapshot('1.0', { generated_at: '2026-10-27T14:07:42Z', commit_sha: 'bbbbbbb', functions: [validFn({ cpu_instructions: 1100 })] });
    const later = snapshot('1.0', { generated_at: '2026-10-27T14:07:44Z', commit_sha: 'bbbbbbb', functions: [validFn({ cpu_instructions: 1200 })] });

    const parsed = parseHistory({ snapshots: [first, earlier, later] });

    expect(parsed.snapshots).toEqual([first, later]);
    const repeated = historyOrderInfo(parsed)?.repeated ?? [];
    expect(repeated).toHaveLength(1);
    expect(repeated[0].commit).toBe('bbbbbbb');
    expect(repeated[0].kept).toBe(later);
    expect(repeated[0].dropped).toEqual([earlier]);
    expect(repeated[0].different).toBe(true);
  });

  it('accepts an empty list as an empty history', () => {
    expect(parseHistory([])).toEqual({ snapshots: [] });
  });

  it.each([
    { name: 'rejects a non-history object', data: { foo: 1 }, error: /expected an object with a "snapshots" array, a single snapshot, or a list of snapshots/ },
    { name: 'rejects a missing snapshots array', data: { snapshots: {} }, error: /expected an object with a "snapshots" array/ },
    { name: 'rejects a snapshot that is not an object in a history', data: { snapshots: ['x'] }, error: /^Snapshot 1 is not an object/ },
    { name: 'rejects a snapshot that is not an object in a single snapshot list', data: ['x'], error: /^Snapshot 1 is not an object/ },
    { name: 'rejects a missing schema_version in a history', data: { snapshots: [snapshot(undefined)] }, error: /^Snapshot 1 \(commit abcdef0\) has no schema_version\. Supported versions: 1\.0, 2\.0\./ },
    { name: 'rejects a missing schema_version in a single snapshot', data: snapshot(undefined), error: /^Snapshot 1 \(commit abcdef0\) has no schema_version/ },
    { name: 'rejects a numeric schema_version', data: { snapshots: [snapshot(2)] }, error: /has no schema_version/ },
    { name: 'rejects an unknown schema_version in a history', data: { snapshots: [snapshot('2.0'), snapshot('3.0')] }, error: /^Snapshot 2 \(commit abcdef0\) has schema_version "3\.0", which this dashboard does not support/ },
    { name: 'rejects an unknown schema_version in a single snapshot', data: snapshot('3.0'), error: /^Snapshot 1 \(commit abcdef0\) has schema_version "3\.0", which this dashboard does not support/ },
    { name: 'rejects an unknown schema_version in a list', data: [snapshot('2.0'), snapshot('3.0')], error: /^Snapshot 2 \(commit abcdef0\) has schema_version "3\.0", which this dashboard does not support/ },
    { name: 'rejects a missing functions array in a history', data: { snapshots: [snapshot('2.0', { functions: null })] }, error: /has no "functions" array/ },
    { name: 'rejects a missing functions array in a single snapshot', data: snapshot('2.0', { functions: null }), error: /has no "functions" array/ },
    { name: 'rejects non-string commit_sha', data: { snapshots: [snapshot('2.0', { commit_sha: 123 })] }, error: /^Snapshot 1 has invalid "commit_sha"/ },
    { name: 'rejects non-string generated_at', data: { snapshots: [snapshot('2.0', { generated_at: null })] }, error: /^Snapshot 1 \(commit abcdef0\) has invalid "generated_at"/ },
    { name: 'rejects a function entry that is not an object', data: { snapshots: [snapshot('2.0', { functions: ['bad'] })] }, error: /^Snapshot 1 \(commit abcdef0\), function 1 is not an object/ },
    { name: 'rejects a function entry with empty name', data: { snapshots: [snapshot('2.0', { functions: [validFn({ name: '   ' })] })] }, error: /^Snapshot 1 \(commit abcdef0\), function 1 has invalid "name"/ },
    { name: 'rejects negative cpu_instructions', data: { snapshots: [snapshot('2.0', { functions: [validFn({ cpu_instructions: -1 })] })] }, error: /^Snapshot 1 \(commit abcdef0\), function "mint" has invalid "cpu_instructions"/ },
    { name: 'rejects non-finite pct_of_network_cap', data: { snapshots: [snapshot('2.0', { functions: [validFn({ pct_of_network_cap: Number.NaN })] })] }, error: /^Snapshot 1 \(commit abcdef0\), function "mint" has invalid "pct_of_network_cap"/ },
    { name: 'rejects negative memory_bytes', data: { snapshots: [snapshot('2.0', { functions: [validFn({ memory_bytes: -5 })] })] }, error: /^Snapshot 1 \(commit abcdef0\), function "mint" has invalid "memory_bytes"/ },
    { name: 'rejects string read_entries', data: { snapshots: [snapshot('2.0', { functions: [validFn({ read_entries: '3' })] })] }, error: /^Snapshot 1 \(commit abcdef0\), function "mint" has invalid "read_entries"/ },
  ])('$name', ({ data, error }) => {
    expect(() => parseHistory(data)).toThrow(error);
  });
});

describe('githubRepoFromUrl', () => {
  it.each([
    { name: 'a github:// history', url: 'github://BudgetGate/budgetgate-action-test/budgetgate-history/history.json', want: { owner: 'BudgetGate', repo: 'budgetgate-action-test' } },
    { name: 'a raw.githubusercontent.com history', url: 'https://raw.githubusercontent.com/BudgetGate/budgetgate-action-test/budgetgate-history/history.json', want: { owner: 'BudgetGate', repo: 'budgetgate-action-test' } },
    { name: 'percent-encoded segments', url: 'github://own%20er/re%2Fpo/main/history.json', want: { owner: 'own er', repo: 're/po' } },
    { name: 'another https host', url: 'https://example.test/BudgetGate/repo/main/history.json', want: null },
    { name: 'a raw URL over http', url: 'http://raw.githubusercontent.com/o/r/main/history.json', want: null },
    { name: 'a github.com page URL', url: 'https://github.com/o/r/blob/main/history.json', want: null },
    { name: 'github:// without enough parts', url: 'github://owner/repo', want: null },
    { name: 'github:// with an empty owner', url: 'github:///repo/main/history.json', want: null },
    { name: 'a raw URL with too few segments', url: 'https://raw.githubusercontent.com/owner/repo', want: null },
    { name: 'a raw URL without a ref', url: 'https://raw.githubusercontent.com/owner/repo/', want: null },
    { name: 'an empty string', url: '', want: null },
    { name: 'a malformed URL', url: 'not a url', want: null },
  ])('$name → $want', ({ url, want }) => {
    expect(githubRepoFromUrl(url)).toEqual(want);
  });
});

describe('rateLimitFrom', () => {
  const now = Date.UTC(2026, 9, 27, 12, 0, 0);

  it.each([
    { name: 'primary limit: 403 with remaining 0 uses the reset time', status: 403, h: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793102400' }, message: 'API rate limit exceeded', retryAt: new Date(1793102400 * 1000) },
    { name: 'primary limit on 429', status: 429, h: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793102400' }, message: '', retryAt: new Date(1793102400 * 1000) },
    { name: 'secondary limit with retry-after', status: 403, h: { 'retry-after': '60' }, message: 'You have exceeded a secondary rate limit', retryAt: new Date(now + 60_000) },
    { name: 'secondary limit without retry-after', status: 403, h: {}, message: 'You have exceeded a secondary rate limit', retryAt: null },
    { name: '429 without headers', status: 429, h: {}, message: 'Too Many Requests', retryAt: null },
  ])('$name', ({ status, h, message, retryAt }) => {
    const result = rateLimitFrom(status, headers(h), message, now);
    expect(result).toBeInstanceOf(RateLimitError);
    expect(result?.retryAt).toEqual(retryAt);
    expect(result?.message).toBe(`The data source is rate-limiting requests (HTTP ${status}).`);
  });

  it.each([
    { name: 'a 403 that is not a rate limit', status: 403, h: { 'x-ratelimit-remaining': '42' }, message: 'Resource not accessible' },
    { name: 'a 404', status: 404, h: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793102400' }, message: 'Not Found' },
  ])('ignores $name', ({ status, h, message }) => {
    expect(rateLimitFrom(status, headers(h), message, now)).toBeNull();
  });
});

describe('fetchSnapshotHistory', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    githubFetch.mockReset();
    clearGithubCache();
  });

  it('turns a rate-limited fetch into a RateLimitError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', {
      status: 403,
      statusText: 'Forbidden',
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793102400' },
    })));

    const error = await fetchSnapshotHistory('https://example.test/history.json').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAt).toEqual(new Date(1793102400 * 1000));
  });

  // HTTP/2 responses have no status text, so the status code is always shown.
  it.each([
    { name: 'HTTP/1 with status text', statusText: 'Not Found', expected: 'Failed to fetch history: HTTP 404 Not Found' },
    { name: 'HTTP/2 without status text', statusText: '', expected: 'Failed to fetch history: HTTP 404' },
  ])('keeps other HTTP errors as plain errors ($name)', async ({ statusText, expected }) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404, statusText })));

    const error = await fetchSnapshotHistory('https://example.test/history.json').catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RateLimitError);
    expect((error as Error).message).toBe(expected);
  });

  it('says plainly when a URL returns something other than JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<!DOCTYPE html><html></html>')));

    await expect(fetchSnapshotHistory('https://example.test/')).rejects.toThrow(
      'The data source did not return JSON. Check that the URL points to a history or snapshot JSON file.');
  });

  it('says plainly when a GitHub file is not JSON', async () => {
    githubResponds('# README');

    await expect(fetchSnapshotHistory('github://owner/repo/main/README.md')).rejects.toThrow(
      'The data source did not return JSON. Check that the URL points to a history or snapshot JSON file.');
  });

  it('rejects a fetched history with an unknown schema_version', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ snapshots: [snapshot('3.0')] }))));

    await expect(fetchSnapshotHistory('https://example.test/history.json')).rejects.toThrow(/schema_version "3\.0"/);
  });

  it('loads a single snapshot as a one-entry history', async () => {
    const single = snapshot('2.0');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(single))));

    await expect(fetchSnapshotHistory('https://example.test/snapshot.json')).resolves.toEqual({ snapshots: [single] });
  });

  it('loads a list of snapshots ordered by generated_at', async () => {
    const later = snapshot('2.0', { generated_at: '2026-10-27T14:07:44Z', commit_sha: 'bbbbbbb' });
    const earlier = snapshot('2.0', { generated_at: '2026-10-27T14:07:42Z', commit_sha: 'aaaaaaa' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([later, earlier]))));

    const history = await fetchSnapshotHistory('https://example.test/snapshots.json');
    expect(history.snapshots.map(s => s.commit_sha)).toEqual(['aaaaaaa', 'bbbbbbb']);
  });

  it('turns a rate-limited GitHub request into a RateLimitError', async () => {
    githubResponds(
      JSON.stringify({ message: 'API rate limit exceeded for 203.0.113.1.' }),
      { 'content-type': 'application/json; charset=utf-8', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793102400' },
      403,
    );

    const error = await fetchSnapshotHistory('github://owner/repo/main/history.json').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
  });

  it('reads and checks a history file from GitHub as raw content', async () => {
    const history = { snapshots: [snapshot('2.0')] };
    githubResponds(JSON.stringify(history));

    await expect(fetchSnapshotHistory('github://owner/repo/main/history.json')).resolves.toEqual(history);
    expect(githubFetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.github.com/repos/owner/repo/contents/history.json?ref=main',
      { headers: { Accept: 'application/vnd.github.v3.raw' }, signal: expect.any(AbortSignal) },
    );
  });

  it.each([
    { name: 'folders', url: 'github://o/r/main/a/b/history.json', want: 'o/r/contents/a%2Fb%2Fhistory.json?ref=main' },
    { name: 'a space, # and ?', url: 'github://o/r/main/my runs/a#1?.json', want: 'o/r/contents/my%20runs%2Fa%231%3F.json?ref=main' },
    { name: 'a percent sign', url: 'github://o/r/main/100%.json', want: 'o/r/contents/100%25.json?ref=main' },
    { name: 'letters outside ASCII', url: 'github://o/r/main/é.json', want: 'o/r/contents/%C3%A9.json?ref=main' },
    { name: '& and + in the branch', url: 'github://o/r/a&b+c/h.json', want: 'o/r/contents/h.json?ref=a%26b%2Bc' },
  ])('encodes $name in a GitHub address', async ({ url, want }) => {
    githubResponds(JSON.stringify({ snapshots: [] }));

    await fetchSnapshotHistory(url);
    expect(githubFetch.mock.calls[0][0]).toBe(`https://api.github.com/repos/${want}`);
  });

  it('keeps GitHub\'s own reason for other errors', async () => {
    githubResponds(
      JSON.stringify({ message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' }),
      { 'content-type': 'application/json; charset=utf-8' },
      404,
    );

    await expect(fetchSnapshotHistory('github://owner/repo/main/history.json')).rejects.toThrow(
      /^GitHub API fetch failed: Not Found - https:\/\/docs\.github\.com\/rest$/);
  });

  it('says when GitHub cannot be reached', async () => {
    vi.stubGlobal('fetch', githubFetch);
    githubFetch.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(fetchSnapshotHistory('github://owner/repo/main/history.json')).rejects.toThrow('GitHub API fetch failed: Failed to fetch');
  });

  // GitHub's JSON form of a file over 1 MB: no content (checked on a 2.4 MB file, 2026-10-28).
  // The raw form has its own content type, so JSON can only come back for something that is not a file.
  it.each([
    { name: 'a directory listing', data: [{ type: 'file', name: 'history.json' }] },
    { name: 'a JSON file object without content', data: { type: 'file', encoding: 'none', content: '' } },
  ])('rejects $name', async ({ data }) => {
    githubResponds(JSON.stringify(data), { 'content-type': 'application/json; charset=utf-8' });

    await expect(fetchSnapshotHistory('github://owner/repo/main/history')).rejects.toThrow('GitHub API fetch failed: Not a valid file');
  });

  describe('reusing GitHub reads', () => {
    const url = 'github://owner/repo/main/history.json';
    const history = { snapshots: [snapshot('2.0')] };
    // The Contents API's own header (checked 2026-10-28).
    const fresh60 = { 'cache-control': 'public, max-age=60, s-maxage=60' };

    it('reuses a result for its max-age and fetches again after it', async () => {
      githubResponds(JSON.stringify(history), fresh60);
      const t0 = Date.UTC(2026, 9, 29, 12, 0, 0);

      await fetchSnapshotHistory(url, { now: () => t0 });
      await expect(fetchSnapshotHistory(url, { now: () => t0 + 59_999 })).resolves.toEqual(history);
      expect(githubFetch).toHaveBeenCalledTimes(1);
      expect(githubFetchInfo(url)).toEqual({ fetchedAt: new Date(t0), freshUntil: new Date(t0 + 60_000) });

      await fetchSnapshotHistory(url, { now: () => t0 + 60_000 });
      expect(githubFetch).toHaveBeenCalledTimes(2);
      expect(githubFetchInfo(url)?.fetchedAt).toEqual(new Date(t0 + 60_000));
    });

    it('fetches every time when the response has no max-age', async () => {
      githubResponds(JSON.stringify(history));

      await fetchSnapshotHistory(url, { now: () => 1000 });
      await fetchSnapshotHistory(url, { now: () => 1001 });
      expect(githubFetch).toHaveBeenCalledTimes(2);
    });

    it('keeps each URL separately', async () => {
      githubResponds(JSON.stringify(history), fresh60);

      await fetchSnapshotHistory(url, { now: () => 1000 });
      await fetchSnapshotHistory('github://owner/repo/main/other.json', { now: () => 1001 });
      expect(githubFetch).toHaveBeenCalledTimes(2);
    });

    it('does not keep a history that fails its checks', async () => {
      githubResponds(JSON.stringify({ snapshots: [snapshot('3.0')] }), fresh60);

      await expect(fetchSnapshotHistory(url, { now: () => 1000 })).rejects.toThrow(/schema_version "3\.0"/);
      expect(githubFetchInfo(url)).toBeNull();
    });
  });
});

// #109: a load can be cancelled, and it never waits for ever.
describe('fetchSnapshotHistory time limit and cancelling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearGithubCache();
  });

  const sources = [
    { name: 'an https:// source', url: 'https://example.test/history.json' },
    { name: 'a github:// source', url: 'github://owner/repo/main/history.json' },
  ];

  // A server that accepts the request and then sends nothing. Like fetch, it rejects when its
  // signal is aborted, unless told to ignore the signal.
  function silentServer({ honoursSignal = true } = {}) {
    const server = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (honoursSignal && signal) {
        signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
      }
    }));
    vi.stubGlobal('fetch', server);
    return server;
  }

  function signalOf(server: ReturnType<typeof silentServer>): AbortSignal {
    const signal = server.mock.calls[0][1]?.signal;
    if (!signal) throw new Error('fetch was called without a signal');
    return signal;
  }

  it.each(sources)('stops waiting for $name after the time limit', async ({ url }) => {
    vi.useFakeTimers();
    const server = silentServer();
    let settled: unknown = 'pending';
    void fetchSnapshotHistory(url).catch((error: unknown) => { settled = error; });

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeInstanceOf(TimeoutError);
    expect((settled as Error).message).toBe('The data source did not answer within 30 seconds, so the request was stopped. Check the address, or try again later.');
    expect(signalOf(server).aborted).toBe(true);
  });

  it.each(sources)('stops waiting for $name even if the fetch ignores its signal', async ({ url }) => {
    vi.useFakeTimers();
    silentServer({ honoursSignal: false });
    const answer = fetchSnapshotHistory(url, { timeoutMs: 1000 });
    const check = expect(answer).rejects.toThrow(TimeoutError);

    await vi.advanceTimersByTimeAsync(1000);
    await check;
  });

  it.each(sources)('cancels $name when the caller aborts, without calling it a failure of the source', async ({ url }) => {
    const server = silentServer();
    const controller = new AbortController();
    const answer = fetchSnapshotHistory(url, { signal: controller.signal });

    controller.abort();
    const error = await answer.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'AbortError', message: 'The request was cancelled.' });
    expect(error).not.toBeInstanceOf(TimeoutError);
    expect(signalOf(server).aborted).toBe(true);
  });

  it.each(sources)('makes no request to $name when the caller has already aborted', async ({ url }) => {
    const server = silentServer();
    const controller = new AbortController();
    controller.abort();

    await expect(fetchSnapshotHistory(url, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(server).not.toHaveBeenCalled();
  });

  it.each(sources)('leaves no timer behind after $name answers', async ({ url }) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ snapshots: [] }))));

    await expect(fetchSnapshotHistory(url)).resolves.toEqual({ snapshots: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can cancel the sample data too', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const answer = fetchSnapshotHistory('', { signal: controller.signal });

    controller.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('maxAgeSeconds', () => {
  it.each([
    { header: 'public, max-age=60, s-maxage=60', want: 60 },
    { header: 'max-age=300', want: 300 },
    { header: 'private, max-age=60', want: 60 },
    { header: 'no-cache', want: 0 },
    { header: 'max-age=60, no-store', want: 0 },
    { header: 's-maxage=60', want: 0 },
    { header: '', want: 0 },
    { header: undefined, want: 0 },
  ])('$header → $want', ({ header, want }) => {
    expect(maxAgeSeconds(header)).toBe(want);
  });
});
