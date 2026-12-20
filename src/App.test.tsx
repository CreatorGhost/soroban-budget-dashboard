import { cloneElement, isValidElement } from 'react';
import type { ComponentProps } from 'react';
import { act, createEvent, render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HELP } from './metricHelp';
import App from './App';
import * as api from './api';
import type { Snapshot, SnapshotFunction, SnapshotHistory } from './api';
import { RECENT_SOURCES_KEY } from './recentSources';
import { CANCELLED_MESSAGE } from './useHistory';
import { CANCEL_AFTER_MS } from './components/StateScreens';
import { NUMBER_SETTINGS_KEY } from './numbers';
import { TIME_SETTINGS_KEY } from './time';
import { MUTED_ALERTS_KEY } from './mutedAlerts';

// Mock the API fetch module
vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return {
    ...actual,
    fetchSnapshotHistory: vi.fn(),
    githubFetchInfo: vi.fn(() => null),
  };
});

// Counts chart renders, to check that typing in the data source box leaves the charts alone.
// ResponsiveContainer is counted because jsdom has no layout: it measures 0x0 and never renders
// the LineChart inside it. Tests that need a drawn chart set drawCharts.drawn, which gives
// each chart a fixed size instead.
const chartRender = vi.hoisted(() => vi.fn());
const drawCharts = vi.hoisted(() => ({ drawn: false }));
vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  const CountedResponsiveContainer = (props: ComponentProps<typeof actual.ResponsiveContainer>) => {
    chartRender();
    if (drawCharts.drawn && isValidElement<{ width?: number; height?: number }>(props.children)) {
      return cloneElement(props.children, { width: 800, height: 300 });
    }
    return <actual.ResponsiveContainer {...props} />;
  };
  // A stand-in for the Brush, whose dragging jsdom cannot do, so tests can pick a range.
  const TestBrush = ({ onChange }: ComponentProps<typeof actual.Brush>) => (
    <foreignObject>
      <button type="button" onClick={() => onChange?.({ startIndex: 1, endIndex: 2 })}>Select snapshots 2 to 3</button>
    </foreignObject>
  );
  return { ...actual, ResponsiveContainer: CountedResponsiveContainer, Brush: TestBrush };
});

// Recharts' ResponsiveContainer needs ResizeObserver, which jsdom does not provide.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const fetchHistory = vi.mocked(api.fetchSnapshotHistory);
// Every load can be cancelled (#109).
const withSignal = { signal: expect.any(AbortSignal) };

// Loads that never answer, like a server that keeps the connection open and sends nothing. Each
// rejects only when it is cancelled, as fetch does. Gives the signal of every load.
function hangingLoads() {
  const signals: AbortSignal[] = [];
  fetchHistory.mockImplementation((_source, options) => new Promise((_resolve, reject) => {
    const signal = options?.signal;
    if (!signal) return;
    signals.push(signal);
    signal.addEventListener('abort', () => reject(new DOMException('The request was cancelled.', 'AbortError')));
  }));
  return signals;
}

function fn(name: string, cpu: number): SnapshotFunction {
  return {
    name,
    fixture_id: `${name}_fixture`,
    cpu_instructions: cpu,
    memory_bytes: 0,
    read_bytes: 0,
    write_bytes: 0,
    pct_of_network_cap: 0,
  };
}

function snapshot(commit: string, functions: SnapshotFunction[]): Snapshot {
  return {
    schema_version: '1.0',
    network: 'testnet',
    generated_at: '2026-08-01T12:00:00Z',
    commit_sha: commit,
    functions,
  };
}

describe('Dashboard App UI Component', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('shows loading state initially', () => {
    // An unresolved promise keeps the page in its loading state.
    fetchHistory.mockReturnValue(new Promise(() => {}));
    render(<App />);
    expect(screen.getByText(/Loading the data/i)).toBeInTheDocument();
  });

  describe('a slow load (#109)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('offers a Cancel button after a few seconds, and cancelling stops the request', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const signals = hangingLoads();
      render(<App />);

      act(() => { vi.advanceTimersByTime(CANCEL_AFTER_MS - 1); });
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByText(/This is taking a while/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(signals[0].aborted).toBe(true);
      expect(screen.getByText('The data could not be loaded')).toBeInTheDocument();
      expect(screen.getByText(CANCELLED_MESSAGE)).toBeInTheDocument();
      expect(screen.queryByText(/Loading the data/i)).not.toBeInTheDocument();
    });

    it('waits again before offering Cancel for the next source', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const signals = hangingLoads();
      render(<App />);
      act(() => { vi.advanceTimersByTime(CANCEL_AFTER_MS); });
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/history.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
      expect(screen.getByText(/Loading the data/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(CANCEL_AFTER_MS); });
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    });

    it('shows the new source, not an error from the cancelled one', async () => {
      const signals = hangingLoads();
      render(<App />);
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });

      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/history.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));

      await screen.findByText('Resource use');
      expect(signals[0].aborted).toBe(true);
      expect(screen.queryByText('The data could not be loaded')).not.toBeInTheDocument();
    });

    it('says when a load ran out of time', async () => {
      fetchHistory.mockRejectedValue(new api.TimeoutError(api.REQUEST_TIMEOUT_MS));
      render(<App />);

      expect(await screen.findByText('The data could not be loaded')).toBeInTheDocument();
      expect(screen.getByText(/did not answer within 30 seconds/)).toBeInTheDocument();
    });
  });

  it('displays an error message when data fetching fails', async () => {
    const errorMsg = 'Failed to fetch history: Not Found';
    fetchHistory.mockRejectedValue(new Error(errorMsg));

    render(<App />);

    expect(await screen.findByText('The data could not be loaded')).toBeInTheDocument();
    expect(screen.getByText(errorMsg)).toBeInTheDocument();
  });

  it('shows a rate-limited state with the retry time', async () => {
    const retryAt = new Date(Date.UTC(2026, 9, 27, 13, 0, 0));
    // UTC in the sortable form, so the test does not depend on this computer's zone or language.
    window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
    fetchHistory.mockRejectedValue(new api.RateLimitError('The data source is rate-limiting requests (HTTP 403).', retryAt));

    render(<App />);

    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
    expect(screen.getByText('The data source is rate-limiting requests (HTTP 403).')).toBeInTheDocument();
    expect(screen.getByText('Too many requests').parentElement).toHaveTextContent('Try again after 2026-10-27 13:00:00 UTC');
    expect(screen.queryByText('The data could not be loaded')).not.toBeInTheDocument();
  });

  it('shows the empty state when the history has no snapshots', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [] });

    render(<App />);

    expect(await screen.findByText('No snapshots')).toBeInTheDocument();
  });

  it('renders a one-snapshot history as a single snapshot with its guide', async () => {
    const history: SnapshotHistory = {
      snapshots: [snapshot('abc1234', [fn('mint', 100), fn('burn', 200)])],
    };
    fetchHistory.mockResolvedValue(history);

    render(<App />);

    expect(await screen.findByText('Resource use')).toBeInTheDocument();
    expect(screen.getByText('Regression status')).toBeInTheDocument();
    expect(screen.getByText('Not enough snapshots')).toBeInTheDocument();
    expect(screen.queryByText('Clear')).not.toBeInTheDocument();
    expect(screen.getByText(/Needs two snapshots to compare/)).toBeInTheDocument();
    expect(screen.getByRole('note', { name: 'Single snapshot' })).toHaveTextContent('one measurement, not a history');
    expect(screen.getByRole('note', { name: 'Single snapshot' })).toHaveTextContent('history-branch');
    expect(screen.getByRole('heading', { name: 'Latest commit' }).parentElement?.parentElement).toHaveTextContent('abc1234');

    const picker = screen.getByRole('combobox', { name: /Function/i });
    expect(picker).toHaveValue('All functions together');
    fireEvent.focus(picker);
    expect(screen.getByRole('option', { name: 'All functions together' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'mint' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'burn' })).toBeInTheDocument();

    expect(screen.getByText('functions')).toBeInTheDocument();
  });

  it('drops the single-snapshot guide and shows Clear once there is a history', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [
        snapshot('aaaaaaa', [fn('mint', 100)]),
        snapshot('bbbbbbb', [fn('mint', 100)]),
      ],
    });
    render(<App />);

    expect(await screen.findByText('Clear')).toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'Single snapshot' })).not.toBeInTheDocument();
    expect(screen.queryByText('Not enough snapshots')).not.toBeInTheDocument();
  });

  describe('keyboard shortcuts', () => {
    const history = () => ({
      snapshots: [snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 50)]), snapshot('bbbbbbb', [fn('mint', 100), fn('burn', 50)])],
    });
    const key = (k: string, target: Element = document.body) => fireEvent.keyDown(target, { key: k });
    const picked = () => (screen.getByRole('combobox', { name: 'Function:' }) as HTMLInputElement).placeholder;

    it('moves between functions and back to all', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      await screen.findByText('Regression status');
      const first = picked();

      key('j');
      await waitFor(() => expect(picked()).toBe('mint'));
      key('j');
      await waitFor(() => expect(picked()).toBe('burn'));
      key('k');
      await waitFor(() => expect(picked()).toBe('mint'));
      key('a');
      await waitFor(() => expect(picked()).toBe(first));
    });

    it('focuses the source field and the function search', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      await screen.findByText('Regression status');

      key('u');
      expect(screen.getByRole('combobox', { name: 'Data source URL' })).toHaveFocus();
      // Typing in the field types; it is not a shortcut.
      key('j', screen.getByRole('combobox', { name: 'Data source URL' }));
      expect(screen.getByRole('combobox', { name: 'Data source URL' })).toHaveFocus();
      key('/', document.body);
      expect(screen.getByRole('combobox', { name: 'Function:' })).toHaveFocus();
    });

    it('opens the help window with ?, keeps focus inside, and returns it on Escape', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      await screen.findByText('Regression status');
      const opener = screen.getByRole('button', { name: /SHORTCUTS/ });
      opener.focus();

      key('?', opener);
      const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
      const close = within(dialog).getByRole('button', { name: 'Close' });
      const toggle = within(dialog).getByRole('checkbox', { name: 'Use keyboard shortcuts' });
      expect(close).toHaveFocus();
      expect(dialog).toHaveTextContent('Next function');

      fireEvent.keyDown(close, { key: 'Tab' });
      expect(toggle).toHaveFocus();
      fireEvent.keyDown(toggle, { key: 'Tab', shiftKey: true });
      expect(close).toHaveFocus();
      // Shortcuts do not act behind the open window.
      key('j', close);
      expect(picked()).not.toBe('mint');

      fireEvent.keyDown(close, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });

    it('can be turned off, which is remembered, and the button still opens the help', async () => {
      fetchHistory.mockResolvedValue(history());
      const { unmount } = render(<App />);
      await screen.findByText('Regression status');
      fireEvent.click(screen.getByRole('button', { name: /SHORTCUTS/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Use keyboard shortcuts' }));
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));

      key('j');
      key('?');
      expect(picked()).not.toBe('mint');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      unmount();
      render(<App />);
      await screen.findByText('Regression status');
      key('j');
      expect(picked()).not.toBe('mint');
      fireEvent.click(screen.getByRole('button', { name: /SHORTCUTS/ }));
      expect(screen.getByRole('checkbox', { name: 'Use keyboard shortcuts' })).not.toBeChecked();
    });
  });

  describe('print summary', () => {
    it('names the sample data, the network, the latest commit and the time of printing', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100)]), snapshot('bbbbbbb1234', [fn('mint', 100)])] });
      render(<App />);

      const summary = (await screen.findByText('Budget Gate cost report')).parentElement!;
      expect(summary).toHaveClass('hidden');
      expect(summary).toHaveTextContent('Sample data: built-in examples, not measurements of any contract');
      expect(summary).toHaveTextContent('Networktestnet');
      expect(summary).toHaveTextContent('Latest commitbbbbbbb1234');
      expect(summary).toHaveTextContent('Printed');
    });

    it('names the applied source, an unknown network and the time printing starts', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [{ ...snapshot('', [fn('mint', 100)]), generated_at: '' }] });
      render(<App />);
      await screen.findByText('Budget Gate cost report');
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'github://acme/vault/main/history.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));

      await waitFor(() =>
        expect(screen.getByText('Budget Gate cost report').parentElement!).toHaveTextContent('Sourcegithub://acme/vault/main/history.json'),
      );
      const summary = screen.getByText('Budget Gate cost report').parentElement!;
      expect(summary).toHaveTextContent('Networknot recorded');
      expect(summary).toHaveTextContent('Latest commitnot recorded');

      const printedAt = new Date(Date.UTC(2026, 11, 19, 9, 30));
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(printedAt);
      act(() => { window.dispatchEvent(new Event('beforeprint')); });
      vi.useRealTimers();
      expect(summary).toHaveTextContent(`Printed${printedAt.toLocaleString()}`);
    });
  });

  it('labels the built-in history as sample data, with no demo button or sync badge', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });

    render(<App />);

    const note = await screen.findByRole('note', { name: 'Sample data' });
    expect(note).toHaveTextContent('not measurements of any contract');
    expect(fetchHistory).toHaveBeenCalledWith('', withSignal);
    expect(screen.queryByText(/RUN DEMO BUDGET TEST/)).not.toBeInTheDocument();
    expect(screen.queryByText(/TESTNET_SYNC_ACTIVE/)).not.toBeInTheDocument();
  });

  it('drops the sample data label once a data source URL is applied', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });

    render(<App />);
    await screen.findByRole('note', { name: 'Sample data' });

    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/history.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));

    await screen.findByText('Resource use');
    expect(fetchHistory).toHaveBeenLastCalledWith('https://example.test/history.json', withSignal);
    expect(screen.queryByRole('note', { name: 'Sample data' })).not.toBeInTheDocument();
  });

  // In a production build, re-rendering the charts on every keystroke crashed the page after
  // about 30 characters (React error #185). Typing must not re-render them at all.
  it('does not re-render the charts while a data source URL is typed', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });

    render(<App />);
    await screen.findByText('Resource use');
    const rendersBefore = chartRender.mock.calls.length;
    expect(rendersBefore).toBeGreaterThan(0);

    const input = screen.getByPlaceholderText('Data source URL') as HTMLInputElement;
    for (const ch of 'https://raw.githubusercontent.com/o/r/budgetgate-history/history.json') {
      fireEvent.change(input, { target: { value: input.value + ch } });
    }

    expect(input.value).toBe('https://raw.githubusercontent.com/o/r/budgetgate-history/history.json');
    expect(chartRender).toHaveBeenCalledTimes(rendersBefore);
  });

  it('charts CPU, ledger bytes and footprint entries, and says when entries were not reported', async () => {
    // fn() builds schema 1.0 functions, which have no entry counts.
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });

    render(<App />);

    expect(await screen.findByRole('region', { name: 'CPU instructions' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Ledger bytes' })).toBeInTheDocument();
    const entries = screen.getByRole('region', { name: 'Footprint entries' });
    expect(entries).toHaveTextContent('Not reported in these snapshots.');
    expect(screen.queryByText(/MEMORY_BYTES/)).not.toBeInTheDocument();
  });

  describe('vertical axis switch', () => {
    beforeEach(() => {
      localStorage.clear();
      fetchHistory.mockResolvedValue({
        snapshots: [snapshot('aaaaaaa', [fn('mint', 100)]), snapshot('bbbbbbb', [fn('mint', 40_000_000)])],
      });
    });

    const axisGroup = (chart: string) => screen.getByRole('group', { name: `${chart} axis` });

    it('starts at zero on every chart and changes one chart at a time', async () => {
      // A 1% change, far from zero.
      fetchHistory.mockResolvedValue({
        snapshots: [snapshot('aaaaaaa', [fn('mint', 1_000_000)]), snapshot('bbbbbbb', [fn('mint', 1_010_000)])],
      });
      render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });

      expect(within(axisGroup('CPU instructions')).getByLabelText('From zero')).toBeChecked();
      expect(within(axisGroup('Ledger bytes')).getByLabelText('From zero')).toBeChecked();

      fireEvent.click(within(axisGroup('CPU instructions')).getByLabelText('Fit data'));

      expect(within(axisGroup('CPU instructions')).getByLabelText('Fit data')).toBeChecked();
      expect(within(axisGroup('Ledger bytes')).getByLabelText('From zero')).toBeChecked();
      expect(screen.getByRole('region', { name: 'CPU instructions' })).toHaveTextContent(/Axis starts at .*not at zero/);
      // The all-charts switch shows no choice while the charts differ.
      const all = screen.getByRole('group', { name: 'Vertical axis for all charts' });
      expect(within(all).queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    });

    it('sets all charts at once and remembers the choice in this browser', async () => {
      const { unmount } = render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });

      fireEvent.click(within(screen.getByRole('group', { name: 'Vertical axis for all charts' })).getByLabelText('Log'));

      expect(within(axisGroup('CPU instructions')).getByLabelText('Log')).toBeChecked();
      expect(screen.getByRole('region', { name: 'CPU instructions' })).toHaveTextContent(/Log scale: each gridline is ten times/);

      unmount();
      render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });
      expect(within(axisGroup('CPU instructions')).getByLabelText('Log')).toBeChecked();
    });

    it('disables Log where the values span less than a factor of ten', async () => {
      localStorage.setItem('budgetgate.axisModes', JSON.stringify({ bytes: 'log' }));
      render(<App />);
      await screen.findByRole('region', { name: 'Ledger bytes' });

      // Every byte count is 0, so a saved Log choice shows the default instead.
      expect(within(axisGroup('Ledger bytes')).getByLabelText('Log')).toBeDisabled();
      expect(within(axisGroup('Ledger bytes')).getByLabelText('From zero')).toBeChecked();
      expect(within(axisGroup('CPU instructions')).getByLabelText('Log')).toBeEnabled();
    });

    it('fits a selected range by default, and keeps an explicit choice over that', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [100, 200, 250, 100].map((cpu, i) => snapshot('abcd'[i].repeat(7), [fn('mint', cpu)])),
      });
      drawCharts.drawn = true;
      try {
        render(<App />);
        await screen.findByRole('region', { name: 'CPU instructions' });
        const checked = () => within(axisGroup('CPU instructions')).getByRole('radio', { checked: true });
        expect(checked()).toHaveAccessibleName('From zero');

        fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));
        expect(checked()).toHaveAccessibleName('Fit data');

        fireEvent.click(within(axisGroup('CPU instructions')).getByLabelText('From zero'));
        expect(checked()).toHaveAccessibleName('From zero');
      } finally {
        drawCharts.drawn = false;
      }
    });

    it('offers no axis choice in the percent change view', async () => {
      render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });

      fireEvent.click(screen.getByRole('button', { name: '% change' }));

      // The horizontal axis (#238) is not a vertical-axis choice.
      expect(screen.queryAllByRole('group', { name: /axis/i }).filter(g => g.getAttribute('aria-label') !== 'Horizontal axis')).toHaveLength(0);
    });

    it('gives each compared metric its own switch, and the all-charts switch reaches them', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 5)]), snapshot('bbbbbbb', [fn('mint', 4000), fn('burn', 7)])],
      });
      render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });
      fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'burn' }));

      fireEvent.click(within(screen.getByRole('group', { name: 'Vertical axis for all charts' })).getByLabelText('Fit data'));

      expect(within(axisGroup('CPU instructions')).getByLabelText('Fit data')).toBeChecked();
      expect(within(axisGroup('Read bytes')).getByLabelText('Fit data')).toBeChecked();
    });

    it('points to Log when one value flattens the others', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: ['a', 'b', 'c', 'd'].map((c, i) => snapshot(c.repeat(7), [fn('mint', i === 3 ? 40_000_000 : 100 + i)])),
      });
      render(<App />);

      expect(await screen.findByRole('region', { name: 'CPU instructions' })).toHaveTextContent(/Choose Log to read the rest/);
    });
  });

  it.each([
    { name: 'flags a CPU increase above 10% between the last two snapshots', cpu: 111, status: 'Regression Detected', offenders: 1 },
    { name: 'stays clear for a CPU increase of 10% or less', cpu: 110, status: 'Clear', offenders: 0 },
  ])('$name', async ({ cpu, status, offenders }) => {
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa', [fn('mint', 100)]),
        snapshot('bbbbbbb', [fn('mint', cpu)]),
      ],
    };
    fetchHistory.mockResolvedValue(history);

    render(<App />);

    expect(await screen.findByText(status)).toBeInTheDocument();
    expect(screen.queryAllByRole('list', { name: 'Functions with a regression' })).toHaveLength(offenders);
  });

  describe('regression offenders', () => {
    function regressionCard() {
      return screen.getByText('Regression status').closest('.glass-panel') as HTMLElement;
    }

    it('lists the functions driving Regression Detected with their before → after metrics and opens a history', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 291573), fn('burn', 200), fn('hold', 100)]),
          snapshot('bbbbbbb', [fn('mint', 449005), fn('burn', 260), fn('hold', 110)]),
        ],
      });
      render(<App />);

      expect(await screen.findByText('Regression Detected')).toBeInTheDocument();
      const card = regressionCard();
      expect(card).toHaveTextContent('Flags a rise of more than 10% in any of the five metrics, or any rise from 0, since the previous snapshot.');
      const list = within(card).getByRole('list', { name: 'Functions with a regression' });
      expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual([
        'mint CPU instructions 291,573 → 449,005 (+54%)',
        'burn CPU instructions 200 → 260 (+30%)',
      ]);
      expect(list).not.toHaveTextContent('hold');

      fireEvent.click(within(list).getByRole('button', { name: 'Show history of burn' }));
      expect(screen.getByRole('region', { name: 'History of burn' })).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('burn');
    });

    it('leaves out a name repeated in a snapshot', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 100)]),
          snapshot('bbbbbbb', [fn('mint', 100), fn('mint', 900), fn('burn', 200)]),
        ],
      });
      render(<App />);

      expect(await screen.findByText('Regression Detected')).toBeInTheDocument();
      const list = within(regressionCard()).getByRole('list', { name: 'Functions with a regression' });
      expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual([
        'burn CPU instructions 100 → 200 (+100%)',
      ]);
    });

    it('shows at most three offenders and counts the rest', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('alpha', 100), fn('beta', 100), fn('gamma', 100), fn('delta', 100)]),
          snapshot('bbbbbbb', [fn('alpha', 200), fn('beta', 200), fn('gamma', 200), fn('delta', 200)]),
        ],
      });
      render(<App />);

      expect(await screen.findByText('Regression Detected')).toBeInTheDocument();
      const card = regressionCard();
      const list = within(card).getByRole('list', { name: 'Functions with a regression' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(3);
      expect(card).toHaveTextContent('and 1 more function');
      expect(within(list).getByRole('button', { name: 'Show history of delta' })).toBeInTheDocument();
      expect(within(list).queryByRole('button', { name: 'Show history of gamma' })).not.toBeInTheDocument();
    });
  });

  it('flags non-CPU regressions such as write_bytes tripling and lists affected functions and metrics', async () => {
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa', [{ ...fn('mint', 100), write_bytes: 100 }]),
        snapshot('bbbbbbb', [{ ...fn('mint', 100), write_bytes: 300 }]),
      ],
    };
    fetchHistory.mockResolvedValue(history);

    render(<App />);

    expect(await screen.findByText('Regression Detected')).toBeInTheDocument();
    expect(screen.getByText('1 function: Write bytes')).toBeInTheDocument();
  });

  it('flags a rise from zero on any metric', async () => {
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa', [{ ...fn('mint', 100), write_bytes: 0 }]),
        snapshot('bbbbbbb', [{ ...fn('mint', 100), write_bytes: 50 }]),
      ],
    };
    fetchHistory.mockResolvedValue(history);

    render(<App />);

    expect(await screen.findByText('Regression Detected')).toBeInTheDocument();
    expect(screen.getByText('1 function: Write bytes')).toBeInTheDocument();
  });

  describe('refresh and fetch time', () => {
    function applyUrl(url: string) {
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    }

    it('reloads when the same URL is applied again', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      applyUrl('https://example.test/history.json');
      await screen.findByText('Resource use');
      applyUrl('https://example.test/history.json');
      await screen.findByText('Resource use');

      expect(fetchHistory.mock.calls.map(c => c[0])).toEqual(['', 'https://example.test/history.json', 'https://example.test/history.json']);
    });

    it('says when a github:// history was fetched and until when it is reused', async () => {
      const fetchedAt = new Date(Date.UTC(2026, 9, 29, 12, 0, 0));
      const freshUntil = new Date(Date.UTC(2026, 9, 29, 12, 1, 0));
      window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
      vi.mocked(api.githubFetchInfo).mockReturnValue({ fetchedAt, freshUntil });
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');
      expect(screen.queryByRole('status', { name: 'Fetch time' })).not.toBeInTheDocument();

      applyUrl('github://o/r/budgetgate-history/history.json');

      const status = await screen.findByRole('status', { name: 'Fetch time' });
      expect(status).toHaveTextContent('Fetched from GitHub at 2026-10-29 12:00:00 UTC');
      expect(status).toHaveTextContent('Refreshing before 2026-10-29 12:01:00 UTC');
      expect(status).toHaveTextContent('reuses this copy');
      expect(api.githubFetchInfo).toHaveBeenCalledWith('github://o/r/budgetgate-history/history.json');
    });

    const url = 'https://example.test/history.json';
    const two = (last: number): SnapshotHistory => ({
      snapshots: [snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 5)]), snapshot('bbbbbbb', [fn('mint', last), fn('burn', 5)])],
    });

    // Loads the URL, opens mint's history and starts a refresh that the test answers itself.
    async function refreshWithMintOpen() {
      fetchHistory.mockResolvedValue(two(101));
      render(<App />);
      await screen.findByText('Resource use');
      applyUrl(url);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'mint' }));
      expect(screen.queryByRole('note', { name: 'Sample data' })).not.toBeInTheDocument();
      const page = screen.getByText('Resource use');

      const answer = {} as { resolve: (history: SnapshotHistory) => void; reject: (error: Error) => void };
      fetchHistory.mockReturnValue(new Promise((resolve, reject) => { Object.assign(answer, { resolve, reject }); }));
      applyUrl(url);
      expect(screen.getByRole('status', { name: 'Refresh' })).toHaveTextContent('Refreshing...');
      expect(screen.queryByText(/Establishing connection/)).not.toBeInTheDocument();
      // The same element, not a new one: the page was not rebuilt, so it keeps its scroll position.
      expect(screen.getByText('Resource use')).toBe(page);
      return { answer, page };
    }

    it('keeps the page and the selected function during a refresh, then shows the new data', async () => {
      const { answer, page } = await refreshWithMintOpen();
      answer.resolve(two(104));

      await waitFor(() => expect(screen.getByRole('table')).toHaveTextContent('104'));
      expect(screen.getByRole('checkbox', { name: 'mint' })).toBeChecked();
      expect(screen.getByRole('status', { name: 'Refresh' })).toBeEmptyDOMElement();
      expect(screen.getByText('Resource use')).toBe(page);
    });

    it('keeps the old data when a refresh fails, with the reason and its time', async () => {
      const { answer, page } = await refreshWithMintOpen();
      answer.reject(new Error('Failed to fetch history: HTTP 500'));

      const alert = await screen.findByRole('alert', { name: 'Refresh failed' });
      expect(alert).toHaveTextContent('Failed to fetch history: HTTP 500');
      expect(alert).toHaveTextContent(/This is still the data loaded at .*\d/);
      expect(screen.getByText('Resource use')).toBe(page);
      expect(screen.getByRole('checkbox', { name: 'mint' })).toBeChecked();
      expect(screen.getByRole('table')).toHaveTextContent('101');
      expect(screen.queryByText('The data could not be loaded')).not.toBeInTheDocument();
    });

    it('drops the old data at once when the source changes', async () => {
      await refreshWithMintOpen();
      fetchHistory.mockRejectedValue(new Error('gone'));
      applyUrl('https://example.test/other.json');

      expect(screen.queryByText('Resource use')).not.toBeInTheDocument();
      expect(screen.getByText(/Loading the data/)).toBeInTheDocument();
      expect(await screen.findByText('The data could not be loaded')).toBeInTheDocument();
      expect(screen.queryByRole('alert', { name: 'Refresh failed' })).not.toBeInTheDocument();
    });
  });

  describe('download', () => {
    it('saves the whole history or the shown functions', async () => {
      const blobs: Blob[] = [];
      const names: string[] = [];
      URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:x'; });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        names.push(this.download);
      });
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 5)])] });
      render(<App />);
      const panel = within(await screen.findByRole('group', { name: 'Download' }));

      expect(panel.getByRole('button', { name: 'Only what is shown' })).toBeDisabled();
      fireEvent.click(panel.getByRole('button', { name: 'Whole history' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
      fireEvent.click(panel.getByRole('button', { name: 'Only what is shown' }));
      click.mockRestore();

      expect(names).toEqual([
        expect.stringMatching(/^sample-data-\d{4}-\d\d-\d\d-history\.json$/),
        expect.stringMatching(/^sample-data-\d{4}-\d\d-\d\d-history-part\.json$/),
      ]);
      const [whole, part] = await Promise.all(blobs.map(async blob => JSON.parse(await blob.text())));
      expect(whole.dashboard_note.not_measured).toBe('sample');
      expect(whole.snapshots[0].functions).toHaveLength(2);
      expect(part.dashboard_note).toMatchObject({ not_measured: 'sample', part: { functions: ['mint'] } });
      expect(part.snapshots[0].functions.map((f: SnapshotFunction) => f.name)).toEqual(['mint']);
    });

    it.each([
      { kind: 'sample', label: 'Sample data' },
      { kind: 'generated', label: 'Generated data' },
    ])('labels a loaded file that is marked as $kind', async ({ kind, label }) => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');
      fetchHistory.mockResolvedValue({ dashboard_note: { not_measured: kind }, snapshots: [snapshot('bbbbbbb', [fn('mint', 100)])] });
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/h.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));

      await screen.findAllByText('bbbbbbb');
      expect(screen.getByRole('note', { name: label })).toHaveTextContent('not measurements of any contract');
    });
  });

  it('links the alerts and the charts to the guide', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100)])] });
    render(<App />);
    const guide = 'https://budgetgate.github.io/docs/dashboard/reading-charts';
    expect(await screen.findByRole('link', { name: 'How to read these charts' })).toHaveAttribute('href', guide);
    expect(screen.getByRole('link', { name: 'What an alert means and what to do' })).toHaveAttribute('href', `${guide}#trend-alerts`);
  });

  describe('trend alerts', () => {
    it('flags a function whose CPU crept up over three commits and opens its history', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('c000001', [fn('mint', 1000), fn('burn', 500)]),
          snapshot('c000002', [fn('mint', 1040), fn('burn', 500)]),
          snapshot('c000003', [fn('mint', 1080), fn('burn', 500)]),
          snapshot('c000004', [fn('mint', 1142), fn('burn', 500)]),
        ],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      expect(alerts).toHaveTextContent('CPU instructions rose in each of the last 3 measurements, +14.2% in total (no single step above 10%)');
      // Compact by default, with enough digits to tell the values apart; screen readers get the whole value.
      const shown = (el: HTMLElement) => [...el.querySelectorAll('[data-copy] [aria-hidden="true"]')].map(n => n.textContent);
      expect(shown(alerts)).toEqual(['1K', '1.04K', '1.08K', '1.14K']);
      expect(alerts).toHaveTextContent('1,000 instructions (c000001) → 1.04K1,040 instructions (c000002) → 1.08K1,080 instructions (c000003) → 1.14K1,142 instructions (c000004)');
      expect(alerts).not.toHaveTextContent('burn');
      // The single-commit card does not see this: no step is above 10%.
      expect(screen.getByText('Clear')).toBeInTheDocument();

      fireEvent.click(within(alerts).getByRole('button', { name: 'Show history of mint' }));
      expect(screen.getByRole('region', { name: 'History of mint' })).toBeInTheDocument();
    });

    it('flags a share of network cap projected to reach 80%', async () => {
      const capped = (commit: string, pct: number) => snapshot(commit, [{ ...fn('mint', 1000), pct_of_network_cap: pct }]);
      fetchHistory.mockResolvedValue({
        snapshots: [capped('c1', 22), capped('c2', 27), capped('c3', 31), capped('c4', 36), capped('c5', 41)],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      expect(alerts).toHaveTextContent('Share of network cap 41%: projected to reach 80% in about 9 commits (+4.7 points per commit)');
      expect(alerts).toHaveTextContent('Last 5: 22%, 27%, 31%, 36%, 41%');
      expect(alerts).not.toHaveTextContent('The cap rule needs');
    });

    it('draws the projection behind a cap alert, with the same numbers in words', async () => {
      const capped = (commit: string, pct: number) => snapshot(commit, [{ ...fn('mint', 1000), pct_of_network_cap: pct }]);
      fetchHistory.mockResolvedValue({
        snapshots: [capped('c1', 22), capped('c2', 27), capped('c3', 31), capped('c4', 36), capped('c5', 41)],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      const caption = 'Straight-line estimate from the last 5 measurements of the share of network cap (solid line with dots): 22%, 27%, 31%, 36%, 41%. '
        + 'Continued from the latest share at the fitted +4.7 points per commit (dashed line), it reaches the 80% limit (dotted line) '
        + '8.3 commits after the latest measurement, so in about 9 commits.';
      const chart = within(alerts).getByRole('img', { name: caption });
      expect(alerts).toHaveTextContent(caption);

      const part = (name: string) => chart.querySelector(`[data-part="${name}"]`) as SVGElement;
      expect(part('measured').getAttribute('points')?.split(' ')).toHaveLength(5);
      expect(chart.querySelectorAll('circle')).toHaveLength(5);
      // The dashed line starts at the latest measured point and ends on the limit line.
      const projection = part('projection');
      expect(projection).toHaveAttribute('stroke-dasharray', '5 3');
      expect(part('limit')).toHaveAttribute('stroke-dasharray', '1 3');
      expect(part('measured')).not.toHaveAttribute('stroke-dasharray');
      expect(projection.getAttribute('y2')).toBe(part('limit').getAttribute('y1'));
      expect(`${Number(projection.getAttribute('x1')).toFixed(1)},${Number(projection.getAttribute('y1')).toFixed(1)}`)
        .toBe(part('measured').getAttribute('points')?.split(' ')[4]);
    });

    it('draws no projection when the share is already at the limit', async () => {
      const capped = (commit: string, pct: number) => snapshot(commit, [{ ...fn('mint', 1000), pct_of_network_cap: pct }]);
      fetchHistory.mockResolvedValue({
        snapshots: [capped('c1', 70), capped('c2', 75), capped('c3', 78), capped('c4', 79), capped('c5', 81)],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      const chart = within(alerts).getByRole('img', { name: /already at or above the 80% limit \(dotted line\), so there is nothing to project\.$/ });
      expect(chart.querySelector('[data-part="projection"]')).toBeNull();
      expect(chart.querySelector('[data-part="limit"]')).not.toBeNull();
      expect(alerts).toHaveTextContent('Straight-line estimate from the last 5 measurements of the share of network cap (solid line with dots): 70%, 75%, 78%, 79%, 81%.');
    });

    it('draws no chart for a creep alert', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('c000001', [fn('mint', 1000)]),
          snapshot('c000002', [fn('mint', 1040)]),
          snapshot('c000003', [fn('mint', 1080)]),
          snapshot('c000004', [fn('mint', 1142)]),
        ],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      expect(within(alerts).getByRole('button', { name: 'Show history of mint' })).toBeInTheDocument();
      expect(within(alerts).queryByRole('img')).not.toBeInTheDocument();
    });

    describe('muting', () => {
      const crept = () => ({
        snapshots: [
          snapshot('c000001', [fn('mint', 1000), fn('burn', 500)]),
          snapshot('c000002', [fn('mint', 1040), fn('burn', 550)]),
          snapshot('c000003', [fn('mint', 1080), fn('burn', 600)]),
          snapshot('c000004', [fn('mint', 1142), fn('burn', 660)]),
        ],
      });
      const stored = () => JSON.parse(window.localStorage.getItem(MUTED_ALERTS_KEY) ?? 'null');

      it('mutes an alert until it changes, counts it, and restores it', async () => {
        fetchHistory.mockResolvedValue(crept());
        render(<App />);

        const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
        expect(alerts).toHaveTextContent('Muted alerts are kept only in this browser, for this data source.');
        fireEvent.click(within(alerts).getByRole('button', { name: 'Mute the alert on CPU instructions of mint until its value changes' }));

        expect(within(alerts).queryByRole('button', { name: 'Show history of mint' })).not.toBeInTheDocument();
        expect(within(alerts).getByRole('button', { name: 'Show history of burn' })).toBeInTheDocument();
        expect(alerts).toHaveTextContent('1 muted alert.');
        expect(stored()).toEqual({ 'sample-data': { 'creep:cpu_instructions:mint': { mode: 'until-change', value: 1142 } } });

        const show = within(alerts).getByRole('button', { name: 'Show muted' });
        expect(show).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(show);
        const list = within(alerts).getByRole('list', { name: 'Muted alerts' });
        expect(list).toHaveTextContent('mint: CPU instructions at 1,142, muted until it changes.');

        fireEvent.click(within(list).getByRole('button', { name: 'Restore the alert on CPU instructions of mint' }));
        expect(within(alerts).getByRole('button', { name: 'Show history of mint' })).toBeInTheDocument();
        expect(alerts).not.toHaveTextContent('1 muted alert.');
        expect(within(alerts).queryByRole('button', { name: 'Show muted' })).not.toBeInTheDocument();
        expect(window.localStorage.getItem(MUTED_ALERTS_KEY)).toBeNull();
      });

      it('says when every alert is muted', async () => {
        fetchHistory.mockResolvedValue(crept());
        render(<App />);

        const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
        fireEvent.click(within(alerts).getByRole('button', { name: 'Mute the alert on CPU instructions of mint for good, unless it gets worse' }));
        fireEvent.click(within(alerts).getByRole('button', { name: 'Mute the alert on CPU instructions of burn until its value changes' }));

        expect(alerts).toHaveTextContent('Every alert here is muted.');
        expect(alerts).toHaveTextContent('2 muted alerts.');
        expect(alerts).not.toHaveTextContent('No function is trending');
        fireEvent.click(within(alerts).getByRole('button', { name: 'Show muted' }));
        expect(within(alerts).getByRole('list', { name: 'Muted alerts' })).toHaveTextContent('mint: CPU instructions at 1,142, muted for good, back if it gets worse.');
      });

      it('keeps a mute across visits and leaves other data sources alone', async () => {
        window.localStorage.setItem(MUTED_ALERTS_KEY, JSON.stringify({
          'sample-data': { 'creep:cpu_instructions:mint': { mode: 'always', value: 1142 } },
          'https://example.test/other.json': { 'creep:cpu_instructions:burn': { mode: 'always', value: 660 } },
        }));
        fetchHistory.mockResolvedValue(crept());
        render(<App />);

        const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
        expect(within(alerts).queryByRole('button', { name: 'Show history of mint' })).not.toBeInTheDocument();
        expect(within(alerts).getByRole('button', { name: 'Show history of burn' })).toBeInTheDocument();
        expect(alerts).toHaveTextContent('1 muted alert.');
      });

      it('brings an alert back when its value gets worse, and forgets that mute', async () => {
        window.localStorage.setItem(MUTED_ALERTS_KEY, JSON.stringify({
          'sample-data': {
            'creep:cpu_instructions:mint': { mode: 'always', value: 1100 },
            'creep:cpu_instructions:burn': { mode: 'always', value: 700 },
          },
        }));
        fetchHistory.mockResolvedValue(crept());
        render(<App />);

        const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
        // mint is at 1,142, worse than the 1,100 it was muted at; burn is at 660, better than 700.
        expect(within(alerts).getByRole('button', { name: 'Show history of mint' })).toBeInTheDocument();
        expect(within(alerts).queryByRole('button', { name: 'Show history of burn' })).not.toBeInTheDocument();
        await waitFor(() => expect(stored()).toEqual({ 'sample-data': { 'creep:cpu_instructions:burn': { mode: 'always', value: 700 } } }));
      });
    });

    it('says when nothing is trending and when the cap rule has too little data', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100)]),
          snapshot('bbbbbbb', [fn('mint', 100)]),
        ],
      });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      expect(alerts).toHaveTextContent('No function is trending toward a cap or creeping up.');
      expect(alerts).toHaveTextContent('The cap rule needs 5 measurements with a network-cap figure, which no function has here.');
    });

    it('says a single snapshot is too little to compare', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);

      const alerts = await screen.findByRole('region', { name: 'Trend alerts' });
      expect(alerts).toHaveTextContent('Trend alerts need at least two snapshots to compare. This data source has one.');
      expect(alerts).not.toHaveTextContent('No function is trending');
      expect(alerts).not.toHaveTextContent('The cap rule needs');
    });
  });

  describe('function picker', () => {
    it('searches, sorts exact names, groups older functions and supports the keyboard', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa1', [fn('oldFn', 70)]),
          snapshot('bbbbbbb2', [fn('Zeta', 100), fn('alpha10', 100), fn('Mint', 100), fn('alpha2', 100), fn('mint', 100)]),
        ],
      });
      render(<App />);

      const picker = await screen.findByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);

      const listbox = screen.getByRole('listbox', { name: 'Functions' });
      expect(within(listbox).getAllByRole('option').map(option => option.textContent)).toEqual([
        'All functions together',
        'alpha2',
        'alpha10',
        'Mint',
        'mint',
        'Zeta',
        'oldFn',
      ]);
      expect(within(listbox).getByRole('group', { name: 'In latest snapshot' })).toBeInTheDocument();
      expect(within(listbox).getByRole('group', { name: 'Not in latest snapshot' })).toBeInTheDocument();

      fireEvent.change(picker, { target: { value: 'ALP' } });
      expect(within(screen.getByRole('listbox', { name: 'Functions' })).getAllByRole('option').map(option => option.textContent)).toEqual([
        'alpha2',
        'alpha10',
      ]);
      fireEvent.keyDown(picker, { key: 'ArrowDown' });
      fireEvent.keyDown(picker, { key: 'Enter' });

      expect(screen.getByRole('region', { name: 'History of alpha10' })).toBeInTheDocument();
      expect(picker).toHaveValue('alpha10');
      expect(screen.queryByRole('listbox', { name: 'Functions' })).not.toBeInTheDocument();

      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'zzz' } });
      expect(screen.getByRole('option', { name: 'No functions match your search.' })).toBeInTheDocument();
      fireEvent.keyDown(picker, { key: 'Escape' });
      expect(picker).toHaveValue('alpha10');
      expect(screen.queryByRole('listbox', { name: 'Functions' })).not.toBeInTheDocument();
    });
  });

  describe('grouping by contract', () => {
    it('is off by default, groups foldably, and is remembered for the source', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa1', [fn('vault_deposit', 100), fn('vault_withdraw', 100), fn('token_mint', 100), fn('plain', 100)]),
          snapshot('bbbbbbb2', [fn('vault_deposit', 150), fn('vault_withdraw', 80), fn('token_mint', 100), fn('plain', 100)]),
        ],
      });
      const { unmount } = render(<App />);

      const grouping = await screen.findByLabelText(/Group by contract/i);
      expect(grouping).toHaveValue('');
      expect(screen.queryByText(/Largest change:/)).not.toBeInTheDocument();

      fireEvent.change(grouping, { target: { value: '_' } });

      const table = screen.getByRole('region', { name: 'Functions' });
      expect(within(table).getByText('vault')).toBeInTheDocument();
      expect(within(table).getByText(/2 functions · Largest change: vault_deposit CPU instructions \+50%/)).toBeInTheDocument();
      expect(within(table).getByText('token')).toBeInTheDocument();
      expect(within(table).getByText(/1 function · Largest change: token_mint CPU instructions ±0%/)).toBeInTheDocument();
      expect(within(table).getByText('Ungrouped functions')).toBeInTheDocument();
      expect(within(table).getByRole('button', { name: 'Show history of plain' })).toBeInTheDocument();

      const vaultGroup = within(table).getByText('vault').closest('details');
      expect(vaultGroup).toHaveAttribute('open');
      fireEvent.click(within(table).getByText('vault'));
      expect(vaultGroup).not.toHaveAttribute('open');

      unmount();
      render(<App />);
      expect(await screen.findByLabelText(/Group by contract/i)).toHaveValue('_');
      expect(screen.getByText(/Largest change: vault_deposit CPU instructions \+50%/)).toBeInTheDocument();
    });
  });

  describe('comparing functions', () => {
    const names = ['mint', 'burn', 'swap', 'deposit', 'withdraw', 'claim'];
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa1', names.map((name, i) => fn(name, 100 * (i + 1)))),
        snapshot('bbbbbbb2', names.filter(n => n !== 'swap').map((name, i) => fn(name, 110 * (i + 1)))),
      ],
    };
    const compare = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }));
    const pick = (name: string) => {
      const picker = screen.getByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: name } });
      fireEvent.keyDown(picker, { key: 'Enter' });
    };
    const chartTitles = () => screen.getAllByRole('region').map(r => r.getAttribute('aria-label')).filter(n => !/^(History of|History range|Functions|Function changes|Release summary|Top movers|Trend alerts|Heat map|Compare projects|Alert limits|Cost jumps)/.test(n ?? ''));

    it('draws one chart per metric with the selected functions, and a history table for each', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      compare('swap');
      compare('deposit');
      compare('mint');

      expect(chartTitles()).toEqual(['CPU instructions', 'Read bytes', 'Write bytes', 'All footprint entries', 'Read-write footprint entries']);
      expect(screen.getByText(/Comparing:/)).toHaveTextContent('swap, deposit, mint');
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('3 functions compared');
      expect(screen.queryByRole('region', { name: 'Functions' })).not.toBeInTheDocument();
      for (const name of ['swap', 'deposit', 'mint']) {
        expect(screen.getByRole('region', { name: `History of ${name}` })).toBeInTheDocument();
      }
      // swap is missing from the second snapshot: a gap in its table, never a 0.
      const swapRows = within(screen.getByRole('region', { name: 'History of swap' })).getAllByRole('row').slice(1);
      expect(swapRows[0]).toHaveTextContent('Not in this snapshot');
    });

    it('allows at most five functions at once', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      names.slice(0, 5).forEach(compare);

      expect(screen.getByRole('checkbox', { name: 'claim' })).toBeDisabled();
      expect(screen.getByRole('checkbox', { name: 'mint' })).toBeEnabled();
      compare('mint');
      expect(screen.getByRole('checkbox', { name: 'claim' })).toBeEnabled();
    });

    it('goes back to one function or to all as before', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      compare('mint');
      // One ticked function is the same view as picking it in the filter.
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('mint');
      expect(chartTitles()).toEqual(['CPU instructions', 'Ledger bytes', 'Footprint entries']);
      compare('burn');
      expect(chartTitles()).toHaveLength(5);
      compare('mint');
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('burn');
      expect(screen.getByRole('region', { name: 'History of burn' })).toBeInTheDocument();

      compare('mint');
      pick('All functions');
      expect(chartTitles()).toEqual(['CPU instructions', 'Ledger bytes', 'Footprint entries']);
      expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'mint' })).not.toBeChecked();
    });

    it('has no compare control for a single function', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });

    it('the picker ticks and unticks the same selection as the compare ticks', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      pick('mint');
      expect(screen.getByRole('checkbox', { name: 'mint' })).toBeChecked();
      expect(screen.getByRole('region', { name: 'History of mint' })).toBeInTheDocument();

      pick('burn');
      expect(screen.getByRole('checkbox', { name: 'burn' })).toBeChecked();
      expect(screen.getByText(/Comparing:/)).toHaveTextContent('mint, burn');
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('2 functions compared');

      pick('mint');
      expect(screen.getByRole('checkbox', { name: 'mint' })).not.toBeChecked();
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('burn');

      pick('All functions');
      expect(screen.getByRole('checkbox', { name: 'burn' })).not.toBeChecked();
      expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
    });
  });

  describe('stacked by function', () => {
    const names = ['swap', 'deposit', 'withdraw', 'mint', 'burn', 'claim', 'init'];
    const history: SnapshotHistory = {
      snapshots: [snapshot('aaaaaaa1', names.map((name, i) => fn(name, 1000 - 100 * i)))],
    };

    it('shows a stacked chart per metric with all functions, and says what the total is', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');
      expect(screen.getByRole('button', { name: 'Total' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('note', { name: 'Stacked total' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'By function' }));

      expect(screen.getByRole('button', { name: 'By function' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('note', { name: 'Stacked total' })).toHaveTextContent('It is not the cost of one transaction.');
      for (const title of ['CPU instructions', 'Read bytes', 'Write bytes', 'All footprint entries', 'Read-write footprint entries']) {
        expect(screen.getByRole('region', { name: `${title} by function` })).toBeInTheDocument();
      }
      expect(screen.queryByRole('region', { name: 'Ledger bytes' })).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
      // fn() builds schema 1.0 functions, which have no entry counts.
      expect(screen.getByRole('region', { name: 'All footprint entries by function' })).toHaveTextContent('Not reported in these snapshots.');
    });

    it('lists the functions grouped as other and opens the group', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');
      fireEvent.click(screen.getByRole('button', { name: 'By function' }));

      const cpu = screen.getByRole('region', { name: 'CPU instructions by function' });
      expect(cpu).toHaveTextContent('Other: claim, init.');
      const toggle = within(cpu).getByRole('button', { name: 'Show each one' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(toggle);
      expect(cpu).toHaveTextContent('Shown one by one: claim, init.');
      expect(within(cpu).getByRole('button', { name: 'Group as other' })).toHaveAttribute('aria-expanded', 'true');
    });

    it('is only offered with all functions selected, and Total goes back to the sum', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');
      fireEvent.click(screen.getByRole('button', { name: 'By function' }));

      const picker = screen.getByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'mint' } });
      fireEvent.keyDown(picker, { key: 'Enter' });
      expect(screen.queryByRole('button', { name: 'By function' })).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Ledger bytes' })).toBeInTheDocument();

      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'All functions' } });
      fireEvent.keyDown(picker, { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Total' }));
      expect(screen.getByRole('region', { name: 'Ledger bytes' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'CPU instructions by function' })).not.toBeInTheDocument();
    });
  });

  describe('per-function drill-down', () => {
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa1', [fn('mint', 100), fn('old', 70)]),
        snapshot('bbbbbbb2', [fn('mint', 150), fn('burn', 200)]),
      ],
    };

    it('lists every function with its latest measurement and change', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      const table = await screen.findByRole('region', { name: 'Functions' });
      const rows = within(table).getAllByRole('row').slice(1);
      expect(rows.map(r => within(r).getByRole('rowheader').textContent)).toEqual(['mint', 'burn', 'old']);
      expect(rows[0]).toHaveTextContent('150150 instructions+50%');
      expect(rows[1]).toHaveTextContent('200');
      expect(rows[2]).toHaveTextContent('aaaaaaanot in latest snapshot');
      // Schema 1.0 snapshots have no entry counts and no network-cap figure.
      expect(rows[0]).toHaveTextContent('not reported');
      expect(rows[0]).toHaveTextContent('not recorded');
    });

    it('shows how stable each cost is, and says when there are too few measurements', async () => {
      fetchHistory.mockResolvedValueOnce({
        snapshots: [snapshot('c000001', [fn('mint', 100)]), snapshot('c000002', [fn('mint', 110)])],
      });
      const { unmount } = render(<App />);
      let table = await screen.findByRole('region', { name: 'Functions' });
      expect(within(table).getAllByRole('row')[1]).toHaveTextContent('Too few measurements (2 of 3 needed)');
      unmount();

      fetchHistory.mockResolvedValueOnce({
        snapshots: [100, 110, 105, 200].map((cpu, i) => snapshot(`c00000${i}`, [fn('mint', cpu)])),
      });
      render(<App />);
      table = await screen.findByRole('region', { name: 'Functions' });
      const row = within(table).getAllByRole('row')[1];
      expect(row).toHaveTextContent('Changed in 3 of 3 steps between measurements');
      expect(row).toHaveTextContent('larger than any of the last 2 changes');
    });

    it('opens a function history from the table and returns to all functions', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      const table = await screen.findByRole('region', { name: 'Functions' });
      fireEvent.click(within(table).getByRole('button', { name: 'Show history of old' }));

      const detail = screen.getByRole('region', { name: 'History of old' });
      const rows = within(detail).getAllByRole('row').slice(1);
      expect(rows.map(r => within(r).getByRole('rowheader').textContent)).toEqual(['bbbbbbb', 'aaaaaaa']);
      expect(rows[0]).toHaveTextContent('Not in this snapshot');
      expect(rows[1]).toHaveTextContent('70');
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('old');
      expect(screen.queryByRole('region', { name: 'Functions' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'All functions' }));
      expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /Function/i })).toHaveValue('All functions together');
    });

    it('shows the history when a function is picked in the filter', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      const picker = await screen.findByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'min' } });
      fireEvent.keyDown(picker, { key: 'Enter' });

      const rows = within(screen.getByRole('region', { name: 'History of mint' })).getAllByRole('row').slice(1);
      expect(rows[0]).toHaveTextContent('150150 instructions+50%');
      expect(rows[1]).toHaveTextContent('100');
      expect(rows[1]).not.toHaveTextContent('%');
    });

    it('says when a snapshot has no commit SHA', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('', [fn('mint', 100)])] });
      render(<App />);

      const row = within(await screen.findByRole('region', { name: 'Functions' })).getAllByRole('row')[1];
      expect(row).toHaveTextContent('mintnot recorded');
      expect(screen.getByRole('heading', { name: 'Latest commit' }).parentElement?.parentElement).toHaveTextContent('not recorded');
    });
  });

  describe('commit links', () => {
    function applyUrl(url: string) {
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    }

    it.each([
      { name: 'github:// URL', url: 'github://BudgetGate/budgetgate-action-test/budgetgate-history/history.json' },
      { name: 'raw.githubusercontent.com URL', url: 'https://raw.githubusercontent.com/BudgetGate/budgetgate-action-test/budgetgate-history/history.json' },
    ])('links commit cells in both tables to the commit page ($name)', async ({ url }) => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa1111111111111111111111111111111', [fn('mint', 100)]),
          snapshot('bbbbbbb2222222222222222222222222222222', [fn('mint', 120)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      applyUrl(url);
      const table = await screen.findByRole('region', { name: 'Functions' });
      const link = within(table).getByRole('link', { name: 'bbbbbbb' });
      expect(link).toHaveAttribute('href', 'https://github.com/BudgetGate/budgetgate-action-test/commit/bbbbbbb2222222222222222222222222222222');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      // The visible text stays the short label.
      expect(link).toHaveTextContent(/^bbbbbbb$/);

      fireEvent.click(within(table).getByRole('button', { name: 'Show history of mint' }));
      const history = screen.getByRole('region', { name: 'History of mint' });
      expect(within(history).getAllByRole('link').map(a => a.getAttribute('href'))).toEqual([
        'https://github.com/BudgetGate/budgetgate-action-test/commit/bbbbbbb2222222222222222222222222222222',
        'https://github.com/BudgetGate/budgetgate-action-test/commit/aaaaaaa1111111111111111111111111111111',
      ]);
    });

    it('does not link commits for a source that is not a GitHub history', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa111', [fn('mint', 100)]),
          snapshot('bbbbbbb222', [fn('mint', 120)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      applyUrl('https://example.test/history.json');
      const table = await screen.findByRole('region', { name: 'Functions' });
      expect(within(table).queryByRole('link')).not.toBeInTheDocument();
      expect(within(table).getByText('bbbbbbb')).toBeInTheDocument();

      fireEvent.click(within(table).getByRole('button', { name: 'Show history of mint' }));
      expect(within(screen.getByRole('region', { name: 'History of mint' })).queryByRole('link')).not.toBeInTheDocument();
    });

    it('keeps an empty SHA as plain "not recorded" text', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      applyUrl('github://BudgetGate/budgetgate-action-test/budgetgate-history/history.json');
      const table = await screen.findByRole('region', { name: 'Functions' });
      const row = within(table).getAllByRole('row')[1];
      expect(row).toHaveTextContent('mintnot recorded');
      expect(within(row).queryByRole('link')).not.toBeInTheDocument();
    });
  });

  describe('CSV export', () => {
    function readBlob(blob: Blob): Promise<string> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
    }

    // jsdom has no URL.createObjectURL, so it is stubbed here; the Blob save itself is browser-only.
    async function downloadCsv(): Promise<{ csv: string; filename: string }> {
      const blobs: Blob[] = [];
      const filenames: string[] = [];
      const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
      URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:test-url'; }) as unknown as typeof URL.createObjectURL;
      URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        filenames.push(this.download);
      });
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Download CSV of the charted data' }));
        return { csv: await readBlob(blobs[0]), filename: filenames[0] };
      } finally {
        click.mockRestore();
        if (original.create) URL.createObjectURL = original.create;
        else delete (URL as unknown as Record<string, unknown>).createObjectURL;
        if (original.revoke) URL.revokeObjectURL = original.revoke;
        else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
      }
    }

    it('exports the charted sample data with unknowns empty and zeros as 0', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100)]),
          snapshot('bbbbbbb', [fn('mint', 0)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      const { csv, filename } = await downloadCsv();

      expect(filename).toBe('budgetgate-sample-all.csv');
      expect(csv).toBe([
        'commit,cpu_instructions (instructions),read_bytes (bytes),write_bytes (bytes),read_entries (entries),write_entries (entries)',
        'aaaaaaa,100,0,0,,',
        'bbbbbbb,0,0,0,,',
      ].join('\r\n') + '\r\n');
    });

    it('exports the selected function from a GitHub source with source and function in the file name', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 50)]),
          snapshot('bbbbbbb', [fn('mint', 120), fn('burn', 50)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'github://BudgetGate/budgetgate-action-test/budgetgate-history/history.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
      const picker = await screen.findByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'mint' } });
      fireEvent.keyDown(picker, { key: 'Enter' });

      const { csv, filename } = await downloadCsv();

      expect(filename).toBe('budgetgate-BudgetGate-budgetgate-action-test-mint.csv');
      expect(csv.split('\r\n')[0]).toBe('commit,cpu_instructions (instructions),read_bytes (bytes),write_bytes (bytes),read_entries (entries),write_entries (entries)');
      expect(csv.split('\r\n').slice(1, 3)).toEqual(['aaaaaaa,100,0,0,,', 'bbbbbbb,120,0,0,,']);
    });
  });

  describe('PNG export', () => {
    beforeEach(() => { drawCharts.drawn = true; });
    afterEach(() => { drawCharts.drawn = false; });

    it('gives each chart a Download PNG control, and none when nothing is reported', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100)]),
          snapshot('bbbbbbb', [fn('mint', 120)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      const cpu = screen.getByRole('region', { name: 'CPU instructions' });
      expect(within(cpu).getByRole('button', { name: 'Download CPU instructions chart as PNG' })).toBeInTheDocument();
      expect(within(screen.getByRole('region', { name: 'Ledger bytes' })).getByRole('button', { name: 'Download Ledger bytes chart as PNG' })).toBeInTheDocument();
      // fn() builds schema 1.0 functions, so entry counts are not reported and there is nothing to export.
      const entries = screen.getByRole('region', { name: 'Footprint entries' });
      expect(within(entries).queryByRole('button', { name: /Download/ })).not.toBeInTheDocument();
    });
  });

  describe('recent data sources', () => {
    function applyUrl(url: string) {
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    }

    it('remembers a source that loaded and offers it when the field has focus', async () => {
      const url = 'https://example.test/history.json';
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      const input = screen.getByPlaceholderText('Data source URL');
      fireEvent.focus(input);
      expect(screen.queryByRole('listbox', { name: 'Recent data sources' })).not.toBeInTheDocument();

      applyUrl(url);
      await waitFor(() => expect(window.localStorage.getItem(RECENT_SOURCES_KEY)).toContain(url));

      fireEvent.focus(input);
      const listbox = screen.getByRole('listbox', { name: 'Recent data sources' });
      expect(within(listbox).getByRole('option', { name: url })).toBeInTheDocument();
      expect(input).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText(/Stored only in this browser/)).toBeInTheDocument();

      fireEvent.click(within(listbox).getByRole('option', { name: url }));
      expect(input).toHaveValue(url);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('does not remember a source that failed to load', async () => {
      fetchHistory.mockResolvedValueOnce({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      fetchHistory.mockRejectedValueOnce(new Error('Failed to fetch history: HTTP 404'));
      applyUrl('https://example.test/missing.json');
      await screen.findByText('The data could not be loaded');

      fireEvent.focus(screen.getByPlaceholderText('Data source URL'));
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(window.localStorage.getItem(RECENT_SOURCES_KEY)).toBeNull();
    });

    it('navigates the list with the keyboard and closes it with Escape', async () => {
      const first = 'https://example.test/a.json';
      const second = 'https://example.test/b.json';
      window.localStorage.setItem(RECENT_SOURCES_KEY, JSON.stringify([first, second]));
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      const input = screen.getByPlaceholderText('Data source URL');
      fireEvent.focus(input);
      expect(input).toHaveAttribute('aria-expanded', 'true');
      expect(input).toHaveAttribute('aria-autocomplete', 'list');

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input).toHaveAttribute('aria-activedescendant', 'recent-source-0');
      expect(screen.getByRole('option', { name: first })).toHaveAttribute('aria-selected', 'true');

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input).toHaveAttribute('aria-activedescendant', 'recent-source-1');
      expect(screen.getByRole('option', { name: second })).toHaveAttribute('aria-selected', 'true');

      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input).toHaveAttribute('aria-activedescendant', 'recent-source-0');

      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).toHaveValue(first);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(input).toHaveAttribute('aria-expanded', 'false');

      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('listbox')).toBeInTheDocument();
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('removes one source and clears all', async () => {
      const first = 'https://example.test/a.json';
      const second = 'https://example.test/b.json';
      window.localStorage.setItem(RECENT_SOURCES_KEY, JSON.stringify([first, second]));
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.focus(screen.getByPlaceholderText('Data source URL'));
      fireEvent.click(screen.getByRole('button', { name: `Remove ${first}` }));

      expect(screen.queryByRole('option', { name: first })).not.toBeInTheDocument();
      expect(screen.getByRole('option', { name: second })).toBeInTheDocument();
      expect(JSON.parse(window.localStorage.getItem(RECENT_SOURCES_KEY) ?? '[]')).toEqual([second]);

      fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(window.localStorage.getItem(RECENT_SOURCES_KEY)).toBeNull();
    });

    it.each([
      { name: 'a user name and password', url: 'https://user:pass@example.test/history.json' },
      { name: 'a token-like query', url: 'https://example.test/history.json?token=secret' },
    ])('loads but does not store $name', async ({ url }) => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');

      applyUrl(url);
      await waitFor(() => expect(fetchHistory).toHaveBeenLastCalledWith(url, withSignal));
      await waitFor(() => expect(screen.queryByText(/Loading the data/)).not.toBeInTheDocument());

      fireEvent.focus(screen.getByPlaceholderText('Data source URL'));
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(window.localStorage.getItem(RECENT_SOURCES_KEY)).toBeNull();
    });

    it('still works when browser storage is blocked', async () => {
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
      const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
      try {
        const url = 'https://example.test/history.json';
        fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
        render(<App />);
        await screen.findByText('Resource use');

        applyUrl(url);
        await waitFor(() => expect(fetchHistory).toHaveBeenLastCalledWith(url, withSignal));
        expect(screen.getByText('Resource use')).toBeInTheDocument();

        const input = screen.getByPlaceholderText('Data source URL');
        await waitFor(() => {
          fireEvent.focus(input);
          expect(screen.getByRole('option', { name: url })).toBeInTheDocument();
        });
        fireEvent.click(screen.getByRole('button', { name: `Remove ${url}` }));
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        expect(screen.getByText('Resource use')).toBeInTheDocument();
      } finally {
        getItem.mockRestore();
        setItem.mockRestore();
        removeItem.mockRestore();
      }
    });
  });

  describe('history range and relative view', () => {
    beforeEach(() => { drawCharts.drawn = true; });
    afterEach(() => { drawCharts.drawn = false; });

    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa', [fn('mint', 0)]),
        snapshot('bbbbbbb', [fn('mint', 200)]),
        snapshot('ccccccc', [fn('mint', 250)]),
        snapshot('ddddddd', [fn('mint', 100)]),
      ],
    };

    function cpuSummary() {
      return within(screen.getByRole('list', { name: 'CPU instructions summary' })).getByRole('listitem');
    }

    it('shows the whole history until a section is chosen, and says alerts use the whole history', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      expect(await screen.findByRole('status', { name: 'Visible range' })).toHaveTextContent('Showing all 4 snapshots.');
      expect(screen.getByRole('button', { name: 'Show whole history' })).toBeDisabled();
      expect(screen.getByRole('region', { name: 'History range' })).toHaveTextContent('Trend alerts, status cards and tables always use the whole history.');
      expect(cpuSummary()).toHaveTextContent('CPU instructions: 0 instructions at aaaaaaa, 100 instructions at ddddddd.');
    });

    it('zooms every chart into the chosen section and resets it', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));

      expect(screen.getByRole('status', { name: 'Visible range' })).toHaveTextContent('Showing 2 of 4 snapshots, bbbbbbb to ccccccc.');
      expect(cpuSummary()).toHaveTextContent('CPU instructions: 200 instructions at bbbbbbb, 250 instructions at ccccccc.');
      expect(within(screen.getByRole('list', { name: 'Ledger bytes summary' })).getAllByRole('listitem')[0]).toHaveTextContent('at bbbbbbb');
      // The status card still reads the whole history.
      expect(screen.getByRole('heading', { name: 'Latest commit' }).closest('.glass-panel')).toHaveTextContent('ddddddd');

      fireEvent.click(screen.getByRole('button', { name: 'Show whole history' }));
      expect(screen.getByRole('status', { name: 'Visible range' })).toHaveTextContent('Showing all 4 snapshots.');
    });

    it('resets the section when another source is loaded', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');
      fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));

      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/history.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));

      expect(await screen.findByRole('status', { name: 'Visible range' })).toHaveTextContent('Showing all 4 snapshots.');
    });

    it('shows percent change from the first usable value, says so, and keeps the choice across functions', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 0), fn('burn', 400)]),
          snapshot('bbbbbbb', [fn('mint', 200), fn('burn', 400)]),
          snapshot('ccccccc', [fn('mint', 250), fn('burn', 500)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.click(screen.getByRole('button', { name: '% change' }));
      expect(screen.getByRole('button', { name: '% change' })).toHaveAttribute('aria-pressed', 'true');
      // All functions: 400, 600, 750.
      expect(cpuSummary()).toHaveTextContent('CPU instructions: +87.5% at ccccccc since aaaaaaa.');

      const picker = screen.getByRole('combobox', { name: /Function/i });
      fireEvent.focus(picker);
      fireEvent.change(picker, { target: { value: 'mint' } });
      fireEvent.keyDown(picker, { key: 'Enter' });
      expect(screen.getByRole('button', { name: '% change' })).toHaveAttribute('aria-pressed', 'true');
      expect(cpuSummary()).toHaveTextContent('CPU instructions: +25% at ccccccc since bbbbbbb.');
      expect(screen.getByRole('region', { name: 'CPU instructions' })).toHaveTextContent('CPU instructions is measured from bbbbbbb, its first known non-zero value in this range.');
      // Read and write bytes are 0 throughout in these snapshots.
      expect(screen.getByRole('region', { name: 'Ledger bytes' })).toHaveTextContent('Read bytes is 0 at every known point, so it has no percent change.');

      fireEvent.click(screen.getByRole('button', { name: 'Absolute' }));
      expect(cpuSummary()).toHaveTextContent('CPU instructions: 0 instructions at aaaaaaa, 250 instructions at ccccccc.');
    });

    it('measures percent change from the first snapshot of the chosen section', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.click(screen.getByRole('button', { name: '% change' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));

      expect(cpuSummary()).toHaveTextContent('CPU instructions: +25% at ccccccc since bbbbbbb.');
      expect(screen.getByRole('region', { name: 'CPU instructions' })).not.toHaveTextContent('is measured from');
    });

    it('zooms compared functions and measures each from its own first value; by function stays absolute', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 0), fn('burn', 400)]),
          snapshot('bbbbbbb', [fn('mint', 200), fn('burn', 400)]),
          snapshot('ccccccc', [fn('mint', 250), fn('burn', 500)]),
          snapshot('ddddddd', [fn('mint', 300), fn('burn', 800)]),
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');

      fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'burn' }));
      fireEvent.click(screen.getByRole('button', { name: '% change' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));

      const items = within(screen.getByRole('list', { name: 'CPU instructions summary' })).getAllByRole('listitem');
      expect(items[0]).toHaveTextContent('mint: +25% at ccccccc since bbbbbbb.');
      expect(items[1]).toHaveTextContent('burn: +25% at ccccccc since bbbbbbb.');

      fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'burn' }));
      fireEvent.click(screen.getByRole('button', { name: 'By function' }));
      expect(screen.queryByRole('group', { name: 'Chart values' })).not.toBeInTheDocument();
      expect(screen.getByText('The by-function view shows absolute values only.')).toBeInTheDocument();
      // The range still applies to the stacked charts.
      expect(screen.getByRole('status', { name: 'Visible range' })).toHaveTextContent('Showing 2 of 4 snapshots, bbbbbbb to ccccccc.');
    });

    it('shows top movers with absolute and relative change and opens history on click', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 200)]),
          snapshot('bbbbbbb', [fn('mint', 150), fn('burn', 150), fn('new_fn', 300)]),
        ],
      });
      render(<App />);

      const movers = await screen.findByRole('region', { name: 'Top movers' });
      // The sign, the number (with its whole value for screen readers) and the percent change.
      const items = within(movers).getAllByRole('listitem').map(li => li.textContent);
      expect(items).toEqual(['mint+5050 instructions (+50%)', 'burn-5050 instructions (-25%)']);
      expect(within(movers).getByText(/1 function without a comparable earlier value excluded/i)).toBeInTheDocument();

      fireEvent.click(within(movers).getByRole('button', { name: 'Show history of mint' }));
      expect(screen.getByRole('region', { name: 'History of mint' })).toBeInTheDocument();
    });

    it('shows added/removed functions, possible renames, and explains an empty list', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          snapshot('aaaaaaa', [{ ...fn('old_fn', 100), fixture_id: 'shared_fix' }]),
          snapshot('bbbbbbb', [{ ...fn('new_fn', 100), fixture_id: 'shared_fix' }]),
        ],
      });
      render(<App />);

      const changes = await screen.findByRole('region', { name: 'Function changes' });
      expect(within(changes).getByText('Commit bbbbbbb')).toBeInTheDocument();
      expect(within(changes).getByText('new_fn')).toBeInTheDocument();
      expect(within(changes).getByText('old_fn')).toBeInTheDocument();
      expect(within(changes).getByText(/Possible rename: old_fn → new_fn \(fixture shared_fix\)/)).toBeInTheDocument();
    });

    it('explains when no functions were added or removed', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      const changes = await screen.findByRole('region', { name: 'Function changes' });
      expect(within(changes).getByText('No functions were added or removed across the recorded commits.')).toBeInTheDocument();
    });
  });
  describe('regression markers', () => {
    beforeEach(() => { drawCharts.drawn = true; });
    afterEach(() => { drawCharts.drawn = false; });

    // mint rises 25% at ccccccc; burn is flat, so the sum rises 12.5%.
    const history: SnapshotHistory = {
      snapshots: [
        snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 100)]),
        snapshot('bbbbbbb', [fn('mint', 100), fn('burn', 100)]),
        snapshot('ccccccc', [fn('mint', 125), fn('burn', 100)]),
      ],
    };

    function cpuSummary() {
      return within(screen.getByRole('list', { name: 'CPU instructions summary' })).getByRole('listitem');
    }

    it('marks the rise of one function with a diamond, its percentage and a text description', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByText('Resource use');
      fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));

      expect(cpuSummary()).toHaveTextContent('Rose by more than 10% since the previous measurement: ccccccc +25%.');
      expect(cpuSummary()).not.toHaveTextContent('sum over all functions');
      expect(screen.getByRole('region', { name: 'CPU instructions' })).toHaveTextContent('A diamond marks a rise of more than 10%');
      expect(screen.getAllByTestId('regression-marker')).toHaveLength(1);
    });

    it('says a marker refers to the sum when all functions are selected', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);

      const chart = await screen.findByRole('region', { name: 'CPU instructions' });
      expect(cpuSummary()).toHaveTextContent('Rose by more than 10% since the previous measurement (the sum over all functions): ccccccc +12.5%.');
      expect(chart).toHaveTextContent('a marker refers to the sum over all functions, not to one function');
    });

    it('marks nothing when the metric did not rise above the limit', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100)]), snapshot('bbbbbbb', [fn('mint', 109)])] });
      render(<App />);

      await screen.findByRole('region', { name: 'CPU instructions' });
      expect(cpuSummary()).not.toHaveTextContent('Rose by more');
      expect(screen.queryByTestId('regression-marker')).not.toBeInTheDocument();
    });

    it('turns the markers off and on again', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      const toggle = await screen.findByRole('button', { name: 'Regression markers' });
      expect(toggle).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getAllByTestId('regression-marker').length).toBeGreaterThan(0);

      fireEvent.click(toggle);

      expect(toggle).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByTestId('regression-marker')).not.toBeInTheDocument();
      expect(cpuSummary()).not.toHaveTextContent('Rose by more');
      expect(screen.getByRole('region', { name: 'CPU instructions' })).not.toHaveTextContent('A diamond marks');

      fireEvent.click(toggle);
      expect(screen.getAllByTestId('regression-marker').length).toBeGreaterThan(0);
    });

    it('keeps the step percentage in the % change view', async () => {
      fetchHistory.mockResolvedValue(history);
      render(<App />);
      await screen.findByRole('region', { name: 'CPU instructions' });

      fireEvent.click(screen.getByRole('button', { name: '% change' }));

      expect(cpuSummary()).toHaveTextContent('ccccccc +12.5%');
      expect(screen.getAllByTestId('regression-marker').length).toBeGreaterThan(0);
    });
  });

  describe('chosen commit across charts, tables and details', () => {
    const history = (): SnapshotHistory => ({
      snapshots: [
        snapshot('aaaaaaa1111', [fn('mint', 100), fn('burn', 50)]),
        { ...snapshot('bbbbbbb2222', [fn('mint', 150), fn('burn', 50)]), network: '' },
        snapshot('ccccccc3333', [fn('mint', 120)]),
      ],
    });

    async function openMintHistory() {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      const functions = await screen.findByRole('region', { name: 'Functions' });
      fireEvent.click(within(functions).getByRole('button', { name: 'Show history of mint' }));
      return screen.getByRole('region', { name: 'History of mint' });
    }

    it('opens a snapshot from its history row, marks the row and lists every function', async () => {
      const table = await openMintHistory();
      const opener = within(table).getByRole('button', { name: 'Open details of commit bbbbbbb' });
      opener.focus();
      fireEvent.click(opener);

      const panel = screen.getByRole('dialog', { name: /Snapshot bbbbbbb/ });
      expect(panel).toHaveTextContent('2 of 3');
      expect(panel).toHaveTextContent('bbbbbbb2222');
      // A missing network is shown as not recorded, never left blank.
      expect(within(panel).getByText('Network').nextElementSibling).toHaveTextContent('not recorded');
      const mint = within(panel).getByRole('row', { name: /mint/ });
      expect(mint).toHaveTextContent('150150 instructions+50%');
      expect(within(panel).getByRole('row', { name: /burn/ })).toHaveTextContent('5050 instructions±0%');
      // Values the snapshot does not report are not shown as 0.
      expect(mint).toHaveTextContent('not reported');
      expect(screen.getByRole('heading', { name: /Snapshot bbbbbbb/ })).toHaveFocus();

      const marked = within(table).getAllByRole('row').find(r => r.getAttribute('aria-current') === 'true');
      expect(marked).toHaveTextContent('bbbbbbb');
    });

    it('moves through the history with previous and next', async () => {
      const table = await openMintHistory();
      fireEvent.click(within(table).getByRole('button', { name: 'Open details of commit ccccccc' }));
      expect(screen.getByRole('button', { name: 'Next snapshot' })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: 'Previous snapshot' }));
      fireEvent.click(screen.getByRole('button', { name: 'Previous snapshot' }));
      const panel = screen.getByRole('dialog', { name: /Snapshot aaaaaaa/ });
      expect(panel).toHaveTextContent('1 of 3');
      expect(screen.getByRole('button', { name: 'Previous snapshot' })).toBeDisabled();
      // The table follows the chosen commit.
      const marked = within(table).getAllByRole('row').find(r => r.getAttribute('aria-current') === 'true');
      expect(marked).toHaveTextContent('aaaaaaa');
    });

    it('closes with Escape, releases the commit and returns focus to the opener', async () => {
      const table = await openMintHistory();
      const opener = within(table).getByRole('button', { name: 'Open details of commit aaaaaaa' });
      opener.focus();
      fireEvent.click(opener);

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
      expect(within(table).getAllByRole('row').some(r => r.hasAttribute('aria-current'))).toBe(false);
    });

    it('opens the latest snapshot without a mouse and returns focus to the charts when there was no opener', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Snapshot details' }));
      expect(screen.getByRole('dialog', { name: /Snapshot ccccccc/ })).toHaveTextContent('3 of 3');

      fireEvent.click(screen.getByRole('button', { name: 'Close snapshot details' }));
      // fireEvent.click does not move focus, so nothing was focused when the panel opened.
      expect(screen.getByLabelText('Charts')).toHaveFocus();
    });

    it('announces the chosen commit once with its main values', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      const status = await screen.findByRole('status', { name: 'Selected commit' });
      expect(status).toBeEmptyDOMElement();

      fireEvent.click(screen.getByRole('button', { name: 'Snapshot details' }));
      expect(status).toHaveTextContent(
        'Commit ccccccc selected. CPU instructions 120; read bytes 0; write bytes 0; all entries not reported; read-write entries not reported.'
      );
    });

    it('opens a commit while comparing functions and leaves their values to the details panel', async () => {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      fireEvent.click(await screen.findByRole('checkbox', { name: 'mint' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'burn' }));
      fireEvent.click(screen.getByRole('button', { name: 'Snapshot details' }));

      // A single total would misstate a comparison, so only the commit is read out.
      expect(screen.getByRole('status', { name: 'Selected commit' })).toHaveTextContent(/^Commit ccccccc selected\.$/);
      const panel = screen.getByRole('dialog', { name: /Snapshot ccccccc/ });
      expect(within(panel).getByRole('row', { name: /mint/ })).toHaveTextContent('120');
    });

    it('re-renders each chart once when a commit is chosen or released, and not for the table marks', async () => {
      await openMintHistory();
      const before = chartRender.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Open details of commit aaaaaaa' }));
      // Two charts are drawn: these schema 1.0 snapshots report no entries, so that chart is left out.
      expect(chartRender).toHaveBeenCalledTimes(before + 2);

      fireEvent.click(screen.getByRole('button', { name: 'Close snapshot details' }));
      expect(chartRender).toHaveBeenCalledTimes(before + 4);
    });
  });

  describe('network filter', () => {
    const mixedHistory: SnapshotHistory = {
      snapshots: [
        { ...snapshot('t111111', [fn('mint', 100)]), network: 'testnet', generated_at: '2026-08-01T12:00:00Z' },
        { ...snapshot('t222222', [fn('mint', 110), fn('onlyTestnet', 50)]), network: 'testnet', generated_at: '2026-08-02T12:00:00Z' },
        { ...snapshot('m111111', [fn('mint', 200), fn('onlyMainnet', 300)]), network: 'mainnet', generated_at: '2026-08-03T12:00:00Z' },
      ],
    };

    it('hides the network filter when only one network is present', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [snapshot('abc1234', [fn('mint', 100)])] });
      render(<App />);
      await screen.findByText('Resource use');
      expect(screen.queryByLabelText(/^NETWORK:/i)).not.toBeInTheDocument();
    });

    it('selects the newest network first, states omitted snapshots, and explains single-snapshot networks', async () => {
      fetchHistory.mockResolvedValue(mixedHistory);
      render(<App />);

      const networkSelect = await screen.findByLabelText(/^NETWORK:/i);
      expect(networkSelect).toHaveValue('mainnet');
      expect(screen.getByText(/2 snapshots on other networks hidden/i)).toBeInTheDocument();
      expect(screen.getByText('Needs two snapshots to compare.')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Latest commit' }).parentElement?.parentElement).toHaveTextContent('m111111');
      expect(screen.getByRole('option', { name: /testnet \(2 snapshots, last/i })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /mainnet \(1 snapshot, last/i })).toBeInTheDocument();

      fireEvent.change(networkSelect, { target: { value: 'testnet' } });
      expect(networkSelect).toHaveValue('testnet');
      expect(screen.getByText(/1 snapshot on other networks hidden/i)).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Latest commit' }).parentElement?.parentElement).toHaveTextContent('t222222');
      expect(screen.queryByText('Needs two snapshots to compare.')).not.toBeInTheDocument();
    });

    it('does not treat a snapshot without a recorded network as another network', async () => {
      fetchHistory.mockResolvedValue({
        snapshots: [
          { ...snapshot('a111111', [fn('mint', 100)]), network: 'testnet' },
          { ...snapshot('b222222', [fn('mint', 110)]), network: '' },
        ],
      });
      render(<App />);
      await screen.findByText('Resource use');
      expect(screen.queryByLabelText(/^NETWORK:/i)).not.toBeInTheDocument();
    });

    it('hides snapshots without a recorded network once two networks are present', async () => {
      fetchHistory.mockResolvedValue({ snapshots: [...mixedHistory.snapshots, { ...snapshot('u333333', [fn('mint', 1)]), network: '' }] });
      render(<App />);
      const networkSelect = await screen.findByLabelText(/^NETWORK:/i);
      expect(networkSelect).toHaveValue('mainnet');
      expect(screen.queryByRole('option', { name: /unknown/i })).not.toBeInTheDocument();
      expect(screen.getByText(/3 snapshots on other networks hidden/i)).toBeInTheDocument();
    });

    it('handles a selected function that does not exist on the chosen network', async () => {
      fetchHistory.mockResolvedValue(mixedHistory);
      render(<App />);

      const networkSelect = await screen.findByLabelText(/^NETWORK:/i);
      fireEvent.change(networkSelect, { target: { value: 'testnet' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'onlyTestnet' }));
      expect(screen.getByRole('region', { name: 'History of onlyTestnet' })).toBeInTheDocument();

      fireEvent.change(networkSelect, { target: { value: 'mainnet' } });
      expect(screen.getByText(/Function "onlyTestnet" is not present on mainnet; showing all functions\./i)).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: 'onlyTestnet' })).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
    });

    it('keeps the selected network on reload and resets it when opening a new source', async () => {
      fetchHistory.mockResolvedValue(mixedHistory);
      render(<App />);

      const networkSelect = await screen.findByLabelText(/^NETWORK:/i);
      fireEvent.change(networkSelect, { target: { value: 'testnet' } });
      expect(networkSelect).toHaveValue('testnet');

      // Reloading the same source keeps testnet selected.
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
      await screen.findByText('Resource use');
      expect(screen.getByLabelText(/^NETWORK:/i)).toHaveValue('testnet');

      // Opening a new source resets to the newest snapshot's network (mainnet).
      fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.test/other.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
      await screen.findByText('Resource use');
      expect(screen.getByLabelText(/^NETWORK:/i)).toHaveValue('mainnet');
    });
  });
});

describe('copying tables', () => {
  const writeText = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  const twoCommits = () => ({
    snapshots: [
      snapshot('c000001', [fn('mint', 1000), fn('token_burn', 500)]),
      snapshot('c000002', [fn('mint', 1100), fn('token_burn', 500)]),
    ],
  });

  it('copies the Functions table as Markdown and announces it', async () => {
    writeText.mockResolvedValue(undefined);
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Copy the All functions table as Markdown' }));

    expect(await within(table).findByRole('status')).toHaveTextContent('Copied as Markdown.');
    const text = writeText.mock.calls[0][0] as string;
    expect(text.split('\n').slice(0, 3)).toEqual([
      '**All functions**',
      '',
      'Source: built-in sample data (example numbers, not measurements), testnet, latest commit c000002, generated 2026-08-01T12:00:00Z.',
    ]);
    expect(text).toContain('| mint | c000002 | 1,100 +10% |');
    expect(text).toContain('| token\\_burn | c000002 | 500 ±0% |');
  });

  it('copies CSV and plain text from the same rows', async () => {
    writeText.mockResolvedValue(undefined);
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Copy the All functions table as CSV' }));
    expect(await within(table).findByRole('status')).toHaveTextContent('Copied as CSV.');
    expect((writeText.mock.calls[0][0] as string).split('\r\n')[1]).toBe('mint,c000002,1100,+10%,0,,0,,not reported,,not reported,,not recorded');

    fireEvent.click(within(table).getByRole('button', { name: 'Copy the All functions table as plain text' }));
    await waitFor(() => expect(within(table).getByRole('status')).toHaveTextContent('Copied as Text.'));
    expect(writeText.mock.calls[1][0] as string).toMatch(/^All functions\nSource: built-in sample data/);
  });

  it('gives the text to copy by hand when the clipboard is blocked', async () => {
    writeText.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Copy the All functions table as Markdown' }));

    expect(await within(table).findByRole('status')).toHaveTextContent('The clipboard is blocked here. Select the Markdown text below and copy it by hand.');
    const box = within(table).getByRole('textbox', { name: 'Markdown text to copy' });
    expect((box as HTMLTextAreaElement).value).toMatch(/^\*\*All functions\*\*/);
  });

  it('works without a Clipboard API at all', async () => {
    Reflect.deleteProperty(navigator, 'clipboard');
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Copy the All functions table as CSV' }));
    expect(await within(table).findByRole('status')).toHaveTextContent('The clipboard is blocked here.');
    expect(within(table).getByRole('textbox', { name: 'CSV text to copy' })).toBeInTheDocument();
  });

  it('copies only the rows of one group when grouping is on', async () => {
    writeText.mockResolvedValue(undefined);
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.change(within(table).getByLabelText('Group by contract'), { target: { value: '_' } });
    fireEvent.click(within(table).getByRole('button', { name: 'Copy the Functions in token table as Markdown' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0][0] as string;
    expect(text.startsWith('**Functions in token**')).toBe(true);
    expect(text).toContain('token\\_burn');
    expect(text).not.toContain('| mint |');
  });

  it('copies a function\'s history with a one-sentence summary above it', async () => {
    writeText.mockResolvedValue(undefined);
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Show history of mint' }));
    const history = screen.getByRole('region', { name: 'History of mint' });
    fireEvent.click(within(history).getByRole('button', { name: 'Copy the History of mint table as Markdown' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const lines = (writeText.mock.calls[0][0] as string).split('\n');
    expect(lines[0]).toBe('**History of mint**');
    expect(lines[4]).toBe('mint was measured in 2 of 2 snapshots: CPU instructions went from 1,000 at c000001 to 1,100 at c000002 (+10%).');
    expect(lines[8].startsWith('| c000002 |')).toBe(true);
    expect(lines[9].startsWith('| c000001 |')).toBe(true);
  });
});

describe('release summary', () => {
  const writeText = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  const threeReleases = () => ({
    snapshots: [
      snapshot('aaa1111', [fn('mint', 1000), fn('old_burn', 10)]),
      snapshot('bbb2222', [fn('mint', 1200), fn('old_burn', 10)]),
      snapshot('ccc3333', [fn('mint', 900), fn('swap', 50)]),
    ],
  });

  it('summarises the first to the latest snapshot by default', async () => {
    fetchHistory.mockResolvedValue(threeReleases());
    render(<App />);

    const section = await screen.findByRole('region', { name: 'Release summary' });
    expect(within(section).getByLabelText('Release summary start')).toHaveDisplayValue('#1 · aaa1111 · 2026-08-01');
    expect(within(section).getByLabelText('Release summary end')).toHaveDisplayValue('#3 · ccc3333 · 2026-08-01');
    const text = within(section).getByLabelText('Release summary text').textContent ?? '';
    expect(text).toContain('**Contract cost from aaa1111 (2026-08-01) to ccc3333 (2026-08-01)**');
    expect(text).toContain('Network: testnet. Values come from Budget Gate, which simulates each call');
    expect(text).toContain('Source: the built-in sample data (example numbers, not measurements).');
    expect(text).toContain('cheaper: mint −10% (1,000 → 900)');
    expect(text).toContain('- **Added:** swap.');
    expect(text).toContain('- **Removed:** old\\_burn.');
  });

  it('follows the picked ends and refuses a start that is not older', async () => {
    fetchHistory.mockResolvedValue(threeReleases());
    render(<App />);

    const section = await screen.findByRole('region', { name: 'Release summary' });
    fireEvent.change(within(section).getByLabelText('Release summary end'), { target: { value: '1' } });
    expect(within(section).getByLabelText('Release summary text')).toHaveTextContent('dearer: mint +20% (1,000 → 1,200)');
    expect(within(section).getByLabelText('Release summary text')).toHaveTextContent('- **Added:** none.');

    fireEvent.change(within(section).getByLabelText('Release summary start'), { target: { value: '1' } });
    expect(within(section).getByRole('alert')).toHaveTextContent('Pick two different snapshots.');
    expect(within(section).queryByRole('button', { name: 'Copy the release summary as Markdown' })).not.toBeInTheDocument();

    fireEvent.change(within(section).getByLabelText('Release summary start'), { target: { value: '2' } });
    expect(within(section).getByRole('alert')).toHaveTextContent('The start is newer than the end. Pick an older start.');
  });

  it('copies the text shown, or offers it to copy by hand', async () => {
    writeText.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    fetchHistory.mockResolvedValue(threeReleases());
    render(<App />);

    const section = await screen.findByRole('region', { name: 'Release summary' });
    const shown = within(section).getByLabelText('Release summary text').textContent;
    fireEvent.click(within(section).getByRole('button', { name: 'Copy the release summary as Markdown' }));
    expect(await within(section).findByRole('status')).toHaveTextContent('Copied as Markdown.');
    expect(writeText).toHaveBeenCalledWith(shown);

    fireEvent.click(within(section).getByRole('button', { name: 'Copy the release summary as Markdown' }));
    await waitFor(() => expect(within(section).getByRole('status')).toHaveTextContent('The clipboard is blocked here.'));
    expect((within(section).getByRole('textbox', { name: 'Markdown text to copy' }) as HTMLTextAreaElement).value).toBe(shown);
  });

  it('is not shown for a single snapshot', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaa1111', [fn('mint', 1000)])] });
    render(<App />);

    await screen.findByRole('region', { name: 'Functions' });
    expect(screen.queryByRole('region', { name: 'Release summary' })).not.toBeInTheDocument();
  });
});

describe('charts on the full screen', () => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const elementProto = Element.prototype as unknown as Record<string, unknown>;
  let fullscreenElement: Element | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    fullscreenElement = null;
  });
  afterEach(() => {
    delete proto.showModal;
    delete proto.close;
    delete elementProto.requestFullscreen;
    Reflect.deleteProperty(document, 'fullscreenEnabled');
    Reflect.deleteProperty(document, 'fullscreenElement');
    Reflect.deleteProperty(document, 'exitFullscreen');
    document.body.style.overflow = '';
  });

  const twoCommits = () => ({
    snapshots: [snapshot('c000001', [fn('mint', 1000)]), snapshot('c000002', [fn('mint', 1100)])],
  });

  // Gives the dialog a browser's showModal and close, which jsdom lacks.
  function withModalDialogs() {
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  }

  // Gives the page a Fullscreen API; request succeeds unless told to refuse.
  function withFullscreen(refuse = false) {
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenElement });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: vi.fn(async () => {
        fullscreenElement = null;
      }),
    });
    // The component only asks for full screen on its dialog.
    elementProto.requestFullscreen = vi.fn(() => {
      if (refuse) return Promise.reject(new TypeError('not allowed'));
      fullscreenElement = document.querySelector('dialog');
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    });
  }

  it('gives every drawn chart a full-screen button, and none to a chart with nothing to draw', async () => {
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    await screen.findByRole('region', { name: 'CPU instructions' });
    expect(screen.getByRole('button', { name: 'Show the CPU instructions chart on the full screen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show the Ledger bytes chart on the full screen' })).toBeInTheDocument();
    // Schema 1.0 snapshots have no entry counts: the chart says "Not reported" and has no button.
    expect(within(screen.getByRole('region', { name: 'Footprint entries' })).getByText('Not reported in these snapshots.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show the Footprint entries chart on the full screen' })).not.toBeInTheDocument();
  });

  it('opens the chart in a modal dialog, and Escape closes it and returns focus', async () => {
    withModalDialogs();
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const open = await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' });
    open.focus();
    fireEvent.click(open);

    const dialog = screen.getByRole('dialog', { name: 'CPU instructions, full screen' });
    expect(proto.showModal).toHaveBeenCalledTimes(1);
    expect(dialog).toHaveAttribute('open');
    expect(within(dialog).getByRole('heading', { level: 2 })).toHaveTextContent(/^CPU instructions/);
    expect(within(dialog).getByRole('button', { name: 'Close (Esc)' })).toHaveFocus();
    // The page behind cannot scroll.
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(proto.close).toHaveBeenCalledTimes(1);
    expect(open).toHaveFocus();
    expect(document.body.style.overflow).toBe('');
  });

  it('closes on the cancel event a browser sends for Escape', async () => {
    withModalDialogs();
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Show the Ledger bytes chart on the full screen' }));
    const cancel = new Event('cancel', { cancelable: true });
    screen.getByRole('dialog', { name: 'Ledger bytes, full screen' }).dispatchEvent(cancel);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(cancel.defaultPrevented).toBe(true);
  });

  it('closes with the visible button', async () => {
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const open = await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' });
    open.focus();
    fireEvent.click(open);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close (Esc)' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(open).toHaveFocus();
  });

  it('fills the window without showModal or the Fullscreen API', async () => {
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' }));
    const dialog = screen.getByRole('dialog', { name: 'CPU instructions, full screen' });
    expect(dialog).toHaveAttribute('open');
    expect(dialog).toHaveClass('fixed', 'inset-0', 'w-screen', 'h-screen');
  });

  it('asks for full screen where it exists, and leaving full screen closes the chart', async () => {
    withModalDialogs();
    withFullscreen();
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    const open = await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' });
    open.focus();
    fireEvent.click(open);
    const dialog = screen.getByRole('dialog', { name: 'CPU instructions, full screen' });
    expect(elementProto.requestFullscreen).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fullscreenElement).toBe(dialog));

    // The browser handles Escape in full screen by leaving it.
    fullscreenElement = null;
    fireEvent(document, new Event('fullscreenchange'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(open).toHaveFocus();
  });

  it('leaves full screen when closed with the button', async () => {
    withModalDialogs();
    withFullscreen();
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' }));
    await waitFor(() => expect(fullscreenElement).not.toBeNull());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close (Esc)' }));
    expect(document.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('stays open, filling the window, when full screen is refused', async () => {
    withModalDialogs();
    withFullscreen(true);
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Show the CPU instructions chart on the full screen' }));
    await waitFor(() => expect(elementProto.requestFullscreen).toHaveBeenCalled());
    fireEvent(document, new Event('fullscreenchange'));
    expect(screen.getByRole('dialog', { name: 'CPU instructions, full screen' })).toHaveAttribute('open');
  });

  it('has a button on each chart of the By function view', async () => {
    fetchHistory.mockResolvedValue(twoCommits());
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'By function' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the CPU instructions by function chart on the full screen' }));
    expect(screen.getByRole('dialog', { name: 'CPU instructions by function, full screen' })).toBeInTheDocument();
  });
});

describe('times in local time or UTC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(api.githubFetchInfo).mockReturnValue(null);
  });

  // "How long ago" follows the reader's language; the time module's own tests pin the language.
  const ago = (value: number, unit: Intl.RelativeTimeFormatUnit) => new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(value, unit);

  function applyUrl(url: string) {
    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
  }

  const history = () => ({
    snapshots: [
      { ...snapshot('c000001', [fn('mint', 1000)]), generated_at: '2026-10-25T00:30:00Z' },
      { ...snapshot('c000002', [fn('mint', 1100)]), generated_at: 'not a time' },
      { ...snapshot('c000003', [fn('mint', 1200)]), generated_at: '2026-10-25T01:30:00Z' },
    ],
  });

  async function openMintHistory() {
    const table = await screen.findByRole('region', { name: 'Functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'Show history of mint' }));
    return screen.getByRole('region', { name: 'History of mint' });
  }

  it('starts in the reader\'s own zone, names it, and gives each time its exact instant', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);

    const zone = screen.getByRole('group', { name: 'Time zone' });
    expect(within(zone).getByRole('button', { name: /^Local \(.+\)$/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(zone).getByRole('button', { name: 'UTC' })).toHaveAttribute('aria-pressed', 'false');

    const rows = within(await openMintHistory()).getAllByRole('row').slice(1);
    const times = rows.map(r => r.querySelector('time'));
    expect(times.map(t => t?.getAttribute('datetime') ?? null)).toEqual(['2026-10-25T01:30:00.000Z', null, '2026-10-25T00:30:00.000Z']);
    // An invalid time reads "not recorded", not a date or 0.
    expect(rows[1]).toHaveTextContent('not recorded');
  });

  it('switches every time to UTC and to the sortable form, and keeps the choice', async () => {
    fetchHistory.mockResolvedValue(history());
    const { unmount } = render(<App />);
    const historyRegion = await openMintHistory();

    fireEvent.click(screen.getByRole('button', { name: 'UTC' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sortable' }));

    const rows = within(historyRegion).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('2026-10-25 01:30:00 UTC');
    expect(rows[2]).toHaveTextContent('2026-10-25 00:30:00 UTC');
    expect(JSON.parse(window.localStorage.getItem(TIME_SETTINGS_KEY)!)).toEqual({ zone: 'utc', style: 'sortable' });

    unmount();
    render(<App />);
    expect(screen.getByRole('button', { name: 'UTC' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Sortable' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses the same form in the single-snapshot note', async () => {
    window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
    fetchHistory.mockResolvedValue({ snapshots: [{ ...snapshot('c000001', [fn('mint', 1)]), generated_at: '2026-08-01T12:00:00Z' }] });
    render(<App />);
    expect(await screen.findByRole('note', { name: 'Single snapshot' })).toHaveTextContent('(generated 2026-08-01 12:00:00 UTC)');
  });

  it('says "not recorded" in the single-snapshot note for a missing time', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [{ ...snapshot('c000001', [fn('mint', 1)]), generated_at: '' }] });
    render(<App />);
    expect(await screen.findByRole('note', { name: 'Single snapshot' })).toHaveTextContent('(generated not recorded)');
  });

  it('keeps "how long ago" current without drawing the charts again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
    const fetchedAt = new Date('2026-12-03T11:58:00Z');
    vi.mocked(api.githubFetchInfo).mockReturnValue({ fetchedAt, freshUntil: fetchedAt });
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('c000001', [fn('mint', 1)]), snapshot('c000002', [fn('mint', 2)])] });
    render(<App />);
    await screen.findByRole('region', { name: 'CPU instructions' });
    applyUrl('github://o/r/budgetgate-history/history.json');

    const status = await screen.findByRole('status', { name: 'Fetch time' });
    expect(status).toHaveTextContent(`Fetched from GitHub at 2026-12-03 11:58:00 UTC (${ago(-2, 'minute')}).`);
    const chartsDrawn = chartRender.mock.calls.length;

    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(status).toHaveTextContent(`(${ago(-4, 'minute')})`);
    expect(chartRender.mock.calls.length).toBe(chartsDrawn);
  });

  it('shows the rate limit\'s retry time in the chosen form, with how long until then', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
    fetchHistory.mockRejectedValue(new api.RateLimitError('Rate limited.', new Date('2026-12-03T12:10:00Z')));
    render(<App />);

    expect((await screen.findByText('Too many requests')).parentElement).toHaveTextContent(`Try again after 2026-12-03 12:10:00 UTC (${ago(10, 'minute')}).`);
    fireEvent.click(screen.getByRole('button', { name: /^Local/ }));
    expect(screen.getByText('Too many requests').parentElement?.querySelector('time')).toHaveAttribute('datetime', '2026-12-03T12:10:00.000Z');
  });
});

describe('the latest commit card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('shows its generation time in the chosen form, or not recorded', async () => {
    window.localStorage.setItem(TIME_SETTINGS_KEY, JSON.stringify({ zone: 'utc', style: 'sortable' }));
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('c000001', [fn('mint', 1)]), { ...snapshot('c000002', [fn('mint', 2)]), generated_at: '2026-08-02T09:30:00Z' }] });
    const { unmount } = render(<App />);
    expect(await screen.findByText(/^Measured at:/)).toHaveTextContent('Measured at: 2026-08-02 09:30:00 UTC');
    unmount();

    fetchHistory.mockResolvedValue({ snapshots: [snapshot('c000001', [fn('mint', 1)]), { ...snapshot('c000002', [fn('mint', 2)]), generated_at: 'garbage' }] });
    render(<App />);
    expect(await screen.findByText(/^Measured at:/)).toHaveTextContent('Measured at: not recorded');
  });
});

describe('the time switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('keeps both choices when they are made in quick succession', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('c000001', [fn('mint', 1)])] });
    render(<App />);
    const utcButton = screen.getByRole('button', { name: 'UTC' });
    const sortable = screen.getByRole('button', { name: 'Sortable' });
    act(() => {
      utcButton.click();
      sortable.click();
    });
    expect(JSON.parse(window.localStorage.getItem(TIME_SETTINGS_KEY)!)).toEqual({ zone: 'utc', style: 'sortable' });
    expect(utcButton).toHaveAttribute('aria-pressed', 'true');
    expect(sortable).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('readable numbers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  // The visible text of every number in an element (the exact value is for screen readers).
  const shown = (el: HTMLElement) => [...el.querySelectorAll('[data-copy] [aria-hidden="true"]')].map(n => n.textContent);

  const big = () => ({
    snapshots: [
      snapshot('c000001', [{ ...fn('swap', 38_000_000), read_bytes: 1_536, write_bytes: 80 }, fn('mint', 3_821_455)]),
      snapshot('c000002', [{ ...fn('swap', 38_214_556), read_bytes: 2_048, write_bytes: 80 }, { ...fn('mint', 38_219_999), read_bytes: 1_536 }]),
    ],
  });

  it('shows compact numbers by default, with more digits where two would look the same', async () => {
    fetchHistory.mockResolvedValue(big());
    render(<App />);

    const table = await screen.findByRole('region', { name: 'Functions' });
    const rows = within(table).getAllByRole('row').slice(1);
    // 38,214,556 and 38,219,999 would both read 38.2M.
    expect(shown(rows[0])[0]).toBe('38.21M');
    expect(shown(rows[1])[0]).toBe('38.22M');
    // Bytes keep their unit.
    expect(shown(rows[0]).slice(1, 3)).toEqual(['2,048 B', '80 B']);
    // Screen readers get the whole value and its unit.
    expect(within(rows[0]).getByText('38,214,556 instructions')).toHaveClass('sr-only');
    expect(within(rows[0]).getByText('38,214,556 instructions').parentElement).toHaveAttribute('title', '38,214,556 instructions');
  });

  it('shows exact numbers and KiB on request, and keeps the choice', async () => {
    fetchHistory.mockResolvedValue(big());
    const { unmount } = render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    fireEvent.click(screen.getByRole('button', { name: 'Exact (38,214,556)' }));
    fireEvent.click(screen.getByRole('button', { name: 'KiB' }));
    const row = within(table).getAllByRole('row')[1];
    expect(shown(row).slice(0, 3)).toEqual(['38,214,556', '2 KiB', '0.08 KiB']);
    expect(JSON.parse(window.localStorage.getItem(NUMBER_SETTINGS_KEY)!)).toEqual({ compact: false, kib: true });

    unmount();
    render(<App />);
    expect(await screen.findByRole('button', { name: 'KiB' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Exact (38,214,556)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('copies the exact numbers, laid out for a spreadsheet', async () => {
    fetchHistory.mockResolvedValue(big());
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });
    const row = within(table).getAllByRole('row')[1];

    const range = document.createRange();
    range.selectNode(row);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const setData = vi.fn();
    const copy = createEvent.copy(row, { clipboardData: { setData } });
    fireEvent(row, copy);

    expect(copy.defaultPrevented).toBe(true);
    const [type, text] = setData.mock.calls[0];
    expect(type).toBe('text/plain');
    // The Cost stability column comes before the numbers.
    expect((text as string).split('\t').slice(4, 7)).toEqual(['38,214,556+0.6%', '2,048 B+33.3%', '80 B±0%']);
    window.getSelection()!.removeAllRanges();
  });

  it('leaves copying alone where no number is selected', async () => {
    fetchHistory.mockResolvedValue(big());
    render(<App />);
    const heading = await screen.findByText('Resource use');
    const range = document.createRange();
    range.selectNodeContents(heading);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    const copy = createEvent.copy(heading, { clipboardData: { setData: vi.fn() } });
    fireEvent(heading, copy);
    expect(copy.defaultPrevented).toBe(false);
    window.getSelection()!.removeAllRanges();
  });

  it('explains the network-cap share next to the tables', async () => {
    fetchHistory.mockResolvedValue(big());
    render(<App />);
    expect(await screen.findByRole('region', { name: 'Functions' })).toHaveTextContent(
      'Of network cap: the largest share of any per-transaction network limit (CPU, read and write bytes, footprint entries) the function used',
    );
  });

  it('describes the charts with whole values and units for screen readers', async () => {
    fetchHistory.mockResolvedValue(big());
    render(<App />);
    const summary = await screen.findByRole('list', { name: 'CPU instructions summary' });
    expect(summary).toHaveTextContent('41,821,455 instructions at c000001, 76,434,555 instructions at c000002.');
  });

  it('uses the same numbers in the top movers and keeps a small change visible', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [snapshot('c000001', [fn('swap', 38_214_556)]), snapshot('c000002', [fn('swap', 38_229_556)])],
    });
    render(<App />);
    const movers = await screen.findByRole('region', { name: 'Top movers' });
    // +15,000 on 38 million is +0.04%, which one decimal would show as ±0%.
    expect(within(movers).getAllByRole('listitem')[0]).toHaveTextContent('swap+15K15,000 instructions (+0.04%)');
  });
});

describe('comparing two projects', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const SECOND = 'https://example.test/token-b/history.json';
  const projectA: SnapshotHistory = {
    snapshots: [snapshot('a000001', [fn('transfer', 1000)]), snapshot('a000002', [fn('transfer', 1200), fn('mint', 500), fn('burn', 300)])],
  };
  const projectB: SnapshotHistory = {
    snapshots: [{ ...snapshot('b000001', [{ ...fn('transfer', 900), read_bytes: 144 }, fn('mint', 750), fn('approve', 0)]), schema_version: '2.0' }],
  };

  // The page's own source loads project A; the second source loads whatever `second` gives.
  const sources = (second: () => Promise<SnapshotHistory>) =>
    fetchHistory.mockImplementation(source => (source === SECOND ? second() : Promise.resolve(projectA)));

  const loadSecond = async () => {
    const section = await screen.findByRole('region', { name: 'Compare projects' });
    fireEvent.change(within(section).getByLabelText('Second data source'), { target: { value: `  ${SECOND} ` } });
    fireEvent.click(within(section).getByRole('button', { name: 'Compare' }));
    return section;
  };

  // The rows of one pair: metric, A, B and the difference.
  const pairRows = (section: HTMLElement, name: string) => {
    const group = within(section).getByRole('rowheader', { name: new RegExp(`^${name}`) }).closest('tbody')!;
    return within(group).getAllByRole('row').map(row => [...row.querySelectorAll('th[scope="row"], td')].map(c => c.textContent));
  };

  it('compares the latest values of functions with the same name', async () => {
    sources(() => Promise.resolve(projectB));
    render(<App />);
    const section = await loadSecond();

    expect(fetchHistory).toHaveBeenCalledWith(SECOND, withSignal);
    expect(await within(section).findByRole('table')).toBeInTheDocument();
    expect(within(section).getByRole('group', { name: 'Project A' })).toHaveTextContent('A: Sample data');
    expect(within(section).getByRole('group', { name: 'Project B' })).toHaveTextContent('B: example.test/…/history.json');
    expect(within(section).getByRole('group', { name: 'Project B' })).toHaveTextContent('testnet · schema 2.0 · latest snapshot b000001');

    expect(pairRows(section, 'mint')[0]).toEqual(['CPU instructions', '500', '750', '+50%']);
    expect(pairRows(section, 'transfer')).toEqual([
      ['CPU instructions', '1,200', '900', '-25%'],
      // From 0 there is no percentage.
      ['Read bytes', '0', '144', 'no % of 0'],
      ['Write bytes', '0', '0', '±0%'],
      // Schema 1.0 has no entry counts: unknown, never 0.
      ['All entries', 'not reported', 'not reported', 'not comparable'],
      ['Read-write entries', 'not reported', 'not reported', 'not comparable'],
    ]);
    expect(section).toHaveTextContent('Only in A: burn. Only in B: approve.');
    expect(section).toHaveTextContent('Different snapshot versions: A is schema 1.0, B is schema 2.0.');
    expect(section).toHaveTextContent('Snapshots do not record the protocol version');
    // The page's own view is unchanged.
    expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
  });

  it('pairs other functions by hand, and unpairs them', async () => {
    sources(() => Promise.resolve(projectB));
    render(<App />);
    const section = await loadSecond();
    await within(section).findByRole('table');

    fireEvent.click(within(section).getByRole('button', { name: 'Pair by hand' }));
    expect(pairRows(section, 'burn ↔ approve')[0]).toEqual(['CPU instructions', '300', '0', '-100%']);
    expect(within(section).getByRole('rowheader', { name: /^burn ↔ approve/ })).toHaveTextContent('paired by hand');
    expect(within(section).queryByRole('button', { name: 'Pair by hand' })).not.toBeInTheDocument();
    expect(section).not.toHaveTextContent('Only in');

    fireEvent.click(within(section).getByRole('button', { name: 'Unpair burn and approve' }));
    expect(within(section).queryByRole('rowheader', { name: /^burn ↔ approve/ })).not.toBeInTheDocument();
    expect(section).toHaveTextContent('Only in A: burn. Only in B: approve.');
  });

  it('offers pairing by hand when no names match', async () => {
    sources(() => Promise.resolve({ snapshots: [snapshot('b000001', [fn('deposit', 2000), fn('relay', 100)])] }));
    render(<App />);
    const section = await loadSecond();

    expect(await within(section).findByText('No functions have the same name. Pair them by hand below.')).toBeInTheDocument();
    fireEvent.change(within(section).getByLabelText('Function in A'), { target: { value: 'transfer' } });
    fireEvent.change(within(section).getByLabelText('Function in B'), { target: { value: 'deposit' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Pair by hand' }));
    expect(pairRows(section, 'transfer ↔ deposit')[0]).toEqual(['CPU instructions', '1,200', '2,000', '+66.7%']);
  });

  it('warns clearly when the projects were measured on different networks', async () => {
    sources(() => Promise.resolve({ snapshots: [{ ...snapshot('b000001', [fn('mint', 500)]), network: 'mainnet' }] }));
    render(<App />);
    const section = await loadSecond();

    const alerts = await within(section).findAllByRole('alert');
    expect(alerts[0]).toHaveTextContent('Different networks: A was measured on testnet, B on mainnet.');
  });

  it('keeps the page as it is when the second source fails', async () => {
    sources(() => Promise.reject(new Error('Failed to fetch history: HTTP 404')));
    render(<App />);
    const section = await loadSecond();

    expect(await within(section).findByRole('alert')).toHaveTextContent('Could not be loaded: Failed to fetch history: HTTP 404');
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
    expect(within(section).getByRole('group', { name: 'Project A' })).toHaveTextContent('3 functions');
    expect(screen.getByRole('region', { name: 'Functions' })).toBeInTheDocument();
    expect(screen.queryByText(/SYSTEM_ERROR|Something went wrong/i)).not.toBeInTheDocument();
  });

  it('still loads the second source when the page\'s own source fails', async () => {
    fetchHistory.mockImplementation(source => (source === SECOND ? Promise.resolve(projectB) : Promise.reject(new Error('Failed to fetch history: HTTP 500'))));
    render(<App />);
    const section = await loadSecond();

    expect(await within(section).findByRole('group', { name: 'Project B' })).toHaveTextContent('3 functions');
    expect(within(section).getByRole('group', { name: 'Project A' })).toHaveTextContent('Could not be loaded: Failed to fetch history: HTTP 500');
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
  });

  it('removes the second source', async () => {
    sources(() => Promise.resolve(projectB));
    render(<App />);
    const section = await loadSecond();
    await within(section).findByRole('table');

    fireEvent.click(within(section).getByRole('button', { name: 'Remove second source' }));
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
    expect(within(section).getByLabelText('Second data source')).toHaveValue('');
    expect(within(section).getByRole('button', { name: 'Compare' })).toBeDisabled();
  });
});

describe('comparing two projects: details', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('shortens the commit and counts one function', async () => {
    const long = '7de6fca98dba5d16f33f5193b203fcfcfe919348';
    fetchHistory.mockImplementation(source => Promise.resolve(source ? { snapshots: [snapshot(long, [fn('bump', 1)])] } : { snapshots: [snapshot('a1', [fn('bump', 2)])] }));
    render(<App />);
    const section = await screen.findByRole('region', { name: 'Compare projects' });
    fireEvent.change(within(section).getByLabelText('Second data source'), { target: { value: 'https://example.test/h.json' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Compare' }));
    expect(await within(section).findByRole('group', { name: 'Project B' })).toHaveTextContent('latest snapshot 7de6fca, measured 2026-08-01T12:00:00Z · 1 function');
    expect(within(section).getByRole('group', { name: 'Project B' })).not.toHaveTextContent(long);
  });
});

describe('data details', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const panel = () => screen.getByText('Data details').closest('details')!;

  const loadSource = async (url: string) => {
    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
  };

  it('shows what was loaded, folded at first, and hides tokens in the address', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 1)]), snapshot('bbbbbbb', [fn('mint', 2), fn('burn', 3)])] });
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });
    await loadSource('https://raw.githubusercontent.com/o/r/main/history.json?token=GHSAT0SECRET');
    await waitFor(() => expect(fetchHistory).toHaveBeenLastCalledWith('https://raw.githubusercontent.com/o/r/main/history.json?token=GHSAT0SECRET', withSignal));
    await screen.findByRole('region', { name: 'Functions' });

    expect(panel()).not.toHaveAttribute('open');
    expect(within(panel()).getByText(/2 snapshots/)).toBeInTheDocument();
    expect(panel()).toHaveTextContent('Sourcehttps://raw.githubusercontent.com/o/r/main/history.json?token=[hidden]');
    expect(panel()).toHaveTextContent('Snapshots2');
    expect(panel()).toHaveTextContent('Period2026-08-01T12:00:00Z to 2026-08-01T12:00:00Z');
    expect(panel()).toHaveTextContent('Networkstestnet');
    expect(panel()).toHaveTextContent('Schema versions1.0');
    expect(panel()).toHaveTextContent('Functions2 (2 in the latest snapshot)');
    expect(panel()).toHaveTextContent('No oddities found');
    expect(document.body).not.toHaveTextContent('GHSAT0SECRET');
  });

  it('points out oddities', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [
        snapshot('aaaaaaa', [fn('mint', 1)]),
        { ...snapshot('aaaaaaa', [fn('mint', 2), fn('mint', 3)]), generated_at: '' },
      ],
    });
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });

    expect(within(panel()).getByText('3 oddities')).toBeInTheDocument();
    const oddities = within(panel()).getByRole('list', { name: 'Oddities' });
    expect(within(oddities).getAllByRole('listitem').map(li => li.textContent?.trim())).toEqual([
      'Same commit more than once: aaaaaaa in snapshots 1, 2.',
      'No measurement time: snapshot 2 (aaaaaaa).',
      'Repeated function names: mint 2 times in snapshot 2 (aaaaaaa). Such a function counts as not measured in that snapshot.',
    ]);
  });

  it('works for the built-in sample', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 1)])] });
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });
    expect(panel()).toHaveTextContent('SourceBuilt-in sample data');
  });

  it('copies the details for a bug report', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 1)])] });
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });

    await act(async () => fireEvent.click(within(panel()).getByRole('button', { name: 'Copy for a bug report' })));
    expect(writeText).toHaveBeenCalledWith([
      'Budget Gate dashboard: loaded data',
      'Source: Built-in sample data',
      'Snapshots: 1',
      'Period: 2026-08-01T12:00:00Z to 2026-08-01T12:00:00Z',
      'Networks: testnet',
      'Schema versions: 1.0',
      'Functions: 1 (1 in the latest snapshot)',
      'Oddities: none found',
    ].join('\n'));
    expect(within(panel()).getByRole('status')).toHaveTextContent('Copied.');
  });

  it('offers the text to select when copying is blocked', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.reject(new Error('denied'))) }, configurable: true });
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 1)])] });
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });

    await act(async () => fireEvent.click(within(panel()).getByRole('button', { name: 'Copy for a bug report' })));
    expect(within(panel()).getByRole('status')).toHaveTextContent('This browser blocked copying');
    expect((within(panel()).getByLabelText('Data details as text') as HTMLTextAreaElement).value).toContain('Snapshots: 1');
  });
});

describe('memory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const withMemory = (name: string, cpu: number, memory: number | null): SnapshotFunction => ({ ...fn(name, cpu), memory_bytes: memory });
  const memoryHistory: SnapshotHistory = {
    snapshots: [
      snapshot('aaaaaaa', [withMemory('bump', 100, 1_000_000), withMemory('greet', 50, 400_000)]),
      // Memory up by half, CPU unchanged.
      snapshot('bbbbbbb', [withMemory('bump', 100, 1_500_000), withMemory('greet', 50, 400_000)]),
      // A newer RPC reports no memory.
      snapshot('ccccccc', [withMemory('bump', 100, null), withMemory('greet', 50, null)]),
    ],
  };

  it('looks as before when no snapshot has a usable value', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('bump', 1)]), snapshot('bbbbbbb', [withMemory('bump', 2, null)])] });
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    expect(screen.queryByRole('region', { name: 'Memory' })).not.toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'About memory' })).not.toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Memory bytes' })).not.toBeInTheDocument();
  });

  it('adds a memory chart and column when the history has values, with unknowns as gaps', async () => {
    fetchHistory.mockResolvedValue(memoryHistory);
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    expect(screen.getByRole('region', { name: 'Memory' })).toBeInTheDocument();
    expect(screen.getByRole('note', { name: 'About memory' })).toHaveTextContent('0 is treated as not reported');
    // The chart's text alternative: the sum of all functions, from the first to the last known value.
    expect(screen.getByRole('list', { name: 'Memory summary' })).toHaveTextContent('1,400,000 bytes at aaaaaaa, 1,900,000 bytes at bbbbbbb');

    expect(within(table).getByRole('columnheader', { name: 'Memory bytes' })).toBeInTheDocument();
    // The latest snapshot has no memory: not reported, never 0.
    const bump = within(table).getByRole('row', { name: /bump/ });
    expect(within(bump).getAllByRole('cell').map(c => c.textContent)).toContain('not reported');
    expect(bump).not.toHaveTextContent(/\b0 bytes/);
  });

  it('shows memory and its change in a function\'s history', async () => {
    fetchHistory.mockResolvedValue(memoryHistory);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show history of bump' }));

    const rows = within(screen.getByRole('region', { name: 'History of bump' })).getAllByRole('row').slice(1);
    // The last cells are the share of the network cap and the reader's note (#242).
    const memoryCell = (row: HTMLElement) => within(row).getAllByRole('cell').at(-3)!.textContent;
    expect(rows.map(memoryCell)).toEqual(['not reported', '1,500,000 B1,500,000 bytes+50%', '1,000,000 B1,000,000 bytes']);
  });

  it('leaves memory out of the regression card and alerts', async () => {
    fetchHistory.mockResolvedValue(memoryHistory);
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });

    expect(screen.getByText('Clear')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Trend alerts' })).not.toHaveTextContent(/memory/i);
  });

  it('draws memory per function when functions are compared, and not in the By function view', async () => {
    fetchHistory.mockResolvedValue(memoryHistory);
    render(<App />);
    await screen.findByRole('region', { name: 'Functions' });

    fireEvent.click(screen.getByRole('checkbox', { name: 'bump' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'greet' }));
    expect(screen.getByRole('list', { name: 'Memory summary' })).toHaveTextContent('bump: 1,000,000 bytes at aaaaaaa, 1,500,000 bytes at bbbbbbb');

    fireEvent.click(screen.getAllByRole('button', { name: 'All functions' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'By function' }));
    expect(screen.queryByRole('region', { name: 'Memory' })).not.toBeInTheDocument();
  });
});

describe('trend line in the functions table', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const trendHistory: SnapshotHistory = {
    snapshots: [
      snapshot('aaaaaaa', [fn('bump', 100), fn('greet', 50)]),
      snapshot('bbbbbbb', [fn('bump', 105), fn('greet', 50)]),
      snapshot('ccccccc', [fn('bump', 112), fn('greet', 40)]),
    ],
  };

  it('shows each function\'s CPU trend with a text alternative', async () => {
    fetchHistory.mockResolvedValue(trendHistory);
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    expect(within(table).getByRole('columnheader', { name: 'Trend, last 20' })).toBeInTheDocument();
    expect(within(table).getByRole('img', { name: 'CPU instructions rose 12% over 3 measurements' })).toBeInTheDocument();
    expect(within(table).getByRole('img', { name: 'CPU instructions fell 20% over 3 measurements' })).toBeInTheDocument();
  });

  it('follows the chosen metric, and can be turned off', async () => {
    fetchHistory.mockResolvedValue(trendHistory);
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    fireEvent.change(within(table).getByRole('combobox', { name: 'Trend line' }), { target: { value: 'write_bytes' } });
    expect(within(table).getAllByRole('img', { name: /^Write bytes / })).toHaveLength(2);

    fireEvent.change(within(table).getByRole('combobox', { name: 'Trend line' }), { target: { value: '' } });
    expect(within(table).queryByRole('columnheader', { name: 'Trend, last 20' })).not.toBeInTheDocument();
    expect(within(table).queryAllByRole('img', { name: /measurement/ })).toHaveLength(0);
  });

  it('leaves a gap for a function missing from a snapshot, as unknown, not zero', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [
        snapshot('aaaaaaa', [fn('bump', 100)]),
        snapshot('bbbbbbb', [fn('bump', 100), fn('bump', 300)]),
        snapshot('ccccccc', [fn('bump', 120)]),
      ],
    });
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    expect(within(table).getByRole('img', { name: 'CPU instructions rose 20% over 3 measurements, 1 not reported' })).toBeInTheDocument();
  });

  it('draws 50 functions over 200 snapshots quickly', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `fn_${i}`);
    fetchHistory.mockResolvedValue({
      snapshots: Array.from({ length: 200 }, (_, s) => snapshot(`c${String(s).padStart(6, '0')}`, names.map((name, i) => fn(name, 1000 + i + (s % 7))))),
    });
    render(<App />);
    const table = await screen.findByRole('region', { name: 'Functions' });

    expect(within(table).getAllByRole('img', { name: /^CPU instructions .* over 20 measurements$/ })).toHaveLength(50);
    const started = performance.now();
    fireEvent.change(within(table).getByRole('combobox', { name: 'Trend line' }), { target: { value: 'read_bytes' } });
    expect(within(table).getAllByRole('img', { name: /^Read bytes / })).toHaveLength(50);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('heat map', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const heatHistory: SnapshotHistory = {
    snapshots: [
      snapshot('aaaaaaa', [fn('bump', 100), fn('greet', 50)]),
      snapshot('bbbbbbb', [fn('bump', 150), fn('greet', 50)]),
      snapshot('ccccccc', [fn('bump', 150), fn('bump', 160), fn('greet', 45)]),
      snapshot('ddddddd', [fn('greet', 45)]),
    ],
  };
  const grid = () => screen.getByRole('grid', { name: 'CPU instructions change by function and commit' });

  it('shows functions by commits, telling a change, no change, unknown and absent apart', async () => {
    fetchHistory.mockResolvedValue(heatHistory);
    render(<App />);
    await screen.findByRole('region', { name: 'Heat map' });

    expect(within(grid()).getAllByRole('rowheader').map(h => h.textContent)).toEqual(['greet', 'bump']);
    expect(within(grid()).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Function', 'aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd']);
    const bump = within(grid()).getAllByRole('row')[2];
    expect(within(bump).getAllByRole('gridcell').map(c => c.getAttribute('aria-label'))).toEqual([
      'aaaaaaa: 100, no earlier value to compare',
      'bbbbbbb: 150, +50% since the previous measurement',
      'ccccccc: not reported',
      'ddddddd: not in this snapshot',
    ]);
    const greet = within(grid()).getAllByRole('row')[1];
    expect(within(greet).getAllByRole('gridcell')[1]).toHaveAccessibleName('bbbbbbb: 50, no change since the previous measurement');
    expect(within(greet).getAllByRole('gridcell')[2]).toHaveAccessibleName('ccccccc: 45, -10% since the previous measurement');
    // The glyphs differ, so colour is not the only carrier.
    expect(within(bump).getAllByRole('gridcell').map(c => c.textContent)).toEqual(['○', '▲', '?', '·']);
    expect(within(greet).getAllByRole('gridcell')[1].textContent).toBe('');
    expect(screen.getByRole('list', { name: 'Heat map key' })).toHaveTextContent('not reported');
  });

  it('moves with the arrow keys, reads the cell out, and opens the history with Enter', async () => {
    fetchHistory.mockResolvedValue(heatHistory);
    render(<App />);
    await screen.findByRole('region', { name: 'Heat map' });

    // One cell takes focus: the newest commit of the first function.
    const focusable = within(grid()).getAllByRole('gridcell').filter(c => c.tabIndex === 0);
    expect(focusable).toHaveLength(1);
    expect(focusable[0]).toHaveAccessibleName('ddddddd: 45, no change since the previous measurement');

    act(() => focusable[0].focus());
    fireEvent.keyDown(focusable[0], { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(document.activeElement).toHaveAccessibleName('bbbbbbb: 150, +50% since the previous measurement');
    expect(screen.getByRole('status', { name: 'Selected cell' })).toHaveTextContent('bump at bbbbbbb');
    expect(screen.getByRole('status', { name: 'Selected cell' })).toHaveTextContent('CPU instructions 150, +50% since the previous measurement');
    expect(within(grid()).getAllByRole('gridcell').filter(c => c.tabIndex === 0)).toEqual([document.activeElement]);

    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(await screen.findByRole('region', { name: 'History of bump' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Heat map' })).not.toBeInTheDocument();
  });

  it('reads a cell out on pointing, and opens the history on a click', async () => {
    fetchHistory.mockResolvedValue(heatHistory);
    render(<App />);
    await screen.findByRole('region', { name: 'Heat map' });

    const cell = within(grid()).getAllByRole('gridcell')[2];
    fireEvent.mouseOver(cell);
    expect(screen.getByRole('status', { name: 'Selected cell' })).toHaveTextContent('greet at ccccccc');
    fireEvent.click(cell);
    expect(await screen.findByRole('region', { name: 'History of greet' })).toBeInTheDocument();
  });

  it('follows the chosen metric', async () => {
    fetchHistory.mockResolvedValue(heatHistory);
    render(<App />);
    const section = await screen.findByRole('region', { name: 'Heat map' });

    fireEvent.change(within(section).getByRole('combobox', { name: 'Metric' }), { target: { value: 'write_bytes' } });
    expect(within(section).getByRole('grid', { name: 'Write bytes change by function and commit' })).toBeInTheDocument();
  });

  it('shows only the commits in the history range, still measuring each change from the measurement before', async () => {
    drawCharts.drawn = true;
    try {
      fetchHistory.mockResolvedValue(heatHistory);
      render(<App />);
      await screen.findByRole('region', { name: 'Heat map' });

      fireEvent.click(screen.getByRole('button', { name: 'Select snapshots 2 to 3' }));

      expect(within(grid()).getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Function', 'bbbbbbb', 'ccccccc']);
      // bbbbbbb is compared with aaaaaaa, which is outside the range.
      expect(within(within(grid()).getAllByRole('row')[2]).getAllByRole('gridcell')[0]).toHaveAccessibleName('bbbbbbb: 150, +50% since the previous measurement');
    } finally {
      drawCharts.drawn = false;
    }
  });

  it('is not shown for a single snapshot', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('bump', 1)])] });
    render(<App />);
    await screen.findByText('Resource use');
    expect(screen.queryByRole('region', { name: 'Heat map' })).not.toBeInTheDocument();
  });

  it('draws 50 functions over 200 commits', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `fn_${i}`);
    fetchHistory.mockResolvedValue({
      snapshots: Array.from({ length: 200 }, (_, s) => snapshot(`c${String(s).padStart(6, '0')}`, names.map((name, i) => fn(name, 1000 + i + (s % 7))))),
    });
    render(<App />);
    await screen.findByRole('region', { name: 'Heat map' });

    expect(within(grid()).getAllByRole('rowheader')).toHaveLength(50);
    expect(within(grid()).getAllByRole('gridcell')).toHaveLength(10_000);
    expect(within(grid()).getAllByRole('gridcell').filter(c => c.tabIndex === 0)).toHaveLength(1);
  });
});

describe('change mode in the tables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const withEntries = (commit: string, cpu: number, entries: number): Snapshot => ({
    ...snapshot(commit, [{ ...fn('mint', cpu), read_entries: entries, write_entries: 0 }]),
  });
  const load = async () => {
    fetchHistory.mockResolvedValue({ snapshots: [withEntries('aaaaaaa1111', 1000, 0), withEntries('bbbbbbb2222', 1500, 3)] });
    render(<App />);
    await screen.findByRole('group', { name: 'Show changes as' });
  };
  const choose = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: 'Show changes as' })).getByRole('button', { name }));

  it('shows percent by default, and a rise from zero as a number', async () => {
    await load();
    const row = within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ });
    expect(within(row).getByText('+50%')).toBeInTheDocument();
    expect(within(row).getByText('+3 entries')).toBeInTheDocument();
  });

  it('switches both tables, and keeps the choice', async () => {
    await load();
    choose('Both');
    const row = within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ });
    expect(within(row).getByText('+500 instructions (+50%)')).toBeInTheDocument();
    expect(within(row).getByText('+3 entries')).toBeInTheDocument();
    expect(window.localStorage.getItem('soroban-budget-dashboard:change-mode')).toBe('both');

    fireEvent.click(within(screen.getByRole('table', { name: 'All functions' })).getByRole('button', { name: 'Show history of mint' }));
    const history = screen.getByRole('region', { name: 'History of mint' });
    expect(within(history).getByText('+500 instructions (+50%)')).toBeInTheDocument();
    choose('Number');
    expect(within(history).getByText('+500 instructions')).toBeInTheDocument();
    expect(within(history).queryByText(/\+50%/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Number' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('starts from the stored choice', async () => {
    window.localStorage.setItem('soroban-budget-dashboard:change-mode', 'number');
    await load();
    expect(screen.getByRole('button', { name: 'Number' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ })).getByText('+500 instructions')).toBeInTheDocument();
  });

  it('measures against the first snapshot or a chosen commit', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [withEntries('aaaaaaa1111', 1000, 0), withEntries('bbbbbbb2222', 2000, 0), withEntries('ccccccc3333', 2500, 0)] });
    render(<App />);
    await screen.findByRole('group', { name: 'Show changes as' });
    const select = screen.getByRole('combobox', { name: /Compared with/ });
    expect(within(within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ })).getByText('+25%')).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'first' } });
    expect(within(within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ })).getByText('+150%')).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'commit:bbbbbbb' } });
    expect(within(within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ })).getByText('+25%')).toBeInTheDocument();
  });

  it('marks a large percentage of a small base', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [withEntries('aaaaaaa1111', 1000, 2), withEntries('bbbbbbb2222', 1000, 3)] });
    render(<App />);
    await screen.findByRole('group', { name: 'Show changes as' });
    expect(within(within(screen.getByRole('table', { name: 'All functions' })).getByRole('row', { name: /mint/ })).getByText('small base')).toBeInTheDocument();
  });

  it('names the function and the numbers on the regression card', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [withEntries('aaaaaaa1111', 1000, 1), withEntries('bbbbbbb2222', 1500, 1)] });
    render(<App />);
    expect(await screen.findByText('Largest rise: mint, CPU instructions +500 instructions (+50%)')).toBeInTheDocument();
  });
});

describe('page title and icon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const icon = () => document.querySelector<HTMLLinkElement>('link[rel~="icon"]')!.href;
  const clearHistory: SnapshotHistory = { snapshots: [snapshot('aaaaaaa', [fn('bump', 100)]), snapshot('bbbbbbb', [fn('bump', 100)])] };
  const regressionHistory: SnapshotHistory = { snapshots: [snapshot('aaaaaaa', [fn('bump', 100)]), snapshot('bbbbbbb', [fn('bump', 200)])] };
  const loadSource = (url: string) => {
    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: url } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
  };

  it('names the sample data, its state and the selected function', async () => {
    fetchHistory.mockResolvedValue(regressionHistory);
    render(<App />);
    await screen.findByText('Resource use');

    expect(document.title).toBe('Regression: Sample data — Budget Gate');
    expect(document.querySelectorAll('link[rel~="icon"]')).toHaveLength(1);
    const regressionIcon = icon();

    fireEvent.click(within(screen.getByRole('region', { name: 'Functions' })).getByRole('button', { name: 'Show history of bump' }));
    expect(document.title).toBe('Regression: Sample data · bump — Budget Gate');
    expect(icon()).toBe(regressionIcon);
  });

  it('follows the source, and never shows a token from its address', async () => {
    fetchHistory.mockResolvedValue(clearHistory);
    render(<App />);
    await screen.findByText('Resource use');

    loadSource('https://raw.githubusercontent.com/owner/repo/main/history.json?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    await waitFor(() => expect(document.title).toBe('Clear: owner/repo — Budget Gate'));
    expect(document.title).not.toContain('ghp_');
  });

  it('has its own title and icon while loading, on an error and when rate limited', async () => {
    let finish: (history: SnapshotHistory) => void = () => {};
    fetchHistory.mockImplementationOnce(() => new Promise<SnapshotHistory>(resolve => { finish = resolve; }));
    render(<App />);
    expect(document.title).toBe('Loading: Sample data — Budget Gate');
    const loadingIcon = icon();
    await act(async () => finish(clearHistory));
    expect(document.title).toBe('Clear: Sample data — Budget Gate');
    expect(icon()).not.toBe(loadingIcon);

    fetchHistory.mockRejectedValueOnce(new Error('Not found'));
    loadSource('https://example.com/history.json');
    await waitFor(() => expect(document.title).toBe('Error: history.json (example.com) — Budget Gate'));

    fetchHistory.mockRejectedValueOnce(new api.RateLimitError('rate limited', new Date('2026-12-19T12:00:00Z')));
    loadSource('github://owner/repo/main/history.json');
    await waitFor(() => expect(document.title).toBe('Rate limited: owner/repo — Budget Gate'));
  });

  it('marks a reload whose state changed', async () => {
    fetchHistory.mockResolvedValue(clearHistory);
    render(<App />);
    await screen.findByText('Resource use');
    const clearIcon = icon();

    fetchHistory.mockResolvedValue(regressionHistory);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    await waitFor(() => expect(document.title).toBe('Now regression: Sample data — Budget Gate'));
    const changedIcon = icon();
    expect(changedIcon).not.toBe(clearIcon);

    // The same state again is no longer a change.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    await waitFor(() => expect(document.title).toBe('Regression: Sample data — Budget Gate'));
    expect(icon()).not.toBe(changedIcon);
  });
});

describe('time axis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    drawCharts.drawn = true;
  });
  afterEach(() => { drawCharts.drawn = false; });

  const timedSnapshot = (commit: string, generatedAt: string, cpu: number): Snapshot => ({ ...snapshot(commit, [fn('bump', cpu)]), generated_at: generatedAt });
  const timedHistory: SnapshotHistory = {
    snapshots: [
      timedSnapshot('aaaaaaa', '2026-10-01T10:00:00Z', 100),
      timedSnapshot('bbbbbbb', '2026-10-01T10:02:00Z', 110),
      timedSnapshot('ccccccc', '', 120),
      timedSnapshot('ddddddd', '2026-11-01T10:00:00Z', 130),
    ],
  };
  const axis = () => screen.getByRole('group', { name: 'Horizontal axis' });

  it('keeps commits by default, and switches to time with the snapshots left out counted', async () => {
    fetchHistory.mockResolvedValue(timedHistory);
    render(<App />);
    await screen.findByText('Resource use');

    expect(within(axis()).getByRole('button', { name: 'Commits' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('note', { name: 'Time axis' })).not.toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'Snapshots left out' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'CPU instructions summary' })).toHaveTextContent('100 instructions at aaaaaaa, 130 instructions at ddddddd');

    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));

    expect(within(axis()).getByRole('button', { name: 'Time' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('note', { name: 'Snapshots left out' })).toHaveTextContent('1 of 4 visible snapshots has no valid time and is left out of the time axis.');
    // Each chart says which zone the times are in and the period.
    const notes = screen.getAllByRole('note', { name: 'Time axis' });
    // Every chart with data, the footprint chart has none in this history.
    expect(notes).toHaveLength(2);
    expect(notes[0]).toHaveTextContent(/Times are in your time zone: \S+.*From .* to /);
    // The snapshot without a time is not in the chart's text version; the others still are.
    expect(screen.getByRole('list', { name: 'CPU instructions summary' })).toHaveTextContent('100 instructions at aaaaaaa, 130 instructions at ddddddd');

    fireEvent.click(within(axis()).getByRole('button', { name: 'Commits' }));
    expect(screen.queryByRole('note', { name: 'Time axis' })).not.toBeInTheDocument();
  });

  it('says nothing about snapshots left out when every one has a time', async () => {
    fetchHistory.mockResolvedValue({ snapshots: timedHistory.snapshots.filter(s => s.generated_at !== '') });
    render(<App />);
    await screen.findByText('Resource use');
    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));

    expect(screen.queryByRole('note', { name: 'Snapshots left out' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('note', { name: 'Time axis' })).toHaveLength(2);
  });

  it('stays on commits and says so when no snapshot has a valid time', async () => {
    fetchHistory.mockResolvedValue({ snapshots: timedHistory.snapshots.map(s => ({ ...s, generated_at: 'dynamic' })) });
    render(<App />);
    await screen.findByText('Resource use');
    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));

    expect(screen.getByRole('note', { name: 'Snapshots left out' })).toHaveTextContent('None of the 4 visible snapshots have a valid time, so the charts stay on commits.');
    expect(screen.queryByRole('note', { name: 'Time axis' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'CPU instructions summary' })).toHaveTextContent('at aaaaaaa');
  });

  it('puts snapshots in time order, whatever their order in the file', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [
        timedSnapshot('late000', '2026-10-03T00:00:00Z', 300),
        timedSnapshot('early00', '2026-10-01T00:00:00Z', 100),
        timedSnapshot('middle0', '2026-10-02T00:00:00Z', 200),
      ],
    });
    render(<App />);
    await screen.findByText('Resource use');
    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));

    expect(screen.getByRole('list', { name: 'CPU instructions summary' })).toHaveTextContent('100 instructions at early00, 300 instructions at late000');
  });

  it('keeps the choice across functions and applies it to compared functions', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [
        { ...snapshot('aaaaaaa', [fn('bump', 100), fn('greet', 50)]), generated_at: '2026-10-01T00:00:00Z' },
        { ...snapshot('bbbbbbb', [fn('bump', 110), fn('greet', 55)]), generated_at: '2026-10-02T00:00:00Z' },
      ],
    });
    render(<App />);
    await screen.findByText('Resource use');
    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));

    fireEvent.click(screen.getByRole('checkbox', { name: 'bump' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'greet' }));
    expect(within(axis()).getByRole('button', { name: 'Time' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('note', { name: 'Time axis' }).length).toBeGreaterThanOrEqual(3);
  });

  it('keeps the by-function view on commits and says so', async () => {
    fetchHistory.mockResolvedValue(timedHistory);
    render(<App />);
    await screen.findByText('Resource use');
    fireEvent.click(within(axis()).getByRole('button', { name: 'Time' }));
    fireEvent.click(screen.getByRole('button', { name: 'By function' }));

    expect(screen.getByText(/shows absolute values only, and always by commit/)).toBeInTheDocument();
    expect(screen.queryByRole('note', { name: 'Time axis' })).not.toBeInTheDocument();
  });
});

describe('plain words', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  // Words in capitals joined by underscores, a SYS. prefix, a version suffix or a '>' prompt.
  const SLANG = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|SYS\.|_v\d|^> /m;
  const pageText = () => {
    const placeholders = [...document.querySelectorAll('input[placeholder]')].map(input => input.getAttribute('placeholder'));
    return [document.body.textContent, ...placeholders].join('\n');
  };

  it('says things plainly on the loading screen', () => {
    fetchHistory.mockReturnValue(new Promise(() => {}));
    render(<App />);
    expect(screen.getByText('Loading the data...')).toBeInTheDocument();
    expect(pageText()).not.toMatch(SLANG);
  });

  it('says things plainly on the error, rate limit and empty screens', async () => {
    fetchHistory.mockRejectedValue(new Error('Failed to fetch history: Not Found'));
    const first = render(<App />);
    expect(await screen.findByText('The data could not be loaded')).toBeInTheDocument();
    expect(pageText()).not.toMatch(SLANG);
    first.unmount();

    fetchHistory.mockRejectedValue(new api.RateLimitError('The data source is rate-limiting requests (HTTP 403).', null));
    const second = render(<App />);
    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
    expect(pageText()).not.toMatch(SLANG);
    second.unmount();

    fetchHistory.mockResolvedValue({ snapshots: [] });
    render(<App />);
    expect(await screen.findByText('No snapshots')).toBeInTheDocument();
    expect(screen.getByText('This data source has no snapshots to show. Check the address above.')).toBeInTheDocument();
    expect(pageText()).not.toMatch(SLANG);
  });

  it('says things plainly everywhere on the page, for all functions, one function and compared functions', async () => {
    fetchHistory.mockResolvedValue({
      snapshots: [snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 200)]), snapshot('bbbbbbb', [fn('mint', 120), fn('burn', 200)])],
    });
    render(<App />);
    await screen.findByText('Resource use');

    expect(screen.getByRole('heading', { name: 'Budget Gate' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^How to read the numbers/ })).toBeInTheDocument();
    expect(screen.getByText('All functions together', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('Compare up to 5 functions:')).toBeInTheDocument();
    expect(pageText()).not.toMatch(SLANG);

    fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
    expect(document.body.textContent).toContain('Function: mint');
    expect(pageText()).not.toMatch(SLANG);

    fireEvent.click(screen.getByRole('checkbox', { name: 'burn' }));
    expect(document.body.textContent).toContain('Comparing: mint, burn');
    expect(pageText()).not.toMatch(SLANG);
  });

  it('names the status cards for what they hold', async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa', [fn('mint', 100)]), snapshot('bbbbbbb', [fn('mint', 100)])] });
    render(<App />);
    await screen.findByText('Resource use');

    for (const title of ['Latest commit', 'Regression status', 'Functions measured']) {
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText('Flags a rise of more than 10% in any of the five metrics, or any rise from 0, since the previous snapshot.')).toBeInTheDocument();
    expect(screen.getByText('function')).toBeInTheDocument();
    expect(screen.getByText(/^Measured at:/)).toBeInTheDocument();
  });
});

describe('legend: hide a line', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    drawCharts.drawn = true;
  });
  afterEach(() => { drawCharts.drawn = false; });

  // Two series in the bytes chart: read bytes and write bytes.
  const rwHistory = () => ({
    snapshots: [
      { ...snapshot('aaaaaaa', [{ ...fn('mint', 100), read_bytes: 1000, write_bytes: 10 }, { ...fn('burn', 200), read_bytes: 3000, write_bytes: 20 }]) },
      { ...snapshot('bbbbbbb', [{ ...fn('mint', 120), read_bytes: 1200, write_bytes: 12 }, { ...fn('burn', 200), read_bytes: 3000, write_bytes: 20 }]) },
    ],
  });
  const bytesChart = () => screen.getByRole('region', { name: 'Ledger bytes' });
  const legend = () => within(bytesChart()).getByRole('group', { name: 'Ledger bytes lines' });
  const lines = () => bytesChart().querySelectorAll('.recharts-line').length;
  const entry = (name: string) => within(legend()).getByRole('button', { name });

  it('hides and shows a line by choosing it in the legend, announcing the state', async () => {
    fetchHistory.mockResolvedValue(rwHistory());
    render(<App />);
    await screen.findByRole('region', { name: 'Ledger bytes' });
    expect(lines()).toBe(2);
    expect(entry('Write bytes')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(entry('Write bytes'));
    expect(entry('Write bytes')).toHaveAttribute('aria-pressed', 'false');
    expect(lines()).toBe(1);
    expect(within(legend()).getByText('(hidden)')).toBeInTheDocument();
    expect(within(legend()).getByRole('status')).toHaveTextContent('Showing 1 of 2 lines.');
    expect(within(bytesChart()).getByText('Write bytes: hidden from the chart.')).toBeInTheDocument();
    expect(within(bytesChart()).getByText(/^Read bytes: 4,000 bytes at aaaaaaa/)).toBeInTheDocument();

    fireEvent.click(entry('Write bytes'));
    expect(lines()).toBe(2);
    expect(within(legend()).getByRole('status')).toHaveTextContent('');
  });

  it('cannot hide the last visible line, and says so', async () => {
    fetchHistory.mockResolvedValue(rwHistory());
    render(<App />);
    await screen.findByRole('region', { name: 'Ledger bytes' });
    fireEvent.click(entry('Write bytes'));
    const last = entry('Read bytes');
    expect(last).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(last);
    expect(lines()).toBe(1);
    expect(last).toHaveAttribute('aria-pressed', 'true');
    expect(within(legend()).getByRole('status')).toHaveTextContent('At least one line has to stay visible.');
  });

  it('shows only one line with the second control, and all lines again', async () => {
    fetchHistory.mockResolvedValue(rwHistory());
    render(<App />);
    await screen.findByRole('region', { name: 'Ledger bytes' });
    fireEvent.click(within(legend()).getByRole('button', { name: 'Show only Read bytes' }));
    expect(lines()).toBe(1);
    expect(entry('Write bytes')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(within(legend()).getByRole('button', { name: 'Show all lines' }));
    expect(lines()).toBe(2);
  });

  it('keeps the hidden line when another function is chosen, and starts again with another source', async () => {
    fetchHistory.mockResolvedValue(rwHistory());
    render(<App />);
    await screen.findByRole('region', { name: 'Ledger bytes' });
    fireEvent.click(entry('Write bytes'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
    expect(entry('Write bytes')).toHaveAttribute('aria-pressed', 'false');
    expect(lines()).toBe(1);

    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.com/other.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    await waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(2));
    await screen.findByRole('region', { name: 'Ledger bytes' });
    expect(lines()).toBe(2);
  });
});

describe('functions in the total', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const twoFunctions = () => ({
    snapshots: [
      snapshot('aaaaaaa', [fn('mint', 100), fn('burn', 300)]),
      snapshot('bbbbbbb', [fn('mint', 120), fn('burn', 300)]),
    ],
  });

  it('leaves a function out of the total chart and says how many are included', async () => {
    fetchHistory.mockResolvedValue(twoFunctions());
    render(<App />);
    await screen.findByText(/Functions in the total \(2 of 2\)/);
    const group = screen.getByRole('group', { name: 'Functions in the total' });
    expect(screen.getByText(/All functions together$/)).toBeInTheDocument();

    fireEvent.click(within(group).getByRole('checkbox', { name: 'Include burn in the total' }));
    expect(screen.getByText(/Functions in the total \(1 of 2\)/)).toBeInTheDocument();
    expect(screen.getByText(/All functions together \(1 of 2 functions included\)/)).toBeInTheDocument();
    // The chart's text version now holds mint alone: 100 then 120 instead of 400 then 420.
    expect(screen.getByText(/^CPU instructions: 100 instructions at aaaaaaa, 120 instructions at bbbbbbb/)).toBeInTheDocument();
    // The last function in the total cannot be left out.
    expect(within(group).getByRole('checkbox', { name: 'Include mint in the total' })).toBeDisabled();

    fireEvent.click(within(group).getByRole('button', { name: 'Include all' }));
    expect(screen.getByText(/^CPU instructions: 400 instructions at aaaaaaa, 420 instructions at bbbbbbb/)).toBeInTheDocument();
  });
});

describe('notes on commits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const history = () => ({
    snapshots: [
      snapshot('aaaaaaa1111', [fn('mint', 100), fn('burn', 200)]),
      snapshot('bbbbbbb2222', [fn('mint', 120), fn('burn', 200)]),
    ],
  });
  const panel = () => screen.getByRole('group', { name: 'Notes on commits' });
  const NOTES_KEY = 'soroban-budget-dashboard:commit-notes:sample-data';

  async function addNote(commit: string, text: string) {
    fireEvent.change(within(panel()).getByRole('combobox', { name: /Commit/ }), { target: { value: commit } });
    fireEvent.change(within(panel()).getByRole('textbox', { name: /Note/ }), { target: { value: text } });
    fireEvent.click(within(panel()).getByRole('button', { name: 'Save note' }));
  }

  it('adds a note to a commit, keeps it in this browser, and says that others do not see it', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    expect(within(panel()).getByText(/Nobody else sees them/)).toBeInTheDocument();

    await addNote('bbbbbbb', 'Switched to the new storage layout');
    expect(within(panel()).getByRole('status')).toHaveTextContent('Saved the note on bbbbbbb.');
    expect(within(within(panel()).getByRole('list', { name: 'Saved notes' })).getByText('Switched to the new storage layout')).toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(NOTES_KEY) ?? '{}')).toEqual({ bbbbbbb: 'Switched to the new storage layout' });
  });

  it('shows the note in the history table, and removes it', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    await addNote('aaaaaaa', 'First measurement');
    fireEvent.click(screen.getByRole('checkbox', { name: 'mint' }));
    const table = screen.getByRole('region', { name: 'History of mint' });
    const row = within(table).getByRole('row', { name: /aaaaaaa/ });
    expect(within(row).getByText('First measurement')).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Your note' })).toBeInTheDocument();

    fireEvent.change(within(panel()).getByRole('textbox', { name: /Note/ }), { target: { value: '' } });
    fireEvent.click(within(panel()).getByRole('button', { name: 'Remove note' }));
    expect(within(table).queryByText('First measurement')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(NOTES_KEY)).toBeNull();
  });

  it('shows a note on a chart and never as HTML', async () => {
    drawCharts.drawn = true;
    try {
      fetchHistory.mockResolvedValue(history());
      render(<App />);
      await screen.findByRole('group', { name: 'Notes on commits' });
      await addNote('bbbbbbb', '<img src=x onerror=alert(1)> <b>bold</b>');
      const chart = screen.getByRole('region', { name: 'CPU instructions' });
      expect(within(chart).getByText(/Note on bbbbbbb:/)).toBeInTheDocument();
      expect(within(chart).getByText(/<img src=x onerror=alert\(1\)> <b>bold<\/b>/)).toBeInTheDocument();
      expect(chart.querySelector('img, b')).toBeNull();
      expect(document.querySelector('img[src="x"]')).toBeNull();
    } finally {
      drawCharts.drawn = false;
    }
  });

  it('keeps notes for each data source apart and loads them back with the source', async () => {
    window.localStorage.setItem('soroban-budget-dashboard:commit-notes:https%3A%2F%2Fexample.com%2Fa.json', JSON.stringify({ bbbbbbb: 'Only for source A' }));
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    expect(within(panel()).queryByRole('list', { name: 'Saved notes' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Data source URL'), { target: { value: 'https://example.com/a.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Data' }));
    await waitFor(() => expect(fetchHistory).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByText('Only for source A')).length).toBeGreaterThan(0);
  });

  it('exports the notes without the source address, and imports them again', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    await addNote('aaaaaaa', 'one');

    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:notes'; });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(within(panel()).getByRole('button', { name: 'Export notes' }));
    expect(click).toHaveBeenCalledTimes(1);
    const exported = await blobs[0].text();
    expect(JSON.parse(exported)).toEqual({ format: 'commit-notes', version: 1, notes: { aaaaaaa: 'one' } });
    click.mockRestore();

    const file = new File([JSON.stringify({ format: 'commit-notes', version: 1, notes: { bbbbbbb: 'two', ccccccc: '', ddddddd: 5 } })], 'notes.json', { type: 'application/json' });
    fireEvent.change(within(panel()).getByLabelText('Import notes'), { target: { files: [file] } });
    await waitFor(() => expect(within(panel()).getByRole('status')).toHaveTextContent('Imported 1 note; skipped 2 entries that could not be used.'));
    expect(JSON.parse(window.localStorage.getItem(NOTES_KEY) ?? '{}')).toEqual({ aaaaaaa: 'one', bbbbbbb: 'two' });
  });

  it('refuses a file that is not a notes file, and changes nothing', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    await addNote('aaaaaaa', 'keep me');
    for (const [content, message] of [['not json', 'That file is not valid JSON.'], [JSON.stringify({ hello: 1 }), 'That file is not a notes file exported from this dashboard.'], [JSON.stringify({ format: 'commit-notes', version: 9, notes: {} }), 'That notes file has a version this dashboard does not know.']] as const) {
      fireEvent.change(within(panel()).getByLabelText('Import notes'), { target: { files: [new File([content], 'x.json')] } });
      await waitFor(() => expect(within(panel()).getByRole('status')).toHaveTextContent(message));
    }
    expect(JSON.parse(window.localStorage.getItem(NOTES_KEY) ?? '{}')).toEqual({ aaaaaaa: 'keep me' });
  });

  it('says so when the browser does not allow saving, and keeps the note for the page', async () => {
    fetchHistory.mockResolvedValue(history());
    render(<App />);
    await screen.findByRole('group', { name: 'Notes on commits' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    await addNote('aaaaaaa', 'not saved');
    expect(within(panel()).getByRole('alert')).toHaveTextContent('These notes are not saved: this browser did not allow it');
    expect(within(within(panel()).getByRole('list', { name: 'Saved notes' })).getByText('not saved')).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

describe('metric help', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  const load = async () => {
    fetchHistory.mockResolvedValue({ snapshots: [snapshot('aaaaaaa1111', [fn('mint', 100)]), snapshot('bbbbbbb2222', [fn('mint', 120)])] });
    render(<App />);
    await screen.findByRole('table', { name: 'All functions' });
  };

  it('explains a column header on request, with a link to the docs', async () => {
    await load();
    const table = screen.getByRole('table', { name: 'All functions' });
    const button = within(table).getByRole('button', { name: 'About Read bytes' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByRole('region', { name: 'Explanation of Read bytes' });
    expect(within(panel).getByText(/reads of live contract storage are not included/)).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'More in the docs' })).toHaveAttribute('href', 'https://budgetgate.github.io/docs/dashboard/documentation#what-the-page-shows');
  });

  it('closes with Escape and gives the focus back, and with a click elsewhere', async () => {
    await load();
    const table = screen.getByRole('table', { name: 'All functions' });
    const button = within(table).getByRole('button', { name: 'About CPU instructions' });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole('region', { name: 'Explanation of CPU instructions' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Explanation of CPU instructions' })).not.toBeInTheDocument();
    expect(button).toHaveFocus();

    fireEvent.click(button);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('region', { name: 'Explanation of CPU instructions' })).not.toBeInTheDocument();
  });

  it('shows one explanation at a time per button, and it is the same text as the guide', async () => {
    await load();
    const table = screen.getByRole('table', { name: 'All functions' });
    fireEvent.click(within(table).getByRole('button', { name: 'About Of network cap' }));
    expect(screen.getByRole('region', { name: 'Explanation of Of network cap' })).toHaveTextContent(/per-transaction network limit/);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(within(table).getByRole('button', { name: 'About All footprint entries' }));
    const entries = screen.getByRole('region', { name: 'Explanation of All footprint entries' });
    expect(entries).toHaveTextContent(HELP.READ_ENTRIES.text);
  });

  it('explains a chart title', async () => {
    drawCharts.drawn = true;
    try {
      await load();
      const chart = screen.getByRole('region', { name: 'Ledger bytes' });
      fireEvent.click(within(chart).getByRole('button', { name: 'About Ledger bytes' }));
      expect(within(chart).getByRole('region', { name: 'Explanation of Ledger bytes' })).toHaveTextContent(/diskReadBytes/);
    } finally {
      drawCharts.drawn = false;
    }
  });

  it('folds the telemetry guide and remembers it', async () => {
    await load();
    const toggle = screen.getByRole('button', { name: /How to read the numbers/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Footprint entries:/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Footprint entries:/)).not.toBeInTheDocument();
    expect(window.localStorage.getItem('soroban-budget-dashboard:guide-open')).toBe('false');
  });

  it('starts with the guide folded when it was folded before', async () => {
    window.localStorage.setItem('soroban-budget-dashboard:guide-open', 'false');
    await load();
    expect(screen.getByRole('button', { name: /How to read the numbers/ })).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('snapshot order and repeated commits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('shows snapshots in time order when the file is out of order, and says so', async () => {
    const raw = {
      snapshots: [
        { ...snapshot('bbbbbbb', [fn('mint', 1200)]), generated_at: '2026-08-03T12:00:00Z' },
        { ...snapshot('ccccccc', [fn('mint', 1500)]), generated_at: '2026-08-02T12:00:00Z' },
        { ...snapshot('aaaaaaa', [fn('mint', 1000)]), generated_at: '2026-08-01T12:00:00Z' },
      ],
    };
    fetchHistory.mockImplementation(async () => api.parseHistory(raw));
    render(<App />);

    const note = await screen.findByRole('note', { name: 'Snapshot order' });
    expect(note).toHaveTextContent('The snapshots in this file were not in time order. They are shown oldest to newest by generated_at.');

    const latest = screen.getByRole('heading', { name: 'Latest commit' }).closest('.glass-panel');
    expect(latest).toHaveTextContent('bbbbbbb');
    expect(latest).not.toHaveTextContent('ccccccc');

    const functions = screen.getByRole('region', { name: 'Functions' });
    expect(functions).toHaveTextContent('bbbbbbb');
    expect(functions).not.toHaveTextContent('ccccccc');

    fireEvent.click(within(functions).getByRole('button', { name: 'Show history of mint' }));
    const history = screen.getByRole('region', { name: 'History of mint' });
    const rows = within(history).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('bbbbbbb');
    expect(rows[1]).toHaveTextContent('ccccccc');
    expect(rows[2]).toHaveTextContent('aaaaaaa');
  });

  it('keeps the file order when a snapshot has no valid time', async () => {
    const raw = {
      snapshots: [
        { ...snapshot('ccccccc', [fn('mint', 100)]), generated_at: '2026-08-02T12:00:00Z' },
        { ...snapshot('aaaaaaa', [fn('mint', 200)]), generated_at: '' },
      ],
    };
    fetchHistory.mockImplementation(async () => api.parseHistory(raw));
    render(<App />);

    await screen.findByText('Resource use');
    expect(screen.queryByRole('note', { name: 'Snapshot order' })).not.toBeInTheDocument();
    const latest = screen.getByRole('heading', { name: 'Latest commit' }).closest('.glass-panel');
    expect(latest).toHaveTextContent('aaaaaaa');
  });

  it('keeps one measurement per repeated commit, says which one counts and alerts once', async () => {
    const raw = {
      snapshots: [
        { ...snapshot('aaaaaaa', [fn('mint', 1000)]), generated_at: '2026-08-01T12:00:00Z' },
        { ...snapshot('bbbbbbb', [fn('mint', 1200)]), generated_at: '2026-08-02T12:00:00Z' },
        { ...snapshot('bbbbbbb', [fn('mint', 1200)]), generated_at: '2026-08-03T12:00:00Z' },
      ],
    };
    fetchHistory.mockImplementation(async () => api.parseHistory(raw));
    render(<App />);

    const note = await screen.findByRole('note', { name: 'Snapshot order' });
    expect(note).toHaveTextContent('Commit bbbbbbb appears 2 times. The newest copy counts; 1 earlier copy is left out of the charts, alerts and tables.');
    expect(note).not.toHaveTextContent('different numbers');

    const regression = screen.getByRole('heading', { name: 'Regression status' }).closest('.glass-panel');
    expect(regression).toHaveTextContent('1 function: CPU instructions');
    expect(regression).toHaveTextContent('Largest rise: mint');
    expect(screen.getByRole('region', { name: 'Trend alerts' })).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('region', { name: 'Functions' })).getByRole('button', { name: 'Show history of mint' }));
    const rows = within(screen.getByRole('region', { name: 'History of mint' })).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('bbbbbbb');
    expect(rows[1]).toHaveTextContent('aaaaaaa');
  });
});
