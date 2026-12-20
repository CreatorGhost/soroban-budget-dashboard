import { attachHistoryOrder, orderSnapshots } from './snapshotOrder';

export interface SnapshotFunction {
  name: string;
  fixture_id: string;
  cpu_instructions: number;
  // null when the RPC did not report memory (core SCHEMA.md 2.0).
  memory_bytes: number | null;
  read_bytes: number;
  write_bytes: number;
  // null or absent in snapshots written before core counted footprint entries.
  read_entries?: number | null;
  write_entries?: number | null;
  pct_of_network_cap: number;
}

export interface Snapshot {
  schema_version: string;
  network: string;
  generated_at: string;
  commit_sha: string;
  functions: SnapshotFunction[];
}

export interface SnapshotHistory {
  snapshots: Snapshot[];
  // Only in files the dashboard saved or its test generator wrote (see historyFile.ts). Not checked
  // on load, so it can be anything.
  dashboard_note?: unknown;
}

// Built-in sample history, shown with a "Sample data" note until a data source URL is entered.
// Its numbers are invented examples, not measurements.
const SAMPLE_HISTORY: SnapshotHistory = {
  snapshots: [
    {
      schema_version: "1.0",
      network: "testnet",
      generated_at: "2026-08-02T12:00:00Z",
      commit_sha: "a1b2c3d",
      functions: [
        { name: "mint", fixture_id: "test1", cpu_instructions: 1000, memory_bytes: 500, read_bytes: 200, write_bytes: 100, pct_of_network_cap: 0.05 },
        { name: "transfer", fixture_id: "test2", cpu_instructions: 800, memory_bytes: 400, read_bytes: 150, write_bytes: 80, pct_of_network_cap: 0.04 }
      ]
    },
    {
      schema_version: "1.0",
      network: "testnet",
      generated_at: "2026-08-03T12:00:00Z",
      commit_sha: "b2c3d4e",
      functions: [
        { name: "mint", fixture_id: "test1", cpu_instructions: 1050, memory_bytes: 500, read_bytes: 200, write_bytes: 100, pct_of_network_cap: 0.05 },
        { name: "transfer", fixture_id: "test2", cpu_instructions: 800, memory_bytes: 400, read_bytes: 150, write_bytes: 80, pct_of_network_cap: 0.04 }
      ]
    },
    {
      schema_version: "1.0",
      network: "testnet",
      generated_at: "2026-08-04T12:00:00Z",
      commit_sha: "c3d4e5f",
      functions: [
        { name: "mint", fixture_id: "test1", cpu_instructions: 1100, memory_bytes: 550, read_bytes: 210, write_bytes: 100, pct_of_network_cap: 0.06 },
        { name: "transfer", fixture_id: "test2", cpu_instructions: 820, memory_bytes: 410, read_bytes: 150, write_bytes: 80, pct_of_network_cap: 0.04 }
      ]
    },
    {
      schema_version: "1.0",
      network: "testnet",
      generated_at: "2026-08-05T12:00:00Z",
      commit_sha: "d4e5f6g",
      functions: [
        { name: "mint", fixture_id: "test1", cpu_instructions: 1600, memory_bytes: 600, read_bytes: 210, write_bytes: 120, pct_of_network_cap: 0.08 },
        { name: "transfer", fixture_id: "test2", cpu_instructions: 1200, memory_bytes: 500, read_bytes: 200, write_bytes: 100, pct_of_network_cap: 0.06 }
      ]
    },
    {
      schema_version: "1.0",
      network: "testnet",
      generated_at: "2026-08-06T12:00:00Z",
      commit_sha: "e5f6g7h",
      functions: [
        { name: "mint", fixture_id: "test1", cpu_instructions: 1200, memory_bytes: 550, read_bytes: 200, write_bytes: 100, pct_of_network_cap: 0.06 },
        { name: "transfer", fixture_id: "test2", cpu_instructions: 820, memory_bytes: 410, read_bytes: 150, write_bytes: 80, pct_of_network_cap: 0.04 }
      ]
    }
  ]
};

// Versions of core's snapshot schema (soroban-budget-core SCHEMA.md) this
// dashboard can read. Any other version is rejected rather than guessed at.
export const SUPPORTED_SCHEMA_VERSIONS = ['1.0', '2.0'];

export class RateLimitError extends Error {
  // When the data source says requests will be accepted again, if it said.
  readonly retryAt: Date | null;

  constructor(message: string, retryAt: Date | null) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAt = retryAt;
  }
}

type HeaderLookup = (name: string) => string | null;

// GitHub signals a rate limit with 403 or 429: x-ratelimit-remaining is 0 for
// the primary limit (x-ratelimit-reset is the reset time in epoch seconds), and
// a secondary limit says so in the message, sometimes with retry-after seconds.
// Any other 403 is not a rate limit.
export function rateLimitFrom(status: number, header: HeaderLookup, message: string, now = Date.now()): RateLimitError | null {
  if (status !== 403 && status !== 429) return null;
  const text = `The data source is rate-limiting requests (HTTP ${status}).`;
  const reset = Number(header('x-ratelimit-reset'));
  if (header('x-ratelimit-remaining') === '0' && reset > 0) {
    return new RateLimitError(text, new Date(reset * 1000));
  }
  const retryAfter = Number(header('retry-after'));
  if (retryAfter > 0) {
    return new RateLimitError(text, new Date(now + retryAfter * 1000));
  }
  if (status === 429 || /rate limit/i.test(message)) {
    return new RateLimitError(text, null);
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REQUIRED_FUNCTION_NUMBERS = [
  'cpu_instructions',
  'read_bytes',
  'write_bytes',
  'pct_of_network_cap',
] as const;

const OPTIONAL_FUNCTION_NUMBERS = [
  'read_entries',
  'write_entries',
] as const;

function isValidNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateFunctionEntry(
  fn: unknown,
  snapshotLabel: string,
  index: number,
): void {
  if (!isRecord(fn)) {
    throw new Error(`${snapshotLabel}, function ${index + 1} is not an object.`);
  }
  if (typeof fn.name !== 'string' || fn.name.trim() === '') {
    throw new Error(`${snapshotLabel}, function ${index + 1} has invalid "name": expected a non-empty string.`);
  }
  const fnLabel = `${snapshotLabel}, function "${fn.name}"`;

  if (fn.fixture_id !== undefined && typeof fn.fixture_id !== 'string') {
    throw new Error(`${fnLabel} has invalid "fixture_id": expected a string.`);
  }

  for (const field of REQUIRED_FUNCTION_NUMBERS) {
    if (!isValidNonNegativeFinite(fn[field])) {
      throw new Error(`${fnLabel} has invalid "${field}": expected a finite non-negative number.`);
    }
  }

  if (fn.memory_bytes !== null && !isValidNonNegativeFinite(fn.memory_bytes)) {
    throw new Error(`${fnLabel} has invalid "memory_bytes": expected a finite non-negative number or null.`);
  }

  for (const field of OPTIONAL_FUNCTION_NUMBERS) {
    const value = fn[field];
    if (value !== undefined && value !== null && !isValidNonNegativeFinite(value)) {
      throw new Error(`${fnLabel} has invalid "${field}": expected a finite non-negative number, null, or undefined.`);
    }
  }
}

function checkSnapshot(snapshot: unknown, i: number): asserts snapshot is Snapshot {
  const supported = SUPPORTED_SCHEMA_VERSIONS.join(', ');
  if (!isRecord(snapshot)) {
    throw new Error(`Snapshot ${i + 1} is not an object.`);
  }
  const commit = typeof snapshot.commit_sha === 'string' && snapshot.commit_sha !== ''
    ? ` (commit ${snapshot.commit_sha.substring(0, 7)})`
    : '';
  const snapshotLabel = `Snapshot ${i + 1}${commit}`;
  const version = snapshot.schema_version;
  if (typeof version !== 'string' || version === '') {
    throw new Error(`${snapshotLabel} has no schema_version. Supported versions: ${supported}.`);
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    throw new Error(`${snapshotLabel} has schema_version "${version}", which this dashboard does not support. Supported versions: ${supported}.`);
  }
  if (typeof snapshot.commit_sha !== 'string') {
    throw new Error(`${snapshotLabel} has invalid "commit_sha": expected a string.`);
  }
  if (typeof snapshot.generated_at !== 'string') {
    throw new Error(`${snapshotLabel} has invalid "generated_at": expected a string.`);
  }
  if (!Array.isArray(snapshot.functions)) {
    throw new Error(`${snapshotLabel} has no "functions" array.`);
  }
  snapshot.functions.forEach((fn: unknown, j: number) => {
    validateFunctionEntry(fn, snapshotLabel, j);
  });
}

// Checks the history's shape, every snapshot's schema_version and metadata, and
// every function entry before any field is used. Accepts a history object, a single snapshot, or a list of
// snapshots. Snapshots are put in time order only when every generated_at is valid; otherwise
// the file's order is kept. A repeated commit keeps its last copy (see orderSnapshots).
export function parseHistory(data: unknown): SnapshotHistory {
  if (isRecord(data) && Array.isArray(data.snapshots)) {
    data.snapshots.forEach(checkSnapshot);
    // The checks above cover what the dashboard relies on before reading fields.
    const original = data as unknown as SnapshotHistory;
    const { snapshots, order } = orderSnapshots(original.snapshots);
    const history = snapshots.length === original.snapshots.length && snapshots.every((snapshot, i) => snapshot === original.snapshots[i])
      ? original
      : { ...original, snapshots };
    attachHistoryOrder(history, order);
    return history;
  }
  if (Array.isArray(data)) {
    data.forEach(checkSnapshot);
    const { snapshots, order } = orderSnapshots(data as Snapshot[]);
    const history: SnapshotHistory = { snapshots };
    attachHistoryOrder(history, order);
    return history;
  }
  if (isRecord(data) && !('snapshots' in data) && ('schema_version' in data || 'functions' in data)) {
    checkSnapshot(data, 0);
    const history: SnapshotHistory = { snapshots: [data] };
    attachHistoryOrder(history, orderSnapshots([data]).order);
    return history;
  }
  throw new Error('The data source is not a snapshot history: expected an object with a "snapshots" array, a single snapshot, or a list of snapshots.');
}

// The reason in a GitHub error response, with its documentation link when there is one.
function githubErrorMessage(body: string): string {
  try {
    const data: unknown = JSON.parse(body);
    if (isRecord(data) && typeof data.message === 'string') {
      return typeof data.documentation_url === 'string' ? `${data.message} - ${data.documentation_url}` : data.message;
    }
  } catch {
    // Not JSON: the body is the message.
  }
  return body;
}

export interface GithubRepo {
  owner: string;
  repo: string;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

// The GitHub repository a data source points to, for the two documented GitHub forms:
// github://owner/repo/ref/path and https://raw.githubusercontent.com/owner/repo/ref/path.
// Any other source has no repository to link to, so it returns null; a repo is never guessed.
export function githubRepoFromUrl(dataSourceUrl: string): GithubRepo | null {
  if (!dataSourceUrl) return null;
  if (dataSourceUrl.startsWith('github://')) {
    const parts = dataSourceUrl.slice('github://'.length).split('/');
    if (parts.length < 4 || parts[0] === '' || parts[1] === '') return null;
    const owner = decodeSegment(parts[0]);
    const repo = decodeSegment(parts[1]);
    return owner && repo ? { owner, repo } : null;
  }
  let url: URL;
  try {
    url = new URL(dataSourceUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'raw.githubusercontent.com') return null;
  const parts = url.pathname.split('/').slice(1);
  if (parts.length < 4 || parts[0] === '' || parts[1] === '') return null;
  const owner = decodeSegment(parts[0]);
  const repo = decodeSegment(parts[1]);
  return owner && repo ? { owner, repo } : null;
}

// The Contents API address of a file. Each name is encoded, so one with a space, "#" or "?" works.
function contentsUrl(owner: string, repo: string, ref: string, path: string): string {
  const [o, r, p, q] = [owner, repo, path, ref].map(encodeURIComponent);
  return `https://api.github.com/repos/${o}/${r}/contents/${p}?ref=${q}`;
}

// A github:// read costs one of the 60 unauthenticated requests per hour, even when GitHub
// answers 304 Not Modified (checked 2026-10-28), so a result is reused for as long as the
// response's Cache-Control max-age says it is fresh (60 s on the Contents API), not asked again.
interface GithubCacheEntry {
  history: SnapshotHistory;
  fetchedAt: number;
  freshUntil: number;
}

const githubCache = new Map<string, GithubCacheEntry>();

// Seconds a response may be reused, from its Cache-Control header; 0 when it may not be.
export function maxAgeSeconds(cacheControl: string | null | undefined): number {
  if (!cacheControl || /no-store|no-cache/i.test(cacheControl)) return 0;
  const match = /(?:^|[,\s])max-age=(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : 0;
}

// When a github:// URL was last fetched, and until when that result is reused.
export function githubFetchInfo(dataSourceUrl: string): { fetchedAt: Date; freshUntil: Date } | null {
  const entry = githubCache.get(dataSourceUrl);
  return entry ? { fetchedAt: new Date(entry.fetchedAt), freshUntil: new Date(entry.freshUntil) } : null;
}

export function clearGithubCache(): void {
  githubCache.clear();
}

// A URL that serves a web page or another file instead of JSON would otherwise surface the
// parser's own message ("Unexpected token '<'"), which does not say what to fix.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('The data source did not return JSON. Check that the URL points to a history or snapshot JSON file.');
  }
}

// How long one load may take, from the request to the last byte of the answer (#109). A server that
// accepts the connection and then sends nothing would otherwise keep the page loading for ever.
export const REQUEST_TIMEOUT_MS = 30_000;

// A load that took longer than its time limit. The request has been cancelled.
export class TimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`The data source did not answer within ${timeoutMs / 1000} seconds, so the request was stopped. Check the address, or try again later.`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

function abortError(): Error {
  return new DOMException('The request was cancelled.', 'AbortError');
}

export interface FetchOptions {
  // Cancels the request. The promise then rejects with a DOMException named AbortError, which is not
  // a failure of the source and must not be shown as one.
  signal?: AbortSignal;
  // Defaults to REQUEST_TIMEOUT_MS. The promise rejects with a TimeoutError when it runs out.
  timeoutMs?: number;
  // The clock for the github:// reuse, for tests.
  now?: () => number;
}

// Loads a history. Every request, the sample data included, can be cancelled with `signal` and ends
// after `timeoutMs` at the latest, also when the server sends nothing at all.
export async function fetchSnapshotHistory(dataSourceUrl?: string, options: FetchOptions = {}): Promise<SnapshotHistory> {
  const { signal, timeoutMs = REQUEST_TIMEOUT_MS, now = Date.now } = options;
  if (signal?.aborted) throw abortError();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel);
  // Settles as soon as the request is stopped, even if a fetch does not honour its signal.
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(abortError()));
  });
  try {
    return await Promise.race([readHistory(dataSourceUrl, controller.signal, now), stopped]);
  } catch (error: unknown) {
    // A cancelled request is reported as cancelled, whatever error the stopped fetch gave.
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new TimeoutError(timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function readHistory(dataSourceUrl: string | undefined, signal: AbortSignal, now: () => number): Promise<SnapshotHistory> {
  if (!dataSourceUrl) {
    // No data source yet: show the sample history (the page labels it as sample data)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(parseHistory(SAMPLE_HISTORY)), 500);
      signal.addEventListener('abort', () => clearTimeout(timer));
    });
  }

  // Handle GitHub API integration
  // Expected format: github://owner/repo/branch/path/to/history.json
  if (dataSourceUrl.startsWith('github://')) {
    const parts = dataSourceUrl.replace('github://', '').split('/');
    if (parts.length >= 4) {
      const owner = parts[0];
      const repo = parts[1];
      const ref = parts[2];
      const path = parts.slice(3).join('/');

      const cached = githubCache.get(dataSourceUrl);
      if (cached && now() < cached.freshUntil) return cached.history;

      let content: string;
      let cacheControl: string | null;
      try {
        // The raw media type returns the file itself. The default JSON response leaves `content`
        // empty for files over 1 MB, which a long history of a contract with many functions
        // reaches (checked 2026-10-28).
        const response = await fetch(contentsUrl(owner, repo, ref, path), {
          headers: { Accept: 'application/vnd.github.v3.raw' },
          signal,
        });
        content = await response.text();
        if (!response.ok) {
          const message = githubErrorMessage(content);
          throw rateLimitFrom(response.status, name => response.headers.get(name), message) ?? new Error(message);
        }
        // A file arrives with the raw media type; a directory still arrives as its JSON listing.
        if (/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
          throw new Error('Not a valid file');
        }
        cacheControl = response.headers.get('cache-control');
      } catch (error: unknown) {
        if (error instanceof RateLimitError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`GitHub API fetch failed: ${message}`);
      }
      const history = parseHistory(parseJson(content));
      const fetchedAt = now();
      githubCache.set(dataSourceUrl, { history, fetchedAt, freshUntil: fetchedAt + maxAgeSeconds(cacheControl) * 1000 });
      return history;
    } else {
      throw new Error('Invalid github:// URL format. Expected github://owner/repo/branch/path');
    }
  }

  // Standard fetch for normal URLs
  const response = await fetch(dataSourceUrl, { signal });
  if (!response.ok) {
    const rateLimit = rateLimitFrom(response.status, name => response.headers.get(name), response.statusText);
    if (rateLimit) throw rateLimit;
    // HTTP/2 responses have no status text, so the status code is always shown.
    const status = response.statusText ? `HTTP ${response.status} ${response.statusText}` : `HTTP ${response.status}`;
    throw new Error(`Failed to fetch history: ${status}`);
  }
  return parseHistory(parseJson(await response.text()));
}
