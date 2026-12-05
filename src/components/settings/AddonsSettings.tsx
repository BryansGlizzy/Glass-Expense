import React, { useEffect, useState } from 'react';
import { Puzzle, ExternalLink, Download, Trash2, Power, RefreshCw, ArrowUpCircle } from 'lucide-react';
import {
  fetchAddonList, toggleAddonEnabled, installAddonArchive, uninstallAddon,
  checkAddonUpdates, updateAddonFromRelease,
} from '../../addons/registry';
import type { AddonSummary, AddonUpdateStatus } from '../../addons/types';

export default function AddonsSettings() {
  const [addons, setAddons] = useState<AddonSummary[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [updatesById, setUpdatesById] = useState<Record<string, AddonUpdateStatus>>({});
  const [archiveUrl, setArchiveUrl] = useState('');
  const [archiveSha, setArchiveSha] = useState('');
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetchAddonList();
      setAddons(res.addons);
      setCanManage(res.canManage);
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to load addons' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const handleInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archiveUrl.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await installAddonArchive(archiveUrl.trim(), archiveSha.trim() || undefined);
      setArchiveUrl('');
      setArchiveSha('');
      await load();
      setMessage({ type: 'ok', text: 'Addon installed and enabled!' });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to install addon' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (addon: AddonSummary) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await toggleAddonEnabled(addon.id, !addon.enabled);
      await load();
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to update addon' });
    } finally {
      setBusy(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (checkingUpdates || busy) return;
    setCheckingUpdates(true);
    setMessage(null);
    try {
      const updates = await checkAddonUpdates();
      const map: Record<string, AddonUpdateStatus> = {};
      for (const u of updates) map[u.id] = u;
      setUpdatesById(map);
      const available = updates.filter(u => u.hasUpdate);
      if (available.length > 0) {
        setMessage({
          type: 'ok',
          text: `${available.length} addon update${available.length === 1 ? '' : 's'} available.`,
        });
      } else {
        setMessage({ type: 'ok', text: 'All tracked addons are up to date.' });
      }
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to check for updates' });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleUpdateAddon = async (addon: AddonSummary) => {
    if (busy || updatingId) return;
    setUpdatingId(addon.id);
    setBusy(true);
    setMessage(null);
    try {
      const updated = await updateAddonFromRelease(addon.id);
      await load();
      setUpdatesById(prev => {
        const next = { ...prev };
        delete next[addon.id];
        return next;
      });
      setMessage({ type: 'ok', text: `Updated "${updated.name}" to v${updated.version}!` });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || `Failed to update ${addon.name}` });
    } finally {
      setUpdatingId(null);
      setBusy(false);
    }
  };

  const handleUninstall = async (addon: AddonSummary) => {
    if (busy || !confirm(`Uninstall runtime addon "${addon.name}"? Your encrypted data in GlassExpense will not be deleted.`)) return;
    setBusy(true);
    setMessage(null);
    try {
      await uninstallAddon(addon.id);
      await load();
      setMessage({ type: 'ok', text: `Uninstalled "${addon.name}".` });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to uninstall addon' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {message && (
        <div className={`p-4 rounded-2xl border text-sm ${
          message.type === 'ok'
            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
            : 'bg-rose-500/10 border-rose-500/20 text-rose-300'
        }`}>
          {message.text}
        </div>
      )}

      {/* Installed Addons */}
      <div className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 sm:p-8 backdrop-blur-md space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-white flex items-center gap-2">
              <Puzzle className="w-5 h-5 text-[#7c3bed]" />
              <span>Installed Apps & Addons</span>
            </h3>
            <p className="text-sm text-gray-400 mt-1">
              Modular apps mounted inside GlassExpense. Each enabled app can also be installed to your phone home screen as its own standalone PWA.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {canManage && addons.length > 0 && (
              <button
                type="button"
                disabled={checkingUpdates || busy}
                onClick={() => void handleCheckUpdates()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-medium text-gray-200 disabled:opacity-50"
                title="Check GitHub Releases for newer versions"
              >
                <ArrowUpCircle className={`w-4 h-4 text-[#7c3bed] ${checkingUpdates ? 'animate-pulse' : ''}`} />
                <span>{checkingUpdates ? 'Checking…' : 'Check Updates'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void load()}
              className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300"
              title="Refresh addons"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {loading ? (
          <div className="text-sm text-gray-400 py-4">Loading addons…</div>
        ) : addons.length === 0 ? (
          <div className="p-6 rounded-2xl bg-black/20 border border-white/5 text-center space-y-2">
            <p className="text-sm text-gray-300 font-medium">No addons installed yet</p>
            <p className="text-xs text-gray-500">
              Install a prebuilt GitHub Release tarball below, or point <code className="text-gray-300">GE_LOCAL_ADDONS</code> at a local addon repo.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {addons.map(addon => {
              const upd = updatesById[addon.id];
              return (
              <div key={addon.id} className="p-5 rounded-2xl bg-black/25 border border-white/10 flex flex-col justify-between gap-4">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-white">{addon.name}</div>
                    <span className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded-md ${
                      addon.enabled
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'bg-white/5 text-gray-400 border border-white/10'
                    }`}>
                      {addon.enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>v{addon.version}</span>
                    <span>·</span>
                    <span>{addon.source}</span>
                    <span>·</span>
                    <code>{addon.routePrefix}</code>
                    {addon.repository && (
                      <>
                        <span>·</span>
                        <span className="text-gray-400">{addon.repository}</span>
                      </>
                    )}
                  </div>
                  {upd?.hasUpdate && (
                    <div className="mt-2.5 flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-300">
                      <span>New release available: <strong>v{upd.latestVersion}</strong></span>
                      {upd.canAutoUpdate ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleUpdateAddon(addon)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black font-semibold disabled:opacity-50"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5" />
                          <span>{updatingId === addon.id ? 'Updating…' : 'Update'}</span>
                        </button>
                      ) : upd.releaseUrl ? (
                        <a
                          href={upd.releaseUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="underline font-medium hover:text-emerald-200"
                        >
                          View Release
                        </a>
                      ) : null}
                    </div>
                  )}
                  {upd?.error && (
                    <div className="mt-2 text-[11px] text-amber-300/90">{upd.error}</div>
                  )}
                  {addon.description && (
                    <p className="text-xs text-gray-400 mt-2 leading-relaxed">{addon.description}</p>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 pt-3 border-t border-white/5">
                  {addon.enabled ? (
                    <a
                      href={addon.routePrefix}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-white text-xs font-medium"
                    >
                      <span>Open App</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  ) : (
                    <span className="text-xs text-gray-500">Enable to launch</span>
                  )}

                  {canManage && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleToggle(addon)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-gray-200"
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>{addon.enabled ? 'Disable' : 'Enable'}</span>
                      </button>
                      {addon.source === 'runtime' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleUninstall(addon)}
                          className="p-1.5 rounded-xl text-gray-400 hover:text-rose-400 hover:bg-rose-500/10"
                          title="Uninstall addon"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Install Prebuilt GitHub Release Archive */}
      {canManage && (
        <form onSubmit={handleInstall} className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 sm:p-8 backdrop-blur-md space-y-4">
          <div className="flex items-center gap-2 text-white font-semibold">
            <Download className="w-4 h-4 text-[#7c3bed]" />
            <span>Install Prebuilt Addon (GitHub Repo or Release .tar.gz)</span>
          </div>
          <p className="text-xs text-gray-400">
            Paste a GitHub repo (<code>owner/repo</code> or repo URL) to install its latest release automatically, or paste a direct <code>.tar.gz</code> release archive URL. GlassExpense verifies SHA-256 checksums when available and mounts it at runtime without rebuilding.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              type="text"
              value={archiveUrl}
              onChange={(e) => setArchiveUrl(e.target.value)}
              placeholder="BryansGlizzy/GE-Automotive or https://github.com/.../releases/download/.../addon.tar.gz"
              className="sm:col-span-2 bg-black/25 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
            />
            <input
              type="text"
              value={archiveSha}
              onChange={(e) => setArchiveSha(e.target.value)}
              placeholder="Optional SHA-256 checksum"
              className="bg-black/25 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
            />
          </div>
          <button
            type="submit"
            disabled={busy || !archiveUrl.trim()}
            className="px-5 py-2.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-white text-sm font-medium disabled:opacity-50"
          >
            {busy ? 'Installing…' : 'Install Addon'}
          </button>
        </form>
      )}
    </div>
  );
}
