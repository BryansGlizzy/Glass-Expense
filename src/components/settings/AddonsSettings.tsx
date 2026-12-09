import React, { useEffect, useState } from 'react';
import {
  Puzzle, ExternalLink, Download, Trash2, Power, RefreshCw, ArrowUpCircle,
  ShieldCheck, ShieldAlert, Globe, User as UserIcon, Check, X,
} from 'lucide-react';
import {
  fetchAddonList, toggleAddonEnabled, inspectAddonArchive, installAddonArchive,
  uninstallAddon, checkAddonUpdates, updateAddonFromRelease,
} from '../../addons/registry';
import type { AddonSummary, AddonUpdateStatus, InspectedAddonArchive } from '../../addons/types';

export default function AddonsSettings() {
  const [addons, setAddons] = useState<AddonSummary[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [canInstallPersonal, setCanInstallPersonal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [updatesById, setUpdatesById] = useState<Record<string, AddonUpdateStatus>>({});
  const [archiveUrl, setArchiveUrl] = useState('');
  const [archiveSha, setArchiveSha] = useState('');
  const [installScope, setInstallScope] = useState<'global' | 'user'>('global');
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Security review modal state (for fresh installs AND permission-escalating updates)
  const [review, setReview] = useState<{
    mode: 'install' | 'update';
    addonId?: string;
    scope: 'global' | 'user';
    inspection: InspectedAddonArchive;
  } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetchAddonList();
      setAddons(res.addons);
      setCanManage(res.canManage);
      setCanInstallPersonal(res.canInstallPersonal);
      if (!res.canManage) setInstallScope('user');
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to load addons' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const handleInspectForInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archiveUrl.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const inspection = await inspectAddonArchive(archiveUrl.trim(), archiveSha.trim() || undefined);
      setReview({
        mode: 'install',
        scope: canManage ? installScope : 'user',
        inspection,
      });
    } catch (err: any) {
      setMessage({ type: 'err', text: err?.message || 'Failed to inspect addon archive' });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmReview = async () => {
    if (!review || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      if (review.mode === 'install') {
        await installAddonArchive(review.inspection.downloadUrl, review.inspection.sha256, review.scope);
        setArchiveUrl('');
        setArchiveSha('');
        setReview(null);
        await load();
        setMessage({
          type: 'ok',
          text: `Installed "${review.inspection.manifest.name}" v${review.inspection.manifest.version} (${review.scope === 'user' ? 'Personal Sandbox' : 'Global'}).`,
        });
      } else if (review.addonId) {
        const res = await updateAddonFromRelease(review.addonId, true);
        setReview(null);
        await load();
        setUpdatesById(prev => {
          const next = { ...prev };
          delete next[review.addonId!];
          return next;
        });
        if (res.updated) {
          setMessage({ type: 'ok', text: `Updated "${res.updated.name}" to v${res.updated.version}!` });
        }
      }
    } catch (err: any) {
      setMessage({ type: 'err', text: err?.message || 'Addon operation failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (addon: AddonSummary) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await toggleAddonEnabled(addon.id, !addon.enabled, false);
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
      setMessage({
        type: 'ok',
        text: available.length > 0
          ? `${available.length} addon update${available.length === 1 ? '' : 's'} available.`
          : 'All tracked addons are up to date.',
      });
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
      const res = await updateAddonFromRelease(addon.id, false);
      if (res.requiresApproval && res.inspection) {
        setReview({
          mode: 'update',
          addonId: addon.id,
          scope: addon.scope,
          inspection: res.inspection,
        });
        return;
      }
      await load();
      setUpdatesById(prev => {
        const next = { ...prev };
        delete next[addon.id];
        return next;
      });
      if (res.updated) {
        setMessage({ type: 'ok', text: `Updated "${res.updated.name}" to v${res.updated.version}!` });
      }
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || `Failed to update ${addon.name}` });
    } finally {
      setUpdatingId(null);
      setBusy(false);
    }
  };

  const handleUninstall = async (addon: AddonSummary) => {
    if (busy || !confirm(`Uninstall "${addon.name}"? Your encrypted data and media in GlassExpense will not be deleted.`)) return;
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
              <span>Installed Apps &amp; Addons</span>
            </h3>
            <p className="text-sm text-gray-400 mt-1">
              Modular apps mounted inside GlassExpense. Toggle addons for your account and install any enabled app to your phone home screen as a standalone PWA.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {canInstallPersonal && addons.length > 0 && (
              <button
                type="button"
                disabled={checkingUpdates || busy}
                onClick={() => void handleCheckUpdates()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-medium text-gray-200 disabled:opacity-50"
              >
                <ArrowUpCircle className={`w-3.5 h-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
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
          <div className="text-sm text-gray-400 py-6 text-center">Loading installed addons…</div>
        ) : addons.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 p-8 text-center space-y-2">
            <p className="text-sm text-gray-300 font-medium">No addons installed yet.</p>
            <p className="text-xs text-gray-500">
              {canInstallPersonal
                ? 'Install a sandboxed addon release below (e.g. BryansGlizzy/GE-Automotive).'
                : 'Ask your server administrator to install addons or grant custom addon permission for your account.'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {addons.map(addon => {
              const upd = updatesById[addon.id];
              const canRemove = addon.scope === 'user' || (canManage && addon.source === 'runtime');
              const canUpdate = (addon.scope === 'user' && canInstallPersonal) || (addon.scope === 'global' && canManage);
              return (
                <div
                  key={`${addon.scope}:${addon.id}`}
                  className="p-4 rounded-2xl bg-black/25 border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-white">{addon.name}</span>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-gray-300">
                        v{addon.version}
                      </span>
                      {addon.sandbox === 2 ? (
                        <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/25 text-emerald-300 font-medium">
                          <ShieldCheck className="w-3 h-3" />
                          Sandboxed v2
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/25 text-amber-300 font-medium">
                          <ShieldAlert className="w-3 h-3" />
                          Legacy v1
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-[#7c3bed]/15 border border-[#7c3bed]/30 text-[#c4b5fd]">
                        {addon.scope === 'user' ? <UserIcon className="w-3 h-3" /> : <Globe className="w-3 h-3" />}
                        {addon.scope === 'user' ? 'Personal' : 'Global'}
                      </span>
                      {!addon.enabled && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300">
                          Disabled for you
                        </span>
                      )}
                      {upd?.hasUpdate && upd.latestVersion && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-medium">
                          v{upd.latestVersion} available
                        </span>
                      )}
                    </div>
                    {addon.description && <p className="text-xs text-gray-400">{addon.description}</p>}
                    {addon.serverCodeBlocked && (
                      <p className="text-[11px] text-amber-300">
                        Legacy server code is blocked (ADDON_ALLOW_SERVER_CODE is off). Update this addon to a sandboxed v2 release with declarative proxies.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <code className="text-[11px] text-gray-400 bg-black/30 px-2 py-0.5 rounded">{addon.routePrefix}</code>
                      {addon.repository && (
                        <code className="text-[11px] text-gray-400 bg-black/30 px-2 py-0.5 rounded">
                          github:{addon.repository}
                        </code>
                      )}
                      {addon.proxies && Object.keys(addon.proxies).length > 0 && (
                        <span className="text-[10px] text-sky-300 bg-sky-500/10 border border-sky-500/20 px-2 py-0.5 rounded">
                          proxies: {Object.keys(addon.proxies).join(', ')}
                        </span>
                      )}
                      {addon.permissions.slice(0, 6).map(p => (
                        <span key={p} className="text-[10px] text-gray-400 bg-white/5 px-2 py-0.5 rounded">{p}</span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    {addon.enabled && (
                      <a
                        href={addon.routePrefix}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-xs font-medium text-white transition-colors"
                      >
                        <span>Open App</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                    {canUpdate && upd?.hasUpdate && upd.canAutoUpdate && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleUpdateAddon(addon)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-xs font-medium text-emerald-200 disabled:opacity-50"
                      >
                        <ArrowUpCircle className={`w-3.5 h-3.5 ${updatingId === addon.id ? 'animate-spin' : ''}`} />
                        <span>{updatingId === addon.id ? 'Updating…' : `Update to v${upd.latestVersion}`}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggle(addon)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-medium text-gray-200 disabled:opacity-50"
                      title={addon.enabled ? 'Disable for my account' : 'Enable for my account'}
                    >
                      <Power className="w-3.5 h-3.5" />
                      <span>{addon.enabled ? 'Disable' : 'Enable'}</span>
                    </button>
                    {canRemove && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleUninstall(addon)}
                        className="p-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 disabled:opacity-50"
                        title="Uninstall addon"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Install Prebuilt Addon */}
      {canInstallPersonal && (
        <form
          onSubmit={handleInspectForInstall}
          className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 sm:p-8 backdrop-blur-md space-y-4"
        >
          <div>
            <h4 className="text-base font-semibold text-white flex items-center gap-2">
              <Download className="w-4 h-4 text-[#7c3bed]" />
              <span>Install Prebuilt Addon</span>
            </h4>
            <p className="text-xs text-gray-400 mt-1">
              Paste a GitHub repo (e.g. <code className="text-gray-300">BryansGlizzy/GE-Automotive</code>) or direct HTTPS <code className="text-gray-300">.tar.gz</code> release URL. Permissions &amp; proxy domains are inspected before installation.
            </p>
          </div>

          {canManage && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-gray-400">Install scope:</span>
              <button
                type="button"
                onClick={() => setInstallScope('global')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border transition-colors ${
                  installScope === 'global'
                    ? 'bg-[#7c3bed] text-white border-[#7c3bed]'
                    : 'bg-black/20 text-gray-300 border-white/10 hover:bg-white/5'
                }`}
              >
                <Globe className="w-3.5 h-3.5" />
                Global (available to all users)
              </button>
              <button
                type="button"
                onClick={() => setInstallScope('user')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border transition-colors ${
                  installScope === 'user'
                    ? 'bg-[#7c3bed] text-white border-[#7c3bed]'
                    : 'bg-black/20 text-gray-300 border-white/10 hover:bg-white/5'
                }`}
              >
                <UserIcon className="w-3.5 h-3.5" />
                Personal (sandboxed to my account only)
              </button>
            </div>
          )}

          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-gray-300 mb-1.5">GitHub Repo or Release Archive URL</label>
              <input
                type="text"
                required
                value={archiveUrl}
                onChange={e => setArchiveUrl(e.target.value)}
                placeholder="BryansGlizzy/GE-Automotive  or  https://github.com/.../ge-automotive-v0.2.0.tar.gz"
                className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-300 mb-1.5">SHA-256 Checksum (optional — auto-fetched from GitHub Releases)</label>
              <input
                type="text"
                value={archiveSha}
                onChange={e => setArchiveSha(e.target.value)}
                placeholder="64-character hex sha256"
                className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm font-mono text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={busy || !archiveUrl.trim()}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-sm font-semibold text-white transition-colors disabled:opacity-50"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>{busy ? 'Inspecting…' : 'Review & Install Addon'}</span>
          </button>
        </form>
      )}

      {/* Permission & Security Review Modal */}
      {review && (
        <div className="fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => !busy && setReview(null)}>
          <div className="w-full max-w-lg rounded-3xl border border-white/10 bg-[#1c172d] p-6 space-y-4 shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  {review.inspection.hasServerCode ? (
                    <ShieldAlert className="w-5 h-5 text-amber-400" />
                  ) : (
                    <ShieldCheck className="w-5 h-5 text-emerald-400" />
                  )}
                  <span>{review.mode === 'update' ? 'Approve Updated Permissions' : 'Review Addon Permissions'}</span>
                </h3>
                <p className="text-xs text-gray-400 mt-1">
                  <strong className="text-white">{review.inspection.manifest.name}</strong> v{review.inspection.manifest.version} · {review.scope === 'user' ? 'Personal Sandbox' : 'Global Install'}
                </p>
              </div>
              <button type="button" onClick={() => !busy && setReview(null)} className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10">
                <X className="w-4 h-4" />
              </button>
            </div>

            {review.inspection.hasServerCode && (
              <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/30 text-xs text-amber-200">
                <strong>Warning:</strong> This addon declares server-side Node.js code (<code>entry.server</code>). Per-user installs reject server code, and global installs require <code>ADDON_ALLOW_SERVER_CODE=true</code>.
              </div>
            )}

            {review.inspection.securityDiff?.escalated && (
              <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/30 text-xs text-amber-200 space-y-1">
                <strong>This update requests new capabilities:</strong>
                {review.inspection.securityDiff.addedPermissions.length > 0 && (
                  <div>New permissions: <code>{review.inspection.securityDiff.addedPermissions.join(', ')}</code></div>
                )}
                {review.inspection.securityDiff.addedProxies.length > 0 && (
                  <div>New/changed proxies: <code>{review.inspection.securityDiff.addedProxies.join(', ')}</code></div>
                )}
                {review.inspection.securityDiff.addedServerCode && (
                  <div>Adds server-side Node.js code (<code>entry.server</code>)</div>
                )}
              </div>
            )}

            <div className="space-y-2 text-xs">
              <div className="font-semibold text-gray-300">Requested SDK Permissions</div>
              <div className="flex flex-wrap gap-1.5">
                {review.inspection.manifest.permissions.length > 0 ? (
                  review.inspection.manifest.permissions.map(p => (
                    <span key={p} className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-gray-200 font-mono">
                      {p}
                    </span>
                  ))
                ) : (
                  <span className="text-gray-500">None</span>
                )}
              </div>
            </div>

            {review.inspection.manifest.proxies && Object.keys(review.inspection.manifest.proxies).length > 0 && (
              <div className="space-y-1.5 text-xs">
                <div className="font-semibold text-gray-300">Declared Outbound Proxies (SSRF-Guarded)</div>
                <div className="space-y-1">
                  {Object.entries(review.inspection.manifest.proxies).map(([k, rule]) => {
                    const r = rule as { baseUrl?: string; baseUrlEnv?: string; fallbackUrl?: string };
                    return (
                      <div key={k} className="p-2 rounded-lg bg-black/30 border border-white/10 flex justify-between gap-2">
                        <span className="font-mono text-sky-300">{k}</span>
                        <span className="font-mono text-gray-400 truncate">{r.baseUrl || r.baseUrlEnv || r.fallbackUrl}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="text-[11px] text-gray-500 font-mono break-all">
              SHA-256: {review.inspection.sha256}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" disabled={busy} onClick={() => setReview(null)} className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-medium text-gray-300">
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirmReview()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-xs font-semibold text-white disabled:opacity-50"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{busy ? 'Applying…' : review.mode === 'update' ? 'Approve & Update' : 'Confirm & Install'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
