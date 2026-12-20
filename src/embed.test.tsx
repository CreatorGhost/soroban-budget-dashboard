import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as api from './api';
import type { SnapshotFunction, SnapshotHistory } from './api';
import Embed from './pages/Embed';

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return {
    ...actual,
    fetchSnapshotHistory: vi.fn(),
  };
});

// Recharts' ResponsiveContainer needs ResizeObserver, which jsdom does not provide.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const fetchHistory = vi.mocked(api.fetchSnapshotHistory);

function fn(name: string, cpu: number): SnapshotFunction {
  return {
    name,
    fixture_id: `${name}_fixture`,
    cpu_instructions: cpu,
    memory_bytes: null,
    read_bytes: 10,
    write_bytes: 5,
    pct_of_network_cap: 0.1,
  };
}

const history: SnapshotHistory = {
  snapshots: [
    {
      schema_version: '2.0',
      network: 'testnet',
      generated_at: '2026-08-01T12:00:00Z',
      commit_sha: 'aaaaaaa',
      functions: [fn('mint', 100), fn('burn', 50)],
    },
    {
      schema_version: '2.0',
      network: 'testnet',
      generated_at: '2026-08-02T12:00:00Z',
      commit_sha: 'bbbbbbb',
      functions: [fn('mint', 120), fn('burn', 50)],
    },
  ],
};

describe('embed view', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for source and function in the address', () => {
    render(<Embed search="?function=mint" />);
    expect(screen.getByRole('alert')).toHaveTextContent('embed.html?source=<history URL>&function=<name>');
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('rejects an unknown metric', () => {
    render(<Embed search="?source=https%3A%2F%2Fexample.test%2Fh.json&function=mint&metric=abi" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Unknown metric "abi"');
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('shows one read-only chart with a link to the full dashboard', async () => {
    fetchHistory.mockResolvedValue(history);
    render(<Embed search="?source=https%3A%2F%2Fexample.test%2Fh.json&function=mint" />);

    expect(await screen.findByRole('heading', { name: 'mint · CPU instructions' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'mint · CPU instructions over 2 snapshots' })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Open the full dashboard' });
    expect(link).toHaveAttribute('href', '/');
    expect(link).toHaveAttribute('target', '_top');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
  });

  it('shows a missing function within the small space', async () => {
    fetchHistory.mockResolvedValue(history);
    render(<Embed search="?source=https%3A%2F%2Fexample.test%2Fh.json&function=swap" />);
    expect(await screen.findByRole('note')).toHaveTextContent('Function "swap" is not in this history.');
  });

  it('shows a load error within the small space', async () => {
    fetchHistory.mockRejectedValue(new Error('Failed to fetch history: HTTP 404'));
    render(<Embed search="?source=https%3A%2F%2Fexample.test%2Fh.json&function=mint" />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The data could not be loaded');
    expect(alert).toHaveTextContent('Failed to fetch history: HTTP 404');
  });

  // #109
  it('cancels the old load when the source changes and never shows its error', async () => {
    const signals: AbortSignal[] = [];
    fetchHistory.mockImplementationOnce((_source, options) => new Promise((_resolve, reject) => {
      if (options?.signal) signals.push(options.signal);
      options?.signal?.addEventListener('abort', () => reject(new TypeError('Failed to fetch')));
    }));
    fetchHistory.mockResolvedValue(history);
    const { rerender, unmount } = render(<Embed search="?source=https%3A%2F%2Fexample.test%2Fslow.json&function=mint" />);

    rerender(<Embed search="?source=github%3A%2F%2Fo%2Fr%2Fmain%2Fh.json&function=mint" />);
    expect(signals[0].aborted).toBe(true);
    expect(await screen.findByRole('img', { name: 'mint · CPU instructions over 2 snapshots' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchHistory).toHaveBeenLastCalledWith('github://o/r/main/h.json', { signal: expect.any(AbortSignal) });

    const last = fetchHistory.mock.lastCall?.[1]?.signal;
    unmount();
    expect(last?.aborted).toBe(true);
  });
});
