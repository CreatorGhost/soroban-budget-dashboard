import { useState, useMemo, useCallback, useContext, useRef } from 'react';
import { ChevronDown, Zap, Clock, FlaskConical, ScanSearch } from 'lucide-react';
import type { SnapshotHistory } from '../api';
import { githubRepoFromUrl } from '../api';
import { comparisonRows, functionHistory, functionKey, functionSummaries, detectRegressions, regressionOffenders, hasUsableMemory, largestRegression, METRIC_LABELS, MAX_COMPARED, MEMORY_KEY, memoryRows, METRIC_KEYS, metricValue, snapshotDetail, snapshotNetwork, summarizeNetworks, toChartPoints, toRelativePoints, withRegressionMarks } from '../metrics';
import type { ChartPoint, MetricKey, SeriesRow } from '../metrics';
import { buildChartCsv, chartCsvFilename, CSV_METRIC_COLUMNS, CSV_METRIC_UNITS, triggerDownload } from '../export';
import type { CsvColumn } from '../export';
import Header from '../components/Header';
import DownloadHistory from '../components/DownloadHistory';
import RefreshFailed from '../components/RefreshFailed';
import ErrorBoundary from '../components/ErrorBoundary';
import CompareProjects from '../components/CompareProjects';
import HistoryRange from '../components/HistoryRange';
import type { IndexRange } from '../components/HistoryRange';
import MetricChart from '../components/MetricChart';
import FunctionPicker from '../components/FunctionPicker';
import StackedChart from '../components/StackedChart';
import { FunctionHistoryTable, FunctionsTable, SnapshotDetails } from '../components/FunctionTables';
import HeatMap from '../components/HeatMap';
import { sortByTime } from '../timeAxis';
import { EmptyScreen, ErrorScreen, LoadingScreen, RateLimitedScreen } from '../components/StateScreens';
import StatusCards from '../components/StatusCards';
import TelemetryGuide from '../components/TelemetryGuide';
import TrendAlerts from '../components/TrendAlerts';
import JumpLog from '../components/JumpLog';
import ThresholdSettings from '../components/ThresholdSettings';
import { loadThresholds, saveThresholds } from '../thresholds';
import type { Thresholds } from '../thresholds';
import TopMovers from '../components/TopMovers';
import FunctionChanges from '../components/FunctionChanges';
import ReleaseSummary from '../components/ReleaseSummary';
import SingleSnapshotGuide from '../components/SingleSnapshotGuide';
import ShortcutsHelp from '../components/ShortcutsHelp';
import { loadShortcutsEnabled, saveShortcutsEnabled, stepFunction, useShortcuts } from '../shortcuts';
import type { ShortcutAction } from '../shortcuts';
import PrintSummary from '../components/PrintSummary';
import DataDetails from '../components/DataDetails';
import { NumberControls } from '../components/Num';
import { NumberSettingsContext } from '../numberContext';
import { loadNumberSettings, saveNumberSettings } from '../numbers';
import type { NumberSettings } from '../numbers';
import { copyExactNumbers } from '../copyNumbers';
import { Time, TimeControls } from '../components/Time';
import { TimeSettingsContext } from '../timeContext';
import { formatTime, loadTimeSettings, saveTimeSettings } from '../time';
import type { TimeSettings } from '../time';
import { capRuleApplies, findTrends } from '../trends';
import { clearRecentSources, forgetRecentSource, loadRecentSources, rememberRecentSource } from '../recentSources';
import { CHART_GUIDE_URL } from '../docsLinks';
import { notMeasured } from '../historyFile';
import { historyOrderInfo } from '../snapshotOrder';
import { useHistory } from '../useHistory';
import ChangeControls from '../components/ChangeControls';
import { formatChange, loadChangeMode, saveChangeMode } from '../changeFormat';
import type { ChangeMode } from '../changeFormat';
import type { ChangeBase } from '../metrics';
import { useNotes } from '../useNotes';
import { shortCommit } from '../notes';
import CommitNotes from '../components/CommitNotes';
import { usePageTitle } from '../usePageTitle';
import type { PageState } from '../pageTitle';
import type { FetchInfo, HistoryState } from '../useHistory';
import type { MetricSeries } from '../components/MetricChart';
import type { ExportContext } from '../tableExport';
import AxisModeSwitch from '../components/AxisModeSwitch';
import { DEFAULT_AXIS_MODE, loadAxisModes, saveAxisModes } from '../axis';
import type { AxisMode, AxisModes } from '../axis';

// Defined once so the charts' props stay identical between renders (see MetricChart).
const CPU_SERIES: MetricSeries[] = [{ key: 'cpu_instructions', name: 'CPU instructions', color: '#00ff9d' }];
const BYTES_SERIES: MetricSeries[] = [
  { key: 'read_bytes', name: 'Read bytes', color: '#00ff9d' },
  { key: 'write_bytes', name: 'Write bytes', color: '#ff0080', dash: '6 4' },
];
const ENTRIES_SERIES: MetricSeries[] = [
  { key: 'read_entries', name: 'All entries', color: '#00ff9d' },
  { key: 'write_entries', name: 'Read-write entries', color: '#ff0080', dash: '6 4' },
];

const MEMORY_SERIES: MetricSeries[] = [{ key: MEMORY_KEY, name: 'MEMORY_BYTES', color: '#00b3ff' }];
// Shown with the memory chart: where the values come from and what is left out.
const MEMORY_NOTE = 'Memory is shown because this history has memory values. Current RPCs do not report memory, so snapshots measured with them are gaps. 0 is treated as not reported: old core wrote it when no value came. Memory is not part of the regression card or alerts, as core does not compare it.';

// Comparing functions, or splitting the total by function, gives each metric its own chart.
const COMPARE_METRICS: { key: MetricKey; title: string; unit: string }[] = [
  { key: 'cpu_instructions', title: 'CPU instructions', unit: 'instructions' },
  { key: 'read_bytes', title: 'Read bytes', unit: 'bytes' },
  { key: 'write_bytes', title: 'Write bytes', unit: 'bytes' },
  { key: 'read_entries', title: 'All footprint entries', unit: 'entries' },
  { key: 'write_entries', title: 'Read-write footprint entries', unit: 'entries' },
];
// One color and one dash pattern per compared function (MAX_COMPARED of each), so lines differ without color.
const COMPARE_COLORS = ['#00ff9d', '#ff0080', '#00b3ff', '#ffd400', '#b266ff'];
const COMPARE_DASHES = [undefined, '8 4', '2 3', '12 3 2 3', '1 6'];
// Each chart keeps its own axis choice. The total CPU chart and the comparison's share one.
const TOTAL_CHART_IDS = ['cpu_instructions', 'bytes', 'entries'];
const COMPARE_CHART_IDS: string[] = COMPARE_METRICS.map(m => m.key);
const ALL_CHART_IDS = [...new Set([...TOTAL_CHART_IDS, ...COMPARE_CHART_IDS])];

const announced = new Intl.NumberFormat('en-US');

// Read once to screen readers when a commit is chosen; unknown values are said as such, never as 0.
function announcement(point: ChartPoint): string {
  const say = (value: number | null) => (value === null ? 'not reported' : announced.format(value));
  return `Commit ${point.commit || 'not recorded'} selected. CPU instructions ${say(point.cpu_instructions)}; `
    + `read bytes ${say(point.read_bytes)}; write bytes ${say(point.write_bytes)}; `
    + `all entries ${say(point.read_entries)}; read-write entries ${say(point.write_entries)}.`;
}

interface HistoryViewProps {
  history: SnapshotHistory;
  fetchInfo: FetchInfo | null;
  // No names: all functions (the sum). One name: that function. Several: compared side by side.
  selection: string[];
  onSelectionChange: (selection: string[]) => void;
  // The section of the history the charts show; null is the whole history.
  range: IndexRange | null;
  onRangeChange: (range: IndexRange | null) => void;
  // Charts show percent change since the first visible snapshot instead of absolute values.
  relative: boolean;
  onRelativeChange: (relative: boolean) => void;
  // The charts' horizontal axis: real time instead of one step per commit.
  timeAxis: boolean;
  onTimeAxisChange: (timeAxis: boolean) => void;
  // Mark the points that rose above the regression limit on the charts.
  markers: boolean;
  onMarkersChange: (markers: boolean) => void;
  // The vertical axis the reader chose, by chart; a chart with no choice uses its default.
  axisModes: AxisModes;
  onAxisModesChange: (chartIds: string[], mode: AxisMode) => void;
  sourceKey: string;
  // The network whose snapshots are shown; null is the newest snapshot's network.
  selectedNetwork: string | null;
  onSelectNetwork: (network: string) => void;
  // The data source as entered ('' is the sample data), for the data notes, details and downloads.
  source: string;
  // The alert limits the reader chose (#117).
  thresholds: Thresholds;
}

// The loaded history, which has at least one snapshot.
function HistoryView({ history, fetchInfo, selection: requestedSelection, onSelectionChange, range, onRangeChange, relative, onRelativeChange, markers, onMarkersChange, timeAxis, onTimeAxisChange, axisModes, onAxisModesChange, sourceKey, selectedNetwork, onSelectNetwork, source, thresholds }: HistoryViewProps) {
  // Only recorded networks are offered: a snapshot without one (written before core recorded it)
  // does not split the history, and with two or more networks it is hidden, since it cannot be placed.
  const recorded = useMemo(() => history.snapshots.filter(s => s.network), [history.snapshots]);
  const networkGroups = useMemo(() => summarizeNetworks(recorded), [recorded]);
  const defaultNetwork = snapshotNetwork(recorded[recorded.length - 1] ?? history.snapshots[history.snapshots.length - 1]);
  const activeNetwork = selectedNetwork !== null && networkGroups.some(g => g.network === selectedNetwork)
    ? selectedNetwork
    : defaultNetwork;
  // With more than one network, only the chosen network's snapshots are shown and compared (#116).
  const snapshots = useMemo(
    () => (networkGroups.length > 1
      ? history.snapshots.filter(s => s.network === activeNetwork)
      : history.snapshots),
    [history.snapshots, networkGroups.length, activeNetwork]
  );
  const omittedCount = history.snapshots.length - snapshots.length;
  // An <option> holds text only, so the network list formats its times here, as <Time> would.
  const timeSettings = useContext(TimeSettingsContext);
  const now = Date.now();
  // A function the chosen network never measured is dropped from the selection.
  const selection = useMemo(() => {
    const measured = new Set(snapshots.flatMap(s => s.functions.map(f => f.name)));
    return requestedSelection.every(name => measured.has(name)) ? requestedSelection : requestedSelection.filter(name => measured.has(name));
  }, [snapshots, requestedSelection]);
  const droppedSelection = useMemo(() => requestedSelection.filter(name => !selection.includes(name)), [requestedSelection, selection]);
  // A range from another history may not fit this one.
  const visibleRange = useMemo<IndexRange>(
    () => (range && range.endIndex < snapshots.length ? range : { startIndex: 0, endIndex: snapshots.length - 1 }),
    [range, snapshots.length]
  );
  const zoomed = visibleRange.startIndex > 0 || visibleRange.endIndex < snapshots.length - 1;
  // Charts draw the visible section only; alerts, cards and tables keep the whole history.
  const visibleSnapshots = useMemo(
    () => snapshots.slice(visibleRange.startIndex, visibleRange.endIndex + 1),
    [snapshots, visibleRange]
  );
  // The range panel's overview: total CPU over the whole history.
  const panorama = useMemo(() => toChartPoints(snapshots, 'all'), [snapshots]);
  const selectedFunction = selection.length === 0 ? 'all' : selection.length === 1 ? selection[0] : null;
  // With all functions selected: the total as one line, or stacked by function.
  const [byFunction, setByFunction] = useState(false);
  const stacked = selectedFunction === 'all' && byFunction;
  // Functions the reader left out of the total. Only the total chart uses this; cards, alerts and
  // tables keep every function. Kept while the page is open; loading a source starts again.
  const [leftOut, setLeftOut] = useState<string[]>([]);

  const allFunctions = useMemo(
    () => Array.from(new Set(snapshots.flatMap(s => s.functions.map(f => f.name)))),
    [snapshots]
  );
  const excluded = useMemo(() => {
    const names = new Set(leftOut.filter(name => allFunctions.includes(name)));
    // One function always stays in the total.
    return names.size >= allFunctions.length ? new Set<string>() : names;
  }, [leftOut, allFunctions]);
  // The time axis leaves out snapshots without a valid time and puts the rest in time order. The
  // by-function (stacked) view is bars per commit and stays on commits. With no valid time at all,
  // the charts stay on commits and say so.
  const timed = useMemo(() => sortByTime(visibleSnapshots), [visibleSnapshots]);
  const timeActive = timeAxis && !stacked && timed.snapshots.length > 0;
  const chartSnapshots = timeActive ? timed.snapshots : visibleSnapshots;
  const chartTimes = timeActive ? timed.times : undefined;
  const chartData = useMemo(
    () => (selectedFunction !== null ? toChartPoints(chartSnapshots, selectedFunction, selectedFunction === 'all' ? excluded : undefined) : []),
    [chartSnapshots, selectedFunction, excluded]
  );
  const toggleIncluded = (name: string) =>
    setLeftOut(current => (current.includes(name) ? current.filter(n => n !== name) : [...current, name]));
  const comparison = useMemo(() => {
    if (selectedFunction !== null) return [];
    const series = selection.map((name, i) => ({ key: functionKey(name), name, color: COMPARE_COLORS[i], dash: COMPARE_DASHES[i] }));
    return COMPARE_METRICS.map(m => {
      const keys = series.map(s => s.key);
      const data = withRegressionMarks(comparisonRows(chartSnapshots, selection, m.key), keys, thresholds.regressionLimitPct);
      if (!relative) return { ...m, series, data, bases: undefined };
      const shown = toRelativePoints(data, keys);
      return { ...m, series, data: shown.points, bases: shown.bases };
    });
  }, [chartSnapshots, selection, selectedFunction, relative, thresholds.regressionLimitPct]);
  // Rises are taken on absolute values, so the relative view carries them along unchanged.
  const markedData = useMemo(() => withRegressionMarks(chartData, METRIC_KEYS, thresholds.regressionLimitPct), [chartData, thresholds.regressionLimitPct]);
  // Memory appears only when some snapshot has a usable value (see usableMemory).
  const showMemory = useMemo(() => hasUsableMemory(snapshots), [snapshots]);
  const memoryChart = useMemo(() => {
    if (!showMemory) return null;
    if (selectedFunction === null) {
      const series = selection.map((name, i) => ({ key: functionKey(name), name, color: COMPARE_COLORS[i], dash: COMPARE_DASHES[i] }));
      const data = memoryRows(chartSnapshots, selection);
      if (!relative) return { series, data, bases: undefined };
      const shown = toRelativePoints(data, series.map(s => s.key));
      return { series, data: shown.points, bases: shown.bases };
    }
    const data = memoryRows(chartSnapshots, selectedFunction);
    if (!relative) return { series: MEMORY_SERIES, data, bases: undefined };
    const shown = toRelativePoints(data, [MEMORY_KEY]);
    return { series: MEMORY_SERIES, data: shown.points, bases: shown.bases };
  }, [showMemory, chartSnapshots, selection, selectedFunction, relative]);
  const relativeData = useMemo(() => (relative ? toRelativePoints(markedData, METRIC_KEYS) : null), [relative, markedData]);
  const shownData = relativeData ? relativeData.points : markedData;
  const bases = relativeData?.bases;
  // How the tables write a change (kept in this browser), and what they measure it against.
  const [changeMode, setChangeModeState] = useState<ChangeMode>(() => loadChangeMode());
  const setChangeMode = (mode: ChangeMode) => {
    setChangeModeState(mode);
    saveChangeMode(mode);
  };
  const [changeBase, setChangeBase] = useState<ChangeBase>({ kind: 'previous' });
  const baseCommits = useMemo(() => snapshots.map(s => s.commit_sha.substring(0, 7)).reverse(), [snapshots]);
  const summaries = useMemo(() => functionSummaries(snapshots, changeBase), [snapshots, changeBase]);
  const functionNames = useMemo(() => summaries.map(s => s.name), [summaries]);
  // One history table per selected function: the charts' numbers as text.
  const selectedHistories = useMemo(
    () => selection.map(name => ({ name, rows: functionHistory(snapshots, name, changeBase) })),
    [snapshots, selection, changeBase]
  );
  // Written above a copied table: where the numbers come from.
  const exportContext = useMemo<ExportContext>(() => {
    const latest = snapshots[snapshots.length - 1];
    return { source: sourceKey, commit: latest.commit_sha.substring(0, 7), generatedAt: latest.generated_at, network: latest.network };
  }, [snapshots, sourceKey]);
  const trends = useMemo(() => findTrends(snapshots, thresholds), [snapshots, thresholds]);
  const capRuleUsable = useMemo(() => capRuleApplies(snapshots), [snapshots]);
  const regression = useMemo(() => detectRegressions(snapshots, thresholds.regressionLimitPct), [snapshots, thresholds.regressionLimitPct]);
  const offenders = useMemo(() => regressionOffenders(snapshots, thresholds.regressionLimitPct), [snapshots, thresholds.regressionLimitPct]);
  const repo = useMemo(() => githubRepoFromUrl(source), [source]);

  // The CSV holds the absolute values of the charted snapshots for the current selection:
  // one column per metric, or per function and metric when functions are compared.
  const csvColumns = useMemo<CsvColumn[]>(() => {
    if (selectedFunction !== null) return CSV_METRIC_COLUMNS;
    return COMPARE_METRICS.flatMap(m =>
      selection.map(name => ({
        key: `${functionKey(name)}::${m.key}`,
        header: `${name} ${m.key} (${CSV_METRIC_UNITS[m.key]})`,
      })));
  }, [selectedFunction, selection]);
  const csvPoints = useMemo<SeriesRow[]>(() => {
    if (selectedFunction !== null) return chartData;
    return visibleSnapshots.map(snapshot => {
      const row: SeriesRow = { commit: snapshot.commit_sha.substring(0, 7) };
      for (const name of selection) {
        for (const m of COMPARE_METRICS) {
          row[`${functionKey(name)}::${m.key}`] = metricValue(snapshot, name, m.key);
        }
      }
      return row;
    });
  }, [selectedFunction, chartData, visibleSnapshots, selection]);
  const downloadCsv = () => {
    const csvSelection = selectedFunction === 'all' ? [] : selectedFunction === null ? selection : [selectedFunction];
    const csv = buildChartCsv(csvPoints, csvColumns);
    triggerDownload(chartCsvFilename(source, csvSelection), new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  };
  // The largest rise, written as the tables write a change.
  const regressionDetail = useMemo(() => {
    const worst = largestRegression(snapshots, thresholds.regressionLimitPct);
    if (!worst) return undefined;
    const text = formatChange(worst.metric, { delta: worst.after - worst.before, pct: worst.pct, base: worst.before }, 'both');
    return `Largest rise: ${worst.name}, ${METRIC_LABELS[worst.metric]} ${text}`;
  }, [snapshots, thresholds.regressionLimitPct]);

  // Snapshot indexes into the whole history: the commit under the pointer on any chart, and the
  // one chosen for comparison, which stays marked and opens its details until it is released.
  // Each is kept with its history, so a newly loaded history starts with neither.
  const [hovered, setHovered] = useState<{ history: SnapshotHistory; index: number } | null>(null);
  const [pinned, setPinned] = useState<{ history: SnapshotHistory; index: number } | null>(null);
  const hoveredIndex = hovered?.history === history ? hovered.index : null;
  const pinnedIndex = pinned?.history === history ? pinned.index : null;
  const returnFocus = useRef<HTMLElement | null>(null);
  const chartsRef = useRef<HTMLDivElement>(null);

  // Stable while the history and range stay the same, so the charts' props do not change as the pointer moves.
  const openSnapshot = useCallback((index: number) => {
    setPinned(current => {
      if (current?.history !== history && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
        returnFocus.current = document.activeElement;
      }
      return { history, index };
    });
  }, [history]);
  const closeSnapshot = useCallback(() => {
    setPinned(null);
    const opener = returnFocus.current;
    returnFocus.current = null;
    if (opener?.isConnected) opener.focus();
    else chartsRef.current?.focus();
  }, []);
  // A jump entry opens that function's history at its commit: select the function, pin the
  // commit, then scroll the history table into view once it has rendered.
  const openJump = useCallback((name: string, commit: string) => {
    onSelectionChange([name]);
    const index = snapshots.findIndex(s => s.commit_sha.substring(0, 7) === commit);
    if (index >= 0) openSnapshot(index);
    window.setTimeout(() => {
      document.getElementById(`function-history-${name}`)?.scrollIntoView({ block: 'start' });
    }, 0);
  }, [onSelectionChange, snapshots, openSnapshot]);
  // Charts count from the first visible snapshot.
  const start = visibleRange.startIndex;
  // On the time axis the chart rows are the shown snapshots in time order, without those that have
  // no time; chartIndexes gives each row's position among the shown snapshots.
  const chartIndexes = timeActive ? timed.indexes : null;
  const hoverChart = useCallback(
    (row: number | null) => {
      const index = row === null || chartIndexes === null ? row : chartIndexes[row] ?? null;
      setHovered(index === null ? null : { history, index: start + index });
    },
    [history, start, chartIndexes]
  );
  const pinChart = useCallback(
    (row: number) => {
      const index = chartIndexes === null ? row : chartIndexes[row];
      if (index !== undefined) openSnapshot(start + index);
    },
    [openSnapshot, start, chartIndexes]
  );
  const shownPinned = pinnedIndex !== null && pinnedIndex >= start && pinnedIndex <= visibleRange.endIndex ? pinnedIndex - start : null;
  const pinnedRow = shownPinned === null || chartIndexes === null ? shownPinned : chartIndexes.indexOf(shownPinned);
  const chartPinned = pinnedRow === null || pinnedRow < 0 ? null : pinnedRow;
  const pinnedDetail = useMemo(
    () => (pinnedIndex !== null ? snapshotDetail(snapshots, pinnedIndex) : null),
    [snapshots, pinnedIndex]
  );
  // Compared functions are listed in the details panel; one function or the total is read out here.
  const pinnedPoint = pinnedIndex !== null && selectedFunction !== null
    ? toChartPoints([snapshots[pinnedIndex]], selectedFunction)[0]
    : null;

  const onSelect = useCallback((name: string) => onSelectionChange(name === 'all' ? [] : [name]), [onSelectionChange]);
  const showAllFunctions = useCallback(() => onSelectionChange([]), [onSelectionChange]);
  const toggleCompared = (name: string) =>
    onSelectionChange(selection.includes(name) ? selection.filter(n => n !== name) : [...selection, name].slice(0, MAX_COMPARED));
  const tableResetKey = useMemo(() => ({ history, selection }), [history, selection]);
  // The reader's own notes on commits, for this source.
  const { notes, saved: notesSaved, setNote, merge: importNotes } = useNotes(sourceKey);
  const noteCommits = useMemo(
    () => snapshots.map(s => ({ commit: shortCommit(s.commit_sha), generatedAt: s.generated_at })).reverse(),
    [snapshots]
  );

  // Compact or exact numbers, bytes or KiB: kept in this browser.
  const [numberSettings, setNumberSettings] = useState<NumberSettings>(() => loadNumberSettings());
  const changeNumberSettings = useCallback((change: Partial<NumberSettings>) => {
    setNumberSettings(current => {
      const next = { ...current, ...change };
      saveNumberSettings(next);
      return next;
    });
  }, []);

  // Stable, so the memoized charts do not re-render for unrelated state (D15).
  const changeAxisMode = useCallback((chartId: string, mode: AxisMode) => onAxisModesChange([chartId], mode), [onAxisModesChange]);
  // A range of the history fits its values unless the reader chose otherwise.
  const shownModes = (selectedFunction === null ? COMPARE_CHART_IDS : TOTAL_CHART_IDS)
    .map(id => axisModes[id] ?? (zoomed ? 'fit' : DEFAULT_AXIS_MODE));
  const sharedAxisMode = shownModes.every(mode => mode === shownModes[0]) ? shownModes[0] : null;

  const invented = source ? notMeasured(history) : 'sample';
  const order = historyOrderInfo(history);

  return (
    <NumberSettingsContext.Provider value={numberSettings}>
    <div className="animate-in fade-in slide-in-from-bottom-4 duration-700 ease-out fill-mode-both" onCopy={copyExactNumbers}>
      <PrintSummary source={source} latestSnapshot={snapshots[snapshots.length - 1]} />

      {invented && (
        <div role="note" aria-label={invented === 'sample' ? 'Sample data' : 'Generated data'} className="glass-panel p-6 mb-8 border border-[#ff0080] bg-[#ff0080]/5 flex items-start gap-4">
          <FlaskConical className="w-6 h-6 text-[#ff0080] shrink-0" />
          <div>
            <h2 className="text-sm font-bold text-[#ff0080] tracking-widest uppercase mb-1">{invented === 'sample' ? 'Sample data' : 'Generated data'}</h2>
            <p className="text-xs text-[#00ff9d]/80 leading-relaxed">
              {invented === 'sample'
                ? 'These numbers are built-in examples, not measurements of any contract. Enter a data source URL above to load real snapshots.'
                : 'These numbers were made by the test data generator. They are not measurements of any contract.'}
            </p>
          </div>
        </div>
      )}

      {snapshots.length === 1 && <SingleSnapshotGuide snapshot={snapshots[0]} />}

      {fetchInfo && (
        <p role="status" aria-label="Fetch time" className="text-[10px] text-[#00ff9d]/60 uppercase mb-4 flex items-center gap-2">
          <Clock className="w-3 h-3 shrink-0" />
          <span>
            Fetched from GitHub at <Time value={fetchInfo.fetchedAt} />.
            {fetchInfo.freshUntil > fetchInfo.fetchedAt && (
              <> Refreshing before <Time value={fetchInfo.freshUntil} /> reuses this copy, which GitHub marks as fresh until then.</>
            )}
          </span>
        </p>
      )}

      {order && (order.reordered || order.repeated.length > 0) && (
        <div role="note" aria-label="Snapshot order" className="glass-panel p-4 mb-8 border border-[#ffd400]/40 bg-[#ffd400]/5">
          <h2 className="text-sm font-bold text-[#ffd400] uppercase tracking-widest mb-1">Snapshot order</h2>
          {order.reordered && (
            <p className="text-xs text-[#00ff9d]/80 leading-relaxed">
              The snapshots in this file were not in time order. They are shown oldest to newest by generated_at.
            </p>
          )}
          {order.repeated.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-[#00ff9d]/80 leading-relaxed">
              {order.repeated.map(item => (
                <li key={item.commit}>
                  Commit {shortCommit(item.commit)} appears {item.dropped.length + 1} times. The {order.allTimes ? 'newest copy' : 'last copy in the file'} counts;{' '}
                  {item.dropped.length} earlier {item.dropped.length === 1 ? 'copy is' : 'copies are'} left out of the charts, alerts and tables.
                  {item.different && ' The copies have different numbers.'}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <DataDetails source={source} history={history} />
      <NumberControls settings={numberSettings} onChange={changeNumberSettings} />

      <TelemetryGuide />

      <StatusCards
        latestSnapshot={snapshots[snapshots.length - 1]}
        regression={regression}
        offenders={offenders}
        onSelect={onSelect}
        functionCount={allFunctions.length}
        regressionDetail={regressionDetail}
        regressionLimitPct={thresholds.regressionLimitPct}
      />

      <TrendAlerts key={sourceKey} trends={trends} capRuleApplies={capRuleUsable} snapshotCount={snapshots.length} onSelect={onSelect} sourceKey={sourceKey} thresholds={thresholds} />

      <TopMovers snapshots={snapshots} onSelect={onSelect} />

      <FunctionChanges snapshots={snapshots} onSelect={onSelect} />

      <JumpLog snapshots={snapshots} limitPct={thresholds.regressionLimitPct} onOpen={openJump} />

      <CommitNotes commits={noteCommits} notes={notes} saved={notesSaved} onSetNote={setNote} onImport={importNotes} />
      {snapshots.length > 1 && <ReleaseSummary snapshots={snapshots} sourceKey={sourceKey} />}

      {/* Charts Section */}
      <div className="glass-panel overflow-hidden">
        <div className="p-6 border-b border-[#00ff9d]/20 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 bg-[#00ff9d]/5">
          <div>
            <h2 className="text-lg font-bold text-[#00ff9d] flex items-center gap-2 uppercase tracking-widest">
              <Zap className="w-5 h-5" />
              Resource use
            </h2>
            <p className="text-[#00ff9d]/60 text-xs mt-2 uppercase">
              {selectedFunction === 'all'
                ? `All functions together${excluded.size > 0 && !stacked ? ` (${allFunctions.length - excluded.size} of ${allFunctions.length} functions included)` : ''}`
                : selectedFunction === null
                  ? <>Comparing: <span className="normal-case">{selection.join(', ')}</span></>
                  : <>Function: <span className="normal-case">{selectedFunction}</span></>}
            </p>
            {droppedSelection.length > 0 && (
              <p role="status" className="text-[#ff0080] text-xs mt-2 uppercase">
                {droppedSelection.length === 1 ? `Function "${droppedSelection[0]}" is` : `Functions ${droppedSelection.map(n => `"${n}"`).join(', ')} are`} not present on {activeNetwork}; {selection.length === 0 ? 'showing all functions.' : 'left out of the comparison.'}
              </p>
            )}
            <a href={CHART_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="inline-block mt-2 text-xs text-[#00ff9d] underline hover:text-white">
              How to read these charts
            </a>
          </div>

          <div className="flex flex-wrap items-center gap-3">
          {networkGroups.length > 1 && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-3">
                <label htmlFor="network-select" className="text-xs text-[#00ff9d] font-bold uppercase tracking-widest">NETWORK:</label>
                <div className="relative w-full sm:w-72">
                  <select
                    id="network-select"
                    value={activeNetwork}
                    onChange={(e) => onSelectNetwork(e.target.value)}
                    className="glass-input text-[#00ff9d] text-xs block w-full p-2 pr-10 outline-none appearance-none cursor-pointer uppercase font-mono"
                  >
                    {networkGroups.map(g => {
                      const formatted = formatTime(g.lastGeneratedAt, timeSettings, now);
                      const lastTime = formatted.iso ? formatted.text : 'unknown';
                      const snapWord = g.count === 1 ? 'snapshot' : 'snapshots';
                      return (
                        <option key={g.network} value={g.network} className="bg-[#030303]">
                          {g.network} ({g.count} {snapWord}, last {lastTime})
                        </option>
                      );
                    })}
                  </select>
                  <ChevronDown className="w-4 h-4 text-[#00ff9d] absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
              {omittedCount > 0 && (
                <p className="text-[10px] text-[#00ff9d]/60 uppercase">
                  {omittedCount} {omittedCount === 1 ? 'snapshot' : 'snapshots'} on other networks hidden.
                </p>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={downloadCsv}
            className="glass-button px-3 py-2 text-xs whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00ff9d]"
            aria-label="Download CSV of the charted data"
          >
            Download CSV
          </button>
          <button
            type="button"
            onClick={() => openSnapshot(snapshots.length - 1)}
            className="glass-button px-3 py-2 flex items-center gap-2 text-xs whitespace-nowrap"
          >
            <ScanSearch className="w-4 h-4" /> Snapshot details
          </button>
          <FunctionPicker
            summaries={summaries}
            selection={selection}
            maxCompared={MAX_COMPARED}
            onToggle={toggleCompared}
            onSelectAll={showAllFunctions}
          />
          </div>
        </div>

        {allFunctions.length > 1 && (
          <fieldset className="px-6 py-4 border-b border-[#00ff9d]/20 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
            <legend className="sr-only">Compare functions</legend>
            <span aria-hidden="true" className="text-[#00ff9d] font-bold uppercase tracking-widest">Compare up to {MAX_COMPARED} functions:</span>
            {allFunctions.map(name => (
              <label key={name} className="flex items-center gap-2 text-[#00ff9d]/80 cursor-pointer">
                <input
                  type="checkbox"
                  className="accent-[#00ff9d]"
                  checked={selection.includes(name)}
                  disabled={!selection.includes(name) && selection.length >= MAX_COMPARED}
                  onChange={() => toggleCompared(name)}
                />
                {name}
              </label>
            ))}
          </fieldset>
        )}

        {selectedFunction === 'all' && (
          <div className="px-6 py-4 border-b border-[#00ff9d]/20 flex flex-wrap items-center gap-3 text-xs">
            <span data-print="hide" className="text-[#00ff9d] font-bold uppercase tracking-widest">VIEW:</span>
            <button type="button" aria-pressed={!byFunction} onClick={() => setByFunction(false)} className={`glass-button px-3 py-1 ${byFunction ? 'opacity-60' : ''}`}>Total</button>
            <button type="button" aria-pressed={byFunction} onClick={() => setByFunction(true)} className={`glass-button px-3 py-1 ${byFunction ? '' : 'opacity-60'}`}>By function</button>
            {byFunction && (
              <p role="note" aria-label="Stacked total" className="w-full text-[10px] text-[#00ff9d]/60 uppercase">
                Each bar adds up separate calls, one per function. It is not the cost of one transaction. A commit with any unknown value has no bar.
              </p>
            )}
          </div>
        )}

        {selectedFunction === 'all' && !byFunction && allFunctions.length > 1 && (
          <details className="px-6 py-4 border-b border-[#00ff9d]/20 text-xs">
            <summary className="cursor-pointer text-[#00ff9d] font-bold uppercase tracking-widest">
              Functions in the total ({allFunctions.length - excluded.size} of {allFunctions.length})
            </summary>
            <p className="mt-2 text-[10px] text-[#00ff9d]/60 uppercase">
              Untick a function to leave it out of the total in the charts. The cards, alerts and tables above and below use every function.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2" role="group" aria-label="Functions in the total">
              {allFunctions.map(name => (
                <label key={name} className="flex items-center gap-2 text-[#00ff9d]/80 cursor-pointer">
                  <input
                    type="checkbox"
                    className="accent-[#00ff9d]"
                    aria-label={`Include ${name} in the total`}
                    checked={!excluded.has(name)}
                    disabled={!excluded.has(name) && allFunctions.length - excluded.size <= 1}
                    onChange={() => toggleIncluded(name)}
                  />
                  {name}
                </label>
              ))}
              {excluded.size > 0 && (
                <button type="button" onClick={() => setLeftOut([])} className="glass-button px-3 py-1 text-xs uppercase">Include all</button>
              )}
            </div>
          </details>
        )}

        {stacked ? (
          <p className="px-6 pt-6 text-[10px] text-[#00ff9d]/60 uppercase">
            The by-function view shows absolute values only{timeAxis ? ', and always by commit' : ''}.
          </p>
        ) : (
          <>
            <div data-print="hide" className="px-6 pt-6 flex flex-wrap items-center gap-3" role="group" aria-label="Chart values">
              <span className="text-xs text-[#00ff9d] font-bold uppercase tracking-widest">VALUES:</span>
              {[{ value: false, label: 'Absolute' }, { value: true, label: '% change' }].map(option => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={relative === option.value}
                  onClick={() => onRelativeChange(option.value)}
                  className={`glass-button px-3 py-2 text-xs uppercase ${relative === option.value ? 'bg-[#00ff9d]/20 underline' : 'opacity-70'}`}
                >
                  {option.label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={markers}
                onClick={() => onMarkersChange(!markers)}
                className={`glass-button px-3 py-2 text-xs uppercase ${markers ? 'bg-[#00ff9d]/20 underline' : 'opacity-70'}`}
              >
                Regression markers
              </button>
              {!relative && (
                <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
                  <span className="text-xs text-[#00ff9d] font-bold uppercase tracking-widest">Vertical axis, all charts:</span>
                  <AxisModeSwitch label="Vertical axis for all charts" value={sharedAxisMode} onChange={mode => onAxisModesChange(ALL_CHART_IDS, mode)} />
                </div>
              )}
            </div>
            <div className="px-6 pt-4 flex items-center gap-3" role="group" aria-label="Horizontal axis">
              <span className="text-xs text-[#00ff9d] font-bold uppercase tracking-widest">AXIS:</span>
              {[{ value: false, label: 'Commits' }, { value: true, label: 'Time' }].map(option => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={timeAxis === option.value}
                  onClick={() => onTimeAxisChange(option.value)}
                  className={`glass-button px-3 py-2 text-xs uppercase ${timeAxis === option.value ? 'bg-[#00ff9d]/20 underline' : 'opacity-70'}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {timeAxis && timed.skipped > 0 && (
              <p role="note" aria-label="Snapshots left out" className="px-6 pt-2 text-[10px] text-[#ff0080] uppercase">
                {timed.snapshots.length === 0
                  ? visibleSnapshots.length === 1
                    ? 'The visible snapshot has no valid time, so the charts stay on commits.'
                    : `None of the ${visibleSnapshots.length} visible snapshots have a valid time, so the charts stay on commits.`
                  : `${timed.skipped} of ${visibleSnapshots.length} visible snapshots ${timed.skipped === 1 ? 'has' : 'have'} no valid time and ${timed.skipped === 1 ? 'is' : 'are'} left out of the time axis.`}
              </p>
            )}
            {relative && (
              <p className="px-6 pt-2 text-[10px] text-[#00ff9d]/60 uppercase">
                Percent change since the first visible snapshot. A series that is unknown or 0 there starts from its first known non-zero value.
              </p>
            )}
          </>
        )}

        {snapshots.length > 1 && <HistoryRange data={panorama} range={visibleRange} onChange={onRangeChange} />}

        <DownloadHistory history={history} source={source} selection={{ functions: selection, ...visibleRange }} />

        <div ref={chartsRef} tabIndex={-1} role="group" aria-label="Charts" className="outline-none">
        <p className="px-6 pt-4 text-[10px] text-[#00ff9d]/50 uppercase">
          Point at a commit to see it on every chart. Select it to keep it marked and open its details.
        </p>
        {selectedFunction === null ? (
          comparison.map(c => (
            <ErrorBoundary key={c.key} level="section" sectionName={`${c.title} chart`} resetKey={history}>
              <MetricChart title={c.title} unit={c.unit} data={c.data} series={c.series} bases={c.bases} fitAxis={zoomed} pinnedIndex={chartPinned} onHover={hoverChart} onPin={pinChart} chartId={c.key} mode={axisModes[c.key]} onModeChange={changeAxisMode} markers={markers} regressionLimitPct={thresholds.regressionLimitPct} times={chartTimes} commitNotes={notes} />
            </ErrorBoundary>
          ))
        ) : stacked ? (
          COMPARE_METRICS.map(m => (
            <ErrorBoundary key={m.key} level="section" sectionName={`${m.title} chart`} resetKey={history}>
              <StackedChart title={m.title} unit={m.unit} metric={m.key} snapshots={visibleSnapshots} pinnedIndex={chartPinned} onHover={hoverChart} onPin={pinChart} />
            </ErrorBoundary>
          ))
        ) : (
          <>
            <ErrorBoundary level="section" sectionName="CPU instructions chart" resetKey={history}>
            <MetricChart
              title="CPU instructions"
              unit="instructions"
              data={shownData}
              series={CPU_SERIES}
              bases={bases}
              fitAxis={zoomed}
              commitNotes={notes}
              times={chartTimes}
              markers={markers}
              sum={selectedFunction === 'all'}
              pinnedIndex={chartPinned}
              onHover={hoverChart}
              onPin={pinChart}
              chartId="cpu_instructions"
              mode={axisModes.cpu_instructions}
              onModeChange={changeAxisMode}
              regressionLimitPct={thresholds.regressionLimitPct}
            />
            </ErrorBoundary>
            <ErrorBoundary level="section" sectionName="Ledger bytes chart" resetKey={history}>
            <MetricChart
              title="Ledger bytes"
              unit="bytes"
              data={shownData}
              series={BYTES_SERIES}
              bases={bases}
              fitAxis={zoomed}
              commitNotes={notes}
              times={chartTimes}
              markers={markers}
              sum={selectedFunction === 'all'}
              pinnedIndex={chartPinned}
              onHover={hoverChart}
              onPin={pinChart}
              chartId="bytes"
              mode={axisModes.bytes}
              onModeChange={changeAxisMode}
              regressionLimitPct={thresholds.regressionLimitPct}
            />
            </ErrorBoundary>
            <ErrorBoundary level="section" sectionName="Footprint entries chart" resetKey={history}>
            <MetricChart
              title="Footprint entries"
              unit="entries"
              data={shownData}
              series={ENTRIES_SERIES}
              bases={bases}
              fitAxis={zoomed}
              commitNotes={notes}
              times={chartTimes}
              markers={markers}
              sum={selectedFunction === 'all'}
              pinnedIndex={chartPinned}
              onHover={hoverChart}
              onPin={pinChart}
              chartId="entries"
              mode={axisModes.entries}
              onModeChange={changeAxisMode}
              regressionLimitPct={thresholds.regressionLimitPct}
            />
            </ErrorBoundary>
          </>
        )}
        {memoryChart && !stacked && (
          <ErrorBoundary level="section" sectionName="Memory chart" resetKey={history}>
            <p className="px-6 pt-6 text-[10px] text-[#00ff9d]/60" role="note" aria-label="About memory">{MEMORY_NOTE}</p>
            <MetricChart
              title="Memory"
              unit="bytes"
              data={memoryChart.data}
              series={memoryChart.series}
              bases={memoryChart.bases}
              fitAxis={zoomed}
              pinnedIndex={chartPinned}
              onHover={hoverChart}
              onPin={pinChart}
              chartId="memory"
              times={chartTimes}
              mode={axisModes.memory}
              onModeChange={changeAxisMode}
            />
          </ErrorBoundary>
        )}
        </div>
        <p role="status" aria-label="Selected commit" className="sr-only">
          {pinnedPoint ? announcement(pinnedPoint) : pinnedDetail ? `Commit ${pinnedDetail.commit.substring(0, 7) || 'not recorded'} selected.` : ''}
        </p>
        {pinnedDetail && pinnedIndex !== null && (
          <SnapshotDetails
            detail={pinnedDetail}
            index={pinnedIndex}
            count={snapshots.length}
            onMove={openSnapshot}
            onClose={closeSnapshot}
          />
        )}
        <ChangeControls mode={changeMode} onModeChange={setChangeMode} base={changeBase} onBaseChange={setChangeBase} commits={baseCommits} />
        <ErrorBoundary
          level="section"
          sectionName={selectedFunction === 'all' ? 'Functions table' : 'Function history tables'}
          resetKey={tableResetKey}
        >
          {selectedFunction === 'all' ? (
            <FunctionsTable summaries={summaries} onSelect={onSelect} sourceKey={sourceKey} repo={repo} context={exportContext} showMemory={showMemory} mode={changeMode} />
          ) : (
            selectedHistories.map(h => (
              <FunctionHistoryTable
                key={h.name}
                name={h.name}
                rows={h.rows}
                onBack={showAllFunctions}
                highlightedIndex={pinnedIndex ?? hoveredIndex}
                pinnedIndex={pinnedIndex}
                onOpen={openSnapshot}
                context={exportContext}
                repo={repo}
                showMemory={showMemory}
                mode={changeMode}
                commitNotes={notes}
              />
            ))
          )}
        </ErrorBoundary>
        {selectedFunction === 'all' && snapshots.length > 1 && (
          <ErrorBoundary level="section" sectionName="Heat map" resetKey={history}>
            <HeatMap
              snapshots={snapshots}
              names={functionNames}
              startIndex={visibleRange.startIndex}
              endIndex={visibleRange.endIndex}
              onSelect={onSelect}
              regressionLimitPct={thresholds.regressionLimitPct}
            />
          </ErrorBoundary>
        )}
      </div>
    </div>
    </NumberSettingsContext.Provider>
  );
}

function Dashboard() {
  const { source, state, refresh, load, cancel } = useHistory();
  // Kept here, so the selection survives loading another source.
  const [selection, setSelection] = useState<string[]>([]);
  // The section the charts show and the history it was chosen on. Any other history, from another
  // source or a refresh that brought new data, is shown whole.
  const [range, setRange] = useState<{ history: SnapshotHistory; section: IndexRange | null } | null>(null);
  // Kept across functions and sources.
  const [relative, setRelative] = useState(false);
  const [timeAxis, setTimeAxis] = useState(false);
  const [markers, setMarkers] = useState(true);
  // Alert limits, kept in this browser (#117).
  const [thresholds, setThresholds] = useState<Thresholds>(() => loadThresholds());
  const changeThresholds = useCallback((next: Thresholds) => {
    setThresholds(next);
    saveThresholds(next);
  }, []);
  // Local time or UTC, readable or sortable: kept in this browser.
  const [timeSettings, setTimeSettings] = useState<TimeSettings>(() => loadTimeSettings());
  // Built on the latest choice, so two quick clicks both count.
  const changeTimeSettings = useCallback((change: Partial<TimeSettings>) => {
    setTimeSettings(current => {
      const next = { ...current, ...change };
      saveTimeSettings(next);
      return next;
    });
  }, []);

  const [axisModes, setAxisModes] = useState<AxisModes>(loadAxisModes);
  const changeAxisModes = useCallback((chartIds: string[], mode: AxisMode) => {
    setAxisModes(current => {
      const next = { ...current, ...Object.fromEntries(chartIds.map(id => [id, mode])) };
      saveAxisModes(next);
      return next;
    });
  }, []);

  // Kept while reloading the same source; reset when opening another source.
  const [selectedNetwork, setSelectedNetwork] = useState<string | null>(null);

  const history = state.status === 'ready' ? state.history : null;
  const changeRange = useCallback(
    (section: IndexRange | null) => { if (history) setRange({ history, section }); },
    [history]
  );
  // Another source shows the whole history and its newest network; reloading the same source keeps
  // the range until new data arrives (the range belongs to the history it was chosen on).
  const applySource = useCallback((next: string) => {
    if (next !== source) {
      setRange(null);
      setSelectedNetwork(null);
    }
    load(next);
  }, [source, load]);

  // Sources that loaded, kept in this browser only. A source is remembered once it loads.
  const [recentSources, setRecentSources] = useState<string[]>(() => loadRecentSources());
  const loaded = state.status === 'ready' || state.status === 'empty';
  const [rememberedSource, setRememberedSource] = useState('');
  if (source && loaded && rememberedSource !== source) {
    setRememberedSource(source);
    setRecentSources(current => rememberRecentSource(source, current));
  }
  const removeRecent = useCallback((url: string) => setRecentSources(current => forgetRecentSource(url, current)), []);

  // Keyboard shortcuts (#171), on unless turned off in the help window.
  const [shortcutsEnabled, setShortcutsEnabled] = useState(loadShortcutsEnabled);
  const [helpOpen, setHelpOpen] = useState(false);
  const changeShortcutsEnabled = useCallback((enabled: boolean) => {
    setShortcutsEnabled(enabled);
    saveShortcutsEnabled(enabled);
  }, []);
  // The functions in the order the Functions table lists them.
  const functionNames = useMemo(
    () => (state.status === 'ready' ? functionSummaries(state.history.snapshots).map(s => s.name) : []),
    [state]
  );
  const onShortcut = useCallback((action: ShortcutAction) => {
    switch (action) {
      case 'source': document.getElementById('data-source-url')?.focus(); break;
      case 'search': document.getElementById('function-picker')?.focus(); break;
      case 'next':
      case 'previous': {
        const next = stepFunction(functionNames, selection, action === 'next' ? 1 : -1);
        if (next !== null) setSelection([next]);
        break;
      }
      case 'all': setSelection([]); break;
      case 'help': setHelpOpen(true); break;
    }
  }, [functionNames, selection]);
  useShortcuts(shortcutsEnabled && !helpOpen, onShortcut);
  const clearRecent = useCallback(() => setRecentSources(clearRecentSources()), []);

  // The tab's title and icon follow the source, the selection and the regression state, as the
  // regression card reads it.
  const pageState = useMemo((): PageState => {
    switch (state.status) {
      case 'ready': {
        // The snapshots the card reads: with two or more recorded networks, only the chosen one's (#212).
        const all = state.history.snapshots;
        const recorded = all.filter(sn => sn.network);
        const groups = summarizeNetworks(recorded);
        const active = selectedNetwork !== null && groups.some(g => g.network === selectedNetwork)
          ? selectedNetwork
          : snapshotNetwork(recorded[recorded.length - 1] ?? all[all.length - 1]);
        const snapshots = groups.length > 1 ? all.filter(sn => sn.network === active) : all;
        if (snapshots.length < 2) return 'one-snapshot';
        return detectRegressions(snapshots, thresholds.regressionLimitPct).hasRegression ? 'regression' : 'clear';
      }
      case 'empty': return 'empty';
      case 'rate-limited': return 'rate-limited';
      case 'failed': return 'failed';
      case 'loading': return 'loading';
    }
  }, [state, selectedNetwork, thresholds.regressionLimitPct]);
  usePageTitle(pageState, source, selection, refresh?.status === 'refreshing');

  const content = (current: HistoryState) => {
    switch (current.status) {
      // Keyed by source, so the Cancel button waits again for every new load.
      case 'loading': return <LoadingScreen key={source} onCancel={cancel} />;
      case 'rate-limited': return <RateLimitedScreen error={current.error} />;
      case 'failed': return <ErrorScreen error={current.error} />;
      case 'empty': return <EmptyScreen />;
      case 'ready': return (
        <HistoryView
          history={current.history}
          fetchInfo={current.fetchInfo}
          source={source}
          selection={selection}
          onSelectionChange={setSelection}
          sourceKey={source || 'sample-data'}
          range={range?.history === current.history ? range.section : null}
          onRangeChange={changeRange}
          relative={relative}
          onRelativeChange={setRelative}
          timeAxis={timeAxis}
          onTimeAxisChange={setTimeAxis}
          markers={markers}
          onMarkersChange={setMarkers}
          axisModes={axisModes}
          onAxisModesChange={changeAxisModes}
          selectedNetwork={selectedNetwork}
          onSelectNetwork={setSelectedNetwork}
          thresholds={thresholds}
        />
      );
    }
  };

  return (
    <div className="min-h-screen p-4 md:p-8 relative z-10 selection:bg-[#00ff9d] selection:text-black">
      <Header onApplySource={applySource} recentSources={recentSources} onRemoveRecent={removeRecent} onClearRecent={clearRecent} onShowShortcuts={() => setHelpOpen(true)} refreshing={refresh?.status === 'refreshing'} />
      {helpOpen && <ShortcutsHelp enabled={shortcutsEnabled} onEnabledChange={changeShortcutsEnabled} onClose={() => setHelpOpen(false)} />}

      <TimeSettingsContext.Provider value={timeSettings}>
        <main className="max-w-7xl mx-auto space-y-8 relative z-10 font-mono">
          <TimeControls settings={timeSettings} onChange={changeTimeSettings} />
          <ThresholdSettings thresholds={thresholds} onChange={changeThresholds} />
          {refresh?.status === 'failed' && <RefreshFailed refresh={refresh} />}
          {content(state)}
          {/* Its own source, state and error boundary, so a failure on one side leaves the other alone. */}
          <ErrorBoundary level="section" sectionName="Project comparison">
            <CompareProjects source={source} state={state} />
          </ErrorBoundary>
        </main>
      </TimeSettingsContext.Provider>
    </div>
  );
}

export default Dashboard;
