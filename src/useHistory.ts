import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchSnapshotHistory, githubFetchInfo, RateLimitError } from './api';
import type { SnapshotHistory } from './api';

export interface FetchInfo {
  fetchedAt: Date;
  freshUntil: Date;
}

export type HistoryState =
  | { status: 'loading' }
  // At least one snapshot. fetchInfo is null unless the source is a github:// URL.
  | { status: 'ready'; history: SnapshotHistory; fetchInfo: FetchInfo | null }
  | { status: 'empty' }
  | { status: 'rate-limited'; error: RateLimitError }
  | { status: 'failed'; error: Error };

// What happened to a reload of the history on the page, which stays in `state` meanwhile.
export type RefreshState =
  | { status: 'refreshing' }
  // loadedAt is when the history still on the page was loaded.
  | { status: 'failed'; error: Error; failedAt: Date; loadedAt: Date };

type ReadyState = Extract<HistoryState, { status: 'ready' }>;

const LOADING: HistoryState = { status: 'loading' };
const REFRESHING: RefreshState = { status: 'refreshing' };

function loadedState(source: string, history: SnapshotHistory): HistoryState {
  if (history.snapshots.length === 0) return { status: 'empty' };
  return { status: 'ready', history, fetchInfo: source.startsWith('github://') ? githubFetchInfo(source) : null };
}

// What the page shows after the reader cancelled a load with the Cancel button.
export const CANCELLED_MESSAGE = 'Loading was cancelled. Load the source again to try once more.';

function failedState(error: unknown): HistoryState {
  if (error instanceof RateLimitError) return { status: 'rate-limited', error };
  return { status: 'failed', error: error instanceof Error ? error : new Error(String(error)) };
}

interface Loaded {
  source: string;
  state: ReadyState;
  loadedAt: Date;
}

// Every load is a new object, and a result counts only for the load it belongs to, so an old
// answer can never be shown for a newer request. A null request loads nothing.
// A request that is replaced (another load, clear) or whose page goes away is cancelled, not just
// ignored, and its cancellation is never shown as an error (#109).
function useHistoryRequest(initial: { source: string } | null) {
  const [request, setRequest] = useState(initial);
  const [result, setResult] = useState<{ request: object; state: HistoryState; at: Date } | null>(null);
  // The last history that loaded, for as long as its source is the current one.
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The running request and the controller that cancels it.
  const running = useRef<{ request: object; controller: AbortController } | null>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    running.current = { request, controller };
    const finish = (state: HistoryState) => {
      if (controller.signal.aborted) return;
      running.current = null;
      const at = new Date();
      setResult({ request, state, at });
      if (state.status === 'ready') setLoaded({ source: request.source, state, loadedAt: at });
      else if (state.status === 'empty') setLoaded(null);
    };
    fetchSnapshotHistory(request.source, { signal: controller.signal }).then(
      history => finish(loadedState(request.source, history)),
      // A cancelled request rejects too; finish() drops it, so it never shows as an error.
      (error: unknown) => finish(failedState(error)),
    );
    return () => {
      controller.abort();
      if (running.current?.controller === controller) running.current = null;
    };
  }, [request]);

  // Stops the running request, if any, and says on the page that it was cancelled.
  const cancel = useCallback(() => {
    const current = running.current;
    if (!current) return;
    running.current = null;
    current.controller.abort();
    setResult({ request: current.request, state: { status: 'failed', error: new Error(CANCELLED_MESSAGE) }, at: new Date() });
  }, []);

  const load = useCallback((source: string) => {
    setLoaded(previous => (previous?.source === source ? previous : null));
    setRequest({ source });
  }, []);
  const clear = useCallback(() => {
    setLoaded(null);
    setRequest(null);
  }, []);

  const answer = request && result?.request === request ? result : null;
  // The state of the current request alone.
  const latest = request && (answer?.state ?? LOADING);
  // The same, except that a reload of the same source keeps the history that loaded last, and
  // `refresh` says how the reload is going.
  let state = latest;
  let refresh: RefreshState | null = null;
  if (loaded && state?.status === 'loading') {
    state = loaded.state;
    refresh = REFRESHING;
  } else if (loaded && answer && (answer.state.status === 'failed' || answer.state.status === 'rate-limited')) {
    refresh = { status: 'failed', error: answer.state.error, failedAt: answer.at, loadedAt: loaded.loadedAt };
    state = loaded.state;
  }
  return { request, latest, state, refresh, load, clear, cancel };
}

// Loads the history of a source: '' is the sample data, shown first. load() with the same source
// reloads it: the loaded history stays in `state` and `refresh` says how the reload is going.
// Loading another source drops the old history at once and cancels its request. cancel() stops the
// running request.
export function useHistory(): {
  source: string;
  state: HistoryState;
  refresh: RefreshState | null;
  load: (source: string) => void;
  cancel: () => void;
} {
  const { request, state, refresh, load, cancel } = useHistoryRequest({ source: '' });
  return { source: request?.source ?? '', state: state ?? LOADING, refresh, load, cancel };
}

// A second, independent history, empty until a source is loaded: its loading and errors never
// touch the first. clear() empties it again.
export function useSecondHistory(): {
  source: string | null;
  state: HistoryState | null;
  load: (source: string) => void;
  clear: () => void;
} {
  const { request, latest, load, clear } = useHistoryRequest(null);
  return { source: request?.source ?? null, state: latest, load, clear };
}
