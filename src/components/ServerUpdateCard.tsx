import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, DownloadCloud, Terminal, CheckCircle2, AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

interface UpdateStatus {
  supported: boolean;
  scriptExists: boolean;
  isGitRepo: boolean;
  platform: string;
  branch: string;
  currentCommit: string | null;
  commitsBehind: number | null;
  latestCommit: string | null;
  latestMessage: string | null;
  checkError: string | null;
  lastLog: string;
}

const TOTAL_SECONDS = 120;

export default function ServerUpdateCard() {
  const { token, user } = useAuth();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [error, setError] = useState('');

  // Live update overlay state
  const [updating, setUpdating] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(TOTAL_SECONDS);
  const [phase, setPhase] = useState('Triggering ./scripts/update.sh…');
  const [sawOffline, setSawOffline] = useState(false);
  const [done, setDone] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const sawOfflineRef = useRef(false);
  const initialCommitRef = useRef<string | null>(null);

  const loadStatus = async (checkRemote = false) => {
    if (!token || !user?.isAdmin) return;
    setChecking(true);
    setError('');
    try {
      const res = await fetch(`/api/admin/server-update/status${checkRemote ? '?check=1' : ''}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || 'Could not load server update status');
      const data = (await res.json()) as UpdateStatus;
      setStatus(data);
    } catch (e: any) {
      setError(e?.message || 'Failed to check server status');
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void loadStatus(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, user?.isAdmin]);

  // Countdown + /api/info health polling while updating
  useEffect(() => {
    if (!updating || done || timedOut) return;

    const startedAt = Date.now();
    const tick = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      const rem = Math.max(0, TOTAL_SECONDS - elapsed);
      setSecondsLeft(rem);
      if (elapsed < 15) setPhase('Stopping service, creating zip backup & pulling latest commits…');
      else if (elapsed < 55) setPhase('Installing dependencies & compiling GlassExpense bundle…');
      else if (elapsed < 90) setPhase('Restarting systemd service & waiting for server…');
      else setPhase('Waiting for GlassExpense to finish booting…');
      if (rem === 0) {
        setTimedOut(true);
      }
    }, 1000);

    const poll = window.setInterval(async () => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsed < 10) return; // Grace period before update.sh stops the old service
      try {
        const resp = await fetch(`/api/info?_t=${Date.now()}`, { cache: 'no-store' });
        if (resp.ok) {
          const info = await resp.json().catch(() => ({}));
          const commitChanged = Boolean(info?.commit && initialCommitRef.current && info.commit !== initialCommitRef.current);
          if (sawOfflineRef.current || commitChanged || elapsed >= 25) {
            setDone(true);
            setPhase('Server is back online! Refreshing…');
            window.setTimeout(() => window.location.reload(), 1500);
          }
        } else {
          sawOfflineRef.current = true;
          setSawOffline(true);
        }
      } catch {
        sawOfflineRef.current = true;
        setSawOffline(true);
      }
    }, 3000);

    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [updating, done, timedOut]);

  if (!user?.isAdmin) return null;

  const triggerUpdate = async () => {
    if (!window.confirm('Run ./scripts/update.sh on the server now? GlassExpense will back up, pull main, rebuild, and restart (~1–2 minutes downtime).')) {
      return;
    }
    setError('');
    try {
      const res = await fetch('/api/admin/server-update/run', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to trigger update');
      initialCommitRef.current = data.currentCommit || status?.currentCommit || null;
      sawOfflineRef.current = false;
      setSawOffline(false);
      setDone(false);
      setTimedOut(false);
      setSecondsLeft(TOTAL_SECONDS);
      setPhase('Update started via systemd-run…');
      setUpdating(true);
    } catch (e: any) {
      setError(e?.message || 'Could not start server update');
    }
  };

  const pct = Math.min(100, Math.round(((TOTAL_SECONDS - secondsLeft) / TOTAL_SECONDS) * 100));

  return (
    <>
      <div className="bg-[#1c172d]/60 border border-white/10 rounded-3xl p-6 sm:p-8 backdrop-blur-md space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-white flex items-center gap-2">
              <DownloadCloud className="w-5 h-5 text-[#7c3bed]" />
              <span>Server Software Update</span>
              {status?.currentCommit && (
                <span className="font-mono text-xs px-2 py-0.5 rounded-full bg-white/10 text-gray-300">
                  {status.branch}@{status.currentCommit}
                </span>
              )}
            </h3>
            <p className="text-xs text-gray-400 mt-1 max-w-xl">
              Trigger <code className="text-gray-300">scripts/update.sh</code> directly from the Web UI (detached systemd unit: backs up, pulls <code className="text-gray-300">origin/{status?.branch || 'main'}</code>, rebuilds, restarts, and auto-refreshes).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={checking || updating}
              onClick={() => void loadStatus(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-gray-200 transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              <span>{checking ? 'Checking…' : 'Check Updates'}</span>
            </button>
            <button
              type="button"
              disabled={updating || (status !== null && !status.scriptExists)}
              onClick={() => void triggerUpdate()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-xs font-semibold text-white shadow-lg shadow-[#7c3bed]/20 transition-colors disabled:opacity-50"
            >
              <DownloadCloud className="w-3.5 h-3.5" />
              <span>Update Server</span>
            </button>
          </div>
        </div>

        {status?.commitsBehind !== null && status?.commitsBehind !== undefined && (
          <div className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
            status.commitsBehind > 0
              ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
              : 'bg-white/5 border-white/10 text-gray-300'
          }`}>
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>
              {status.commitsBehind > 0
                ? `${status.commitsBehind} new commit${status.commitsBehind === 1 ? '' : 's'} available on origin/${status.branch}${status.latestCommit ? ` (${status.latestCommit}: ${status.latestMessage})` : ''}.`
                : `Server is already up to date with origin/${status.branch}.`}
            </span>
          </div>
        )}

        {(error || status?.checkError) && (
          <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-xs text-rose-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{error || status?.checkError}</span>
          </div>
        )}

        {status && !status.supported && (
          <p className="text-[11px] text-amber-300/90">
            Note: Current host is <code className="text-amber-200">{status.platform}</code>. Web UI updates require bare-metal Linux with <code className="text-amber-200">systemd</code> and <code className="text-amber-200">scripts/update.sh</code>.
          </p>
        )}

        {status?.lastLog && (
          <div>
            <button
              type="button"
              onClick={() => setShowLog(v => !v)}
              className="inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-white transition-colors"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>{showLog ? 'Hide last update log' : 'View last update log'}</span>
            </button>
            {showLog && (
              <pre className="mt-2 p-3 rounded-xl bg-black/50 border border-white/10 text-[11px] text-gray-300 font-mono overflow-x-auto max-h-56 whitespace-pre-wrap">
                {status.lastLog}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* Full-Screen 120s Countdown & Auto-Refresh Overlay */}
      {updating && (
        <div className="fixed inset-0 z-[120] bg-[#0f0c1b]/95 backdrop-blur-md flex items-center justify-center p-6">
          <div className="w-full max-w-md rounded-3xl border border-white/10 bg-[#1c172d] p-8 text-center space-y-5 shadow-2xl">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-[#7c3bed]/20 border border-[#7c3bed]/30 flex items-center justify-center">
              {done ? (
                <CheckCircle2 className="w-8 h-8 text-emerald-400" />
              ) : timedOut ? (
                <AlertTriangle className="w-8 h-8 text-amber-400" />
              ) : (
                <Loader2 className="w-8 h-8 text-[#a78bfa] animate-spin" />
              )}
            </div>

            <div>
              <h2 className="text-xl font-bold text-white">
                {done ? 'Update Complete!' : timedOut ? 'Still Waiting for Server…' : 'Updating GlassExpense Server'}
              </h2>
              <p className="text-sm text-gray-400 mt-1.5">{phase}</p>
            </div>

            <div className="space-y-2">
              <div className="w-full h-2.5 rounded-full bg-black/40 overflow-hidden border border-white/5">
                <div
                  className={`h-full transition-all duration-700 rounded-full ${done ? 'bg-emerald-500' : 'bg-gradient-to-r from-[#7c3bed] to-indigo-400'}`}
                  style={{ width: `${done ? 100 : pct}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-xs text-gray-400 font-mono">
                <span>{done ? 'Online' : sawOffline ? 'Restarting service…' : 'Running update.sh…'}</span>
                <span>{done ? 'Refreshing' : `${secondsLeft}s remaining`}</span>
              </div>
            </div>

            {timedOut && (
              <div className="space-y-3 pt-2">
                <p className="text-xs text-amber-300/90">
                  The server took longer than 120 seconds to respond. Check <code className="text-amber-200">journalctl -u glassexpense -n 50</code> or <code className="text-amber-200">data/update.log</code> if it does not recover shortly.
                </p>
                <div className="flex justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className="px-4 py-2 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-xs font-semibold text-white"
                  >
                    Reload Page Now
                  </button>
                  <button
                    type="button"
                    onClick={() => setUpdating(false)}
                    className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-gray-200"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
