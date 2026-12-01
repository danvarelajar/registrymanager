import { useEffect, useState } from 'react';
import { cancelPush, type PushStatus } from '../api';

function basename(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

export function PushProgress({
  status,
  onClose,
  onMinimize,
  onOpenLogs,
}: {
  status: PushStatus | null;
  onClose: () => void;
  onMinimize: () => void;
  onOpenLogs: () => void;
}) {
  const p = status?.progress;
  const isError = p?.stage === 'error';
  const isCancelled = p?.stage === 'cancelled';
  const isCancelling = p?.stage === 'cancelling';
  const queueTotal = p?.queueTotal ?? 1;
  const queueIndex = p?.queueIndex ?? 0;
  const isQueue = queueTotal > 1;
  const isPushing = status?.status === 'pushing';
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  useEffect(() => {
    if (!isPushing) setCancelling(false);
  }, [isPushing]);

  const imageProgress = Math.min(Math.max(p?.progress ?? 0, 0), 100);
  // Overall progress: for queue, blend queue position with per-image progress
  const overallProgress = isQueue
    ? (queueIndex / queueTotal) * 100 + imageProgress / queueTotal
    : imageProgress;
  const stopping = isCancelling || cancelling;
  const busy = isPushing && (stopping || Boolean(p?.indeterminate));

  const title = isError
    ? 'Push failed'
    : isCancelled
      ? 'Push cancelled'
      : isCancelling || cancelling
        ? 'Cancelling push'
        : 'Pushing image' + (isQueue ? 's' : '');

  const handleCancel = async () => {
    if (!isPushing || cancelling || isCancelling) return;
    setCancelError(null);
    setCancelling(true);
    try {
      await cancelPush();
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : 'Cancel failed');
      setCancelling(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-950/80 backdrop-blur-sm">
      <div className="w-full max-w-lg rounded-2xl border border-surface-800 bg-surface-900 p-6 shadow-2xl">
        <h3 className="text-lg font-semibold text-white">{title}</h3>
        {isQueue && !isCancelled && (
          <p className="mt-1 text-sm text-surface-400">
            Image {queueIndex + 1} of {queueTotal}
          </p>
        )}
        {status?.current && isPushing && (
          <p className="mt-1 truncate font-mono text-sm text-surface-500" title={status.current}>
            {basename(status.current)}
          </p>
        )}
        {p && !isCancelled && (
          <div className="mt-4">
            <div className="mb-2 flex justify-between gap-3 text-sm">
              <span className="text-surface-400">{isError ? 'Failed' : p.message}</span>
              {formatElapsed(p.elapsed) && (
                <span className="shrink-0 font-mono text-surface-500">{formatElapsed(p.elapsed)}</span>
              )}
            </div>
            {!isError && (
              <>
                <ProgressBar
                  label={isQueue ? 'Current image' : 'Push progress'}
                  value={imageProgress}
                  stopping={stopping}
                  busy={busy}
                />
                <div className="mt-2 flex justify-between gap-3 font-mono text-xs text-slate-400">
                  <span>{p.bytes ? formatTransfer(p.bytes) : ''}</span>
                  <span className="shrink-0">{Math.floor(imageProgress)}%</span>
                </div>
              </>
            )}
            {isQueue && !isError && (
              <div className="mt-4">
                <div className="mb-2 flex justify-between text-sm text-slate-400">
                  <span>All images</span>
                  <span className="font-mono text-xs">{Math.floor(overallProgress)}%</span>
                </div>
                <ProgressBar label="All images" value={overallProgress} stopping={stopping} busy={false} />
              </div>
            )}
          </div>
        )}
        {isQueue && status?.queue && status.queue.length > 0 && isPushing && (
          <div className="mt-4 max-h-32 overflow-y-auto rounded-lg border border-surface-800 bg-surface-950 p-2">
            <p className="mb-2 text-xs font-medium uppercase tracking-wider text-surface-500">
              Queue
            </p>
            <ul className="space-y-1 text-sm">
              {status.queue.map((item, i) => {
                const filename = basename(item.filePath);
                const isCurrent = i === queueIndex && status.status === 'pushing';
                const isDone = i < queueIndex;
                return (
                  <li
                    key={`${item.filePath}-${i}`}
                    className={`flex items-center gap-2 truncate ${
                      isCurrent ? 'text-accent-400' : isDone ? 'text-surface-500' : 'text-surface-400'
                    }`}
                  >
                    <span className="w-5 shrink-0">
                      {isDone ? '✓' : isCurrent ? '→' : '—'}
                    </span>
                    <span className="truncate font-mono">{filename}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {isError && <p className="mt-3 break-words text-sm text-red-400">{p?.message}</p>}
        {isError && p?.hint && <p className="mt-2 text-sm text-amber-200">{p.hint}</p>}
        {isError && isQueue && (
          <p className="mt-2 text-sm text-slate-400">
            Stopped at image {queueIndex + 1} of {queueTotal}; the remaining images were not pushed.
          </p>
        )}
        {isCancelled && (
          <p className="mt-3 text-sm text-amber-300">
            Push stopped. Images already uploaded stay in the registry; local Docker images were cleaned up.
          </p>
        )}
        {cancelError && <p className="mt-3 text-sm text-red-400">{cancelError}</p>}
        <div className="mt-6 flex justify-end gap-2">
          {isPushing && (
            <>
              <button
                onClick={handleCancel}
                disabled={cancelling || isCancelling}
                className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-50"
              >
                {cancelling || isCancelling ? 'Cancelling…' : 'Cancel'}
              </button>
              <button
                onClick={onMinimize}
                className="rounded-lg bg-surface-700 px-4 py-2 text-sm font-medium text-surface-200 hover:bg-surface-600"
              >
                Minimize
              </button>
            </>
          )}
          {(isError || isCancelled) && (
            <button
              onClick={onOpenLogs}
              className="rounded-lg bg-surface-800 px-4 py-2 text-sm font-medium text-surface-200 hover:bg-slate-700"
            >
              View logs
            </button>
          )}
          {!isPushing && (
            <button
              onClick={onClose}
              className="rounded-lg bg-surface-800 px-4 py-2 text-sm font-medium text-surface-200 hover:bg-surface-700"
            >
              Close
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ProgressBar({
  label,
  value,
  stopping,
  busy,
}: {
  label: string;
  value: number;
  stopping: boolean;
  busy: boolean;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.floor(value)}
      className="h-2 overflow-hidden rounded-full bg-surface-800"
    >
      <div
        className={`h-full transition-all duration-300 ${stopping ? 'bg-amber-500' : 'bg-accent-500'} ${
          busy ? 'animate-pulse' : ''
        }`}
        style={{ width: `${value}%` }}
      />
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.round(bytes / 1e3)} KB`;
}

function formatTransfer({ current, total, perSecond }: { current: number; total: number; perSecond?: number }): string {
  const speed = perSecond ? ` · ${formatBytes(perSecond)}/s` : '';
  return `${formatBytes(current)} of ${formatBytes(total)}${speed}`;
}

function formatElapsed(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}
