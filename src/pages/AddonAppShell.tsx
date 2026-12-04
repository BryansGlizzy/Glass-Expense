import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, Puzzle } from 'lucide-react';
import { loadEnabledAddons, getLoadedClientAddon } from '../addons/registry';
import { createAddonSdk } from '../addons/sdk';
import type { AddonSummary, GeAddonModule } from '../addons/types';

/**
 * Standalone PWA host for any installed GlassExpense Addon (`/apps/:addonId/*`).
 * Renders outside GE's main desktop Layout chrome and dynamically swaps the page's
 * `<link rel="manifest">` so installing `/apps/<id>` to a mobile home screen creates
 * its own standalone app icon, splash screen, and theme color.
 */
export default function AddonAppShell() {
  const { addonId = '', '*': subpath = '' } = useParams();
  const [state, setState] = useState<{
    loading: boolean;
    error: string | null;
    addon: AddonSummary | null;
    mod: GeAddonModule | null;
  }>({ loading: true, error: null, addon: null, mod: null });

  // Swap Web App Manifest & theme-color to this addon's PWA manifest while mounted.
  useEffect(() => {
    if (!addonId) return;
    const manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const prevHref = manifestLink?.getAttribute('href') || null;
    let createdLink: HTMLLinkElement | null = null;
    const targetHref = `/apps/${addonId}/manifest.webmanifest`;
    if (manifestLink) {
      manifestLink.setAttribute('href', targetHref);
    } else {
      createdLink = document.createElement('link');
      createdLink.rel = 'manifest';
      createdLink.href = targetHref;
      document.head.appendChild(createdLink);
    }
    return () => {
      if (manifestLink && prevHref) manifestLink.setAttribute('href', prevHref);
      if (createdLink) createdLink.remove();
    };
  }, [addonId]);

  useEffect(() => {
    let active = true;
    setState({ loading: true, error: null, addon: null, mod: null });
    (async () => {
      try {
        await loadEnabledAddons();
        if (!active) return;
        const loaded = getLoadedClientAddon(addonId);
        if (!loaded) {
          setState({ loading: false, error: `Addon "${addonId}" is not installed or is disabled.`, addon: null, mod: null });
          return;
        }
        document.title = loaded.summary.name;
        setState({ loading: false, error: null, addon: loaded.summary, mod: loaded.module });
      } catch (e: any) {
        if (!active) return;
        setState({ loading: false, error: e?.message || 'Failed to load addon.', addon: null, mod: null });
      }
    })();
    return () => { active = false; };
  }, [addonId]);

  if (state.loading) {
    return (
      <div className="min-h-screen bg-[#121317] text-white flex flex-col items-center justify-center gap-3">
        <Puzzle className="w-8 h-8 text-[#7c3bed] animate-pulse" />
        <p className="text-sm text-gray-400">Loading app…</p>
      </div>
    );
  }

  if (state.error || !state.mod || !state.addon) {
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

  const AddonRoot = state.mod.App;
  const sdk = createAddonSdk(state.addon.id);

  return <AddonRoot sdk={sdk} addon={state.addon} subpath={subpath} />;
}
