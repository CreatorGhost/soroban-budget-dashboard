import { useEffect, useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fetchSnapshotHistory } from '../api';
import type { Snapshot, SnapshotHistory } from '../api';
import { METRIC_KEYS, METRIC_LABELS, summarizeNetworks, toChartPoints } from '../metrics';
import type { MetricKey } from '../metrics';
import { METRIC_UNITS, exactNumber, shortNumber } from '../numbers';

// The read-only chart page (#196). Everything comes from the address:
//   /embed.html?source=<history URL>&function=<name>[&metric=<metric>]
// It has no controls, and only this page may be framed (see vercel.json).

interface EmbedParams {
  source: string | null;
  functionName: string | null;
  metric: MetricKey;
  error: string | null;
}

export function parseEmbedSearch(search: string): EmbedParams {
  const params = new URLSearchParams(search);
  const source = params.get('source')?.trim() || null;
  const functionName = params.get('function')?.trim() || null;
  const requested = params.get('metric') ?? 'cpu_instructions';
  const metric = METRIC_KEYS.find(key => key === requested) ?? null;
  if (!source || !functionName) {
    return {
      source,
      functionName,
      metric: metric ?? 'cpu_instructions',
      error: 'Add source and function to the address: embed.html?source=<history URL>&function=<name>.',
    };
  }
  if (!metric) {
    return {
      source,
      functionName,
      metric: 'cpu_instructions',
      error: `Unknown metric "${requested}". Use ${METRIC_KEYS.join(', ')}.`,
    };
  }
  return { source, functionName, metric, error: null };
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; history: SnapshotHistory }
  | { status: 'failed'; message: string };

// The snapshots of one network, so values from different networks are never drawn together.
function sameNetworkSnapshots(history: SnapshotHistory): Snapshot[] {
  const recorded = history.snapshots.filter(snapshot => snapshot.network);
  const groups = summarizeNetworks(recorded);
  if (groups.length <= 1) return history.snapshots;
  const network = groups[groups.length - 1].network;
  return history.snapshots.filter(snapshot => snapshot.network === network);
}

const NUMBER_SETTINGS = { compact: true, kib: false, locale: 'en-US' };

export default function Embed({ search = window.location.search }: { search?: string }) {
  const params = useMemo(() => parseEmbedSearch(search), [search]);
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  useEffect(() => {
    if (params.error || !params.source) return;
    // Cancelled when the source changes or the embed goes away (#109); a cancelled load shows nothing.
    const controller = new AbortController();
    setState({ status: 'loading' });
    fetchSnapshotHistory(params.source, { signal: controller.signal }).then(
      history => { if (!controller.signal.aborted) setState({ status: 'ready', history }); },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'failed', message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => controller.abort();
  }, [params]);

  const chart = useMemo(() => {
    if (state.status !== 'ready' || !params.functionName || !params.metric) return null;
    const snapshots = sameNetworkSnapshots(state.history);
    if (snapshots.length === 0) return { problem: 'This history has no snapshots.' };
    if (!snapshots.some(snapshot => snapshot.functions.some(fn => fn.name === params.functionName))) {
      return { problem: `Function "${params.functionName}" is not in this history.` };
    }
    const points = toChartPoints(snapshots, params.functionName);
    const data = points.map(point => ({ commit: point.commit, value: point[params.metric as MetricKey] }));
    if (!data.some(point => typeof point.value === 'number')) {
      return { problem: `No measurements of ${params.functionName} for ${METRIC_LABELS[params.metric]}.` };
    }
    const known = data.filter(point => typeof point.value === 'number');
    return {
      data,
      first: known[0],
      last: known[known.length - 1],
    };
  }, [state, params]);

  const metric = params.metric ?? 'cpu_instructions';
  const unit = METRIC_UNITS[metric];
  const heading = params.functionName ? `${params.functionName} · ${METRIC_LABELS[metric]}` : 'Budget Gate chart';

  return (
    <main className="min-h-screen bg-[#030303] text-[#00ff9d] font-mono p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h1 className="text-sm font-bold uppercase tracking-widest break-words">{heading}</h1>
        <a href="/" target="_top" className="text-xs underline text-[#00ff9d]/80 hover:text-[#00ff9d]">
          Open the full dashboard
        </a>
      </header>
      {params.error ? (
        <p role="alert" className="text-xs text-[#ff0080]">{params.error}</p>
      ) : state.status === 'loading' ? (
        <p className="text-xs uppercase tracking-widest">Loading the data...</p>
      ) : state.status === 'failed' ? (
        <div role="alert" className="text-xs text-[#ff0080]">
          <p className="font-bold uppercase mb-1">The data could not be loaded</p>
          <p>{state.message}</p>
        </div>
      ) : chart === null ? null : 'problem' in chart ? (
        <p role="note" className="text-xs text-[#ff0080]">{chart.problem}</p>
      ) : (
        <>
          <div className="h-[280px] w-full" role="img" aria-label={`${heading} over ${chart.data.length} snapshots`}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chart.data} margin={{ top: 10, right: 20, left: 8, bottom: 8 }}>
                <CartesianGrid strokeDasharray="2 2" stroke="rgba(0,255,157,0.1)" vertical={false} />
                <XAxis
                  dataKey="commit"
                  stroke="#00ff9d"
                  tick={{ fill: '#00ff9d', fontSize: 10, fontFamily: 'monospace' }}
                  tickMargin={10}
                  axisLine={{ stroke: '#00ff9d', strokeOpacity: 0.3 }}
                  tickLine={false}
                />
                <YAxis
                  stroke="#00ff9d"
                  tick={{ fill: '#00ff9d', fontSize: 10, fontFamily: 'monospace' }}
                  tickFormatter={(value: number) => shortNumber(value, unit, NUMBER_SETTINGS)}
                  axisLine={{ stroke: '#00ff9d', strokeOpacity: 0.3 }}
                  tickLine={false}
                  tickMargin={10}
                  domain={['auto', 'auto']}
                  label={{ value: unit, angle: -90, position: 'insideLeft', fill: '#00ff9d', fontSize: 10, fontFamily: 'monospace' }}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'rgba(3, 3, 3, 0.9)',
                    border: '1px solid #00ff9d',
                    borderRadius: '0px',
                    padding: '10px',
                    fontFamily: 'monospace',
                  }}
                  itemStyle={{ color: '#ffffff', fontSize: '12px' }}
                  labelStyle={{ color: '#00ff9d', fontWeight: 'bold', fontSize: '12px' }}
                  formatter={(value) => exactNumber(Number(value), unit, NUMBER_SETTINGS.locale)}
                  isAnimationActive={false}
                />
                <Line
                  type="step"
                  dataKey="value"
                  name={METRIC_LABELS[metric]}
                  stroke="#00ff9d"
                  strokeWidth={2}
                  dot={{ r: 3, fill: '#00ff9d' }}
                  activeDot={{ r: 5, fill: '#00ff9d' }}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <p className="sr-only">
            {params.functionName}: {exactNumber(chart.first.value as number, unit, NUMBER_SETTINGS.locale)} at {chart.first.commit},{' '}
            {exactNumber(chart.last.value as number, unit, NUMBER_SETTINGS.locale)} at {chart.last.commit}.
          </p>
        </>
      )}
    </main>
  );
}
