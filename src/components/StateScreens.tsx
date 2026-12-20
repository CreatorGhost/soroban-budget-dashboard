import { useEffect, useState } from 'react';
import { AlertTriangle, Clock, RefreshCw, Settings, X } from 'lucide-react';
import type { RateLimitError } from '../api';
import { Time } from './Time';

// How long a load runs before the reader is offered a Cancel button (#109). Most loads end well
// before this, so the button does not flash up for them.
export const CANCEL_AFTER_MS = 5_000;

// With onCancel, a slow load gets a Cancel button after CANCEL_AFTER_MS.
export function LoadingScreen({ onCancel }: { onCancel?: () => void } = {}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!onCancel) return;
    const timer = setTimeout(() => setSlow(true), CANCEL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [onCancel]);

  return (
    <div className="glass-panel flex flex-col items-center justify-center h-80 text-[#00ff9d]">
      <RefreshCw className="w-10 h-10 animate-spin mb-6 text-[#00ff9d]" />
      <p className="text-sm tracking-widest uppercase animate-pulse">Loading the data...</p>
      {onCancel && slow && (
        <div className="mt-6 flex flex-col items-center gap-3">
          <p className="text-xs text-[#00ff9d]/70">This is taking a while. The source may be slow or not answering.</p>
          <button type="button" onClick={onCancel} className="glass-button px-4 py-2 text-xs uppercase flex items-center gap-2">
            <X className="w-4 h-4" aria-hidden="true" />
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

export function RateLimitedScreen({ error }: { error: RateLimitError }) {
  return (
    <div className="glass-panel p-12 text-center text-[#00ff9d]">
      <Clock className="w-12 h-12 mx-auto mb-4 opacity-60" />
      <h2 className="text-xl font-bold mb-2 tracking-widest uppercase">Too many requests</h2>
      <p className="text-sm text-[#00ff9d]/80">{error.message}</p>
      <p className="text-sm text-[#00ff9d]/80 mt-2">
        {error.retryAt ? <>Try again after <Time value={error.retryAt} />.</> : 'Try again later.'}
      </p>
    </div>
  );
}

export function ErrorScreen({ error }: { error: Error }) {
  return (
    <div className="bg-[#ff0080]/10 border border-[#ff0080] p-8 text-center text-[#ff0080] backdrop-blur-xl shadow-[0_0_30px_rgba(255,0,128,0.2)]">
      <AlertTriangle className="w-12 h-12 mx-auto mb-4 text-[#ff0080] animate-pulse" />
      <h2 className="text-xl font-bold mb-2 tracking-widest uppercase">The data could not be loaded</h2>
      <p className="text-[#ff0080]/80 text-sm">{error.message}</p>
    </div>
  );
}

export function EmptyScreen() {
  return (
    <div className="glass-panel p-12 text-center text-[#00ff9d]/50">
      <Settings className="w-12 h-12 mx-auto mb-4 opacity-40" />
      <h2 className="text-xl font-bold text-[#00ff9d] mb-2 tracking-widest uppercase">No snapshots</h2>
      <p className="text-sm">This data source has no snapshots to show. Check the address above.</p>
    </div>
  );
}
