import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ArrowLeft, Puzzle } from 'lucide-react';
import { fetchAddonList, loadEnabledAddons, getLoadedClientAddon } from '../addons/registry';
import { createAddonSdk } from '../addons/sdk';
import { attachSandboxHostBridge, buildSandboxIframeUrl, iframeAllowAttr } from '../addons/sandboxBridge';
import type { AddonSummary, GeAddonModule } from '../addons/types';
import { getSession } from '../e2ee/session';

/**
 * Standalone PWA host for any installed GlassExpense Addon:
 *   - Global addons:   `/apps/:addonId/*`
 *   - Per-user addons: `/apps/u/:installToken/*`
 *
 * Security:
 * - Modern v2 addons (`sandbox === 2`, and ALL per-user addons) run inside an opaque-origin
 *   `<iframe sandbox="allow-scripts ...">` communicating via a permission-enforced `postMessage` RPC bridge.
 * - Legacy admin-installed v1 addons continue rendering directly with runtime permission checks until upgraded.
 */
export default function AddonAppShell() {
  const { addonId = '', installToken = '', '*': subpath = '' } = useParams();
  const navigate = useNavigate();
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const [state, setState] = useState<{
    loading: boolean;
    error: string | null;
    addon: AddonSummary | null;
    mod: GeAddonModule | null;
    bundleCode: string | null;
  }>({ loading: true, error: null, addon: null, mod: null, bundleCode: null });

  const lookupKey = installToken || addonId;

  // Swap Web App Manifest & host background while mounted so mobile Home Screen installs and iOS overscroll match this addon.
  useEffect(() => {
    const addonBg = state.addon?.pwa?.backgroundColor || state.addon?.pwa?.themeColor;
    const prevHtmlBg = document.documentElement.style.backgroundColor;
    const prevBodyBg = document.body.style.backgroundColor;
    if (addonBg) {
      document.documentElement.style.backgroundColor = addonBg;
      document.body.style.backgroundColor = addonBg;
    }

    const manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const prevHref = manifestLink?.getAttribute('href') || null;
    let createdLink: HTMLLinkElement | null = null;
    const targetHref = state.addon?.manifestUrl;
    if (targetHref) {
      if (manifestLink) {
        manifestLink.setAttribute('href', targetHref);
      } else {
        createdLink = document.createElement('link');
        createdLink.rel = 'manifest';
        createdLink.href = targetHref;
        document.head.appendChild(createdLink);
      }
    }
    return () => {
      document.documentElement.style.backgroundColor = prevHtmlBg;
      document.body.style.backgroundColor = prevBodyBg;
      if (manifestLink && prevHref) manifestLink.setAttribute('href', prevHref);
      if (createdLink) createdLink.remove();
    };
  }, [state.addon?.manifestUrl, state.addon?.pwa?.backgroundColor, state.addon?.pwa?.themeColor]);

  useEffect(() => {
    let active = true;
    setState({ loading: true, error: null, addon: null, mod: null, bundleCode: null });
    (async () => {
      try {
        const { addons } = await fetchAddonList();
        if (!active) return;
        const found = addons.find(a =>
          (installToken && a.installToken === installToken) || (addonId && a.id === addonId),
        );
        if (!found || !found.enabled) {
          setState({ loading: false, error: `Addon "${lookupKey}" is not installed or is disabled.`, addon: null, mod: null, bundleCode: null });
          return;
        }
        document.title = found.name;

        // Sandboxed v2 addon (or any per-user addon): fetch JS bundle text via authenticated endpoint for iframe injection.
        if (found.sandbox === 2 || found.scope === 'user') {
          const resp = await fetch(`/api/v2/addons/${encodeURIComponent(found.id)}/client-bundle?v=${encodeURIComponent(found.version)}`, {
            headers: { Authorization: `Bearer ${getSession().token}` },
          });
          if (!resp.ok) throw new Error(`Failed to load sandboxed addon bundle (${resp.status})`);
          const bundleCode = await resp.text();
          if (!active) return;
          setState({ loading: false, error: null, addon: found, mod: null, bundleCode });
          return;
        }

        // Legacy v1 admin-installed addon
        await loadEnabledAddons();
        if (!active) return;
        const loaded = getLoadedClientAddon(found.id);
        if (!loaded) {
          setState({ loading: false, error: `Addon "${found.name}" failed to load.`, addon: null, mod: null, bundleCode: null });
          return;
        }
        setState({ loading: false, error: null, addon: loaded.summary, mod: loaded.module, bundleCode: null });
      } catch (e: any) {
        if (!active) return;
        setState({ loading: false, error: e?.message || 'Failed to load addon.', addon: null, mod: null, bundleCode: null });
      }
    })();
    return () => { active = false; };
  }, [addonId, installToken, lookupKey]);

  // Attach host RPC bridge when rendering a sandboxed v2 iframe.
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !state.addon || !state.bundleCode) return;
    const sdk = createAddonSdk(state.addon.id, { permissions: state.addon.permissions, sandbox: 2 });
    return attachSandboxHostBridge({
      iframe,
      addon: state.addon,
      sdk,
      bundleCode: state.bundleCode,
      subpath,
      onNavigate: (href) => navigate(href),
      onError: (err) => setState(prev => ({ ...prev, error: err })),
    });
  }, [state.addon, state.bundleCode, subpath, navigate]);

  if (state.loading) {
    return (
      <div className="min-h-screen bg-[#121317] text-white flex flex-col items-center justify-center gap-3">
        <Puzzle className="w-8 h-8 text-[#7c3bed] animate-pulse" />
        <p className="text-sm text-gray-400">Loading app…</p>
      </div>
    );
  }

  if (state.error || !state.addon) {
    return (
      <div className="min-h-screen bg-[#121317] text-white flex flex-col items-center justify-center p-6 text-center gap-4">
        <div className="w-14 h-14 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center text-gray-400">
          <Puzzle className="w-7 h-7" />
        </div>
        <h1 className="text-xl font-bold">{state.error || 'App not found'}</h1>
        <Link
          to="/dashboard"
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-sm font-medium text-white"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to GlassExpense</span>
        </Link>
      </div>
    );
  }

  // Sandboxed v2 iframe runtime — stretch full-bleed across iOS standalone PWA safe areas (no bottom black bar)
  if (state.bundleCode) {
    const addonBg = state.addon.pwa?.backgroundColor || state.addon.pwa?.themeColor || '#e7effb';
    return (
      <div
        className="fixed inset-0 w-full overflow-hidden"
        style={{ height: '100lvh', minHeight: '100%', backgroundColor: addonBg }}
      >
        <iframe
          ref={iframeRef}
          title={state.addon.name}
          sandbox="allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
          allow={iframeAllowAttr(state.addon.permissions)}
          src={buildSandboxIframeUrl(state.addon)}
          className="block w-full h-full border-0"
          style={{ backgroundColor: addonBg }}
        />
      </div>
    );
  }

  // Legacy v1 host-rendered addon
  if (!state.mod?.App) return null;
  const AddonRoot = state.mod.App;
  const sdk = createAddonSdk(state.addon.id, { permissions: state.addon.permissions, sandbox: 1 });
  return <AddonRoot sdk={sdk} addon={state.addon} subpath={subpath} />;
}
