import { api, hasSession } from '../e2ee/session';
import { createAddonSdk } from './sdk';
import type {
  AddonSummary, AddonUpdateStatus, GeAddonModule, JobTabRegistration, TaxContribution, TaxDataProvider,
} from './types';
import type { JobView } from '../e2ee/store';

interface LoadedClientAddon {
  summary: AddonSummary;
  module: GeAddonModule;
}

let cachedAddons: AddonSummary[] = [];
let cachedCanManage = false;
const loadedModules = new Map<string, LoadedClientAddon>();
const registeredJobTabs: JobTabRegistration[] = [];
const registeredTaxProviders: Array<{ addonId: string; provider: TaxDataProvider }> = [];
let loadPromise: Promise<AddonSummary[]> | null = null;

export async function fetchAddonList(): Promise<{ addons: AddonSummary[]; canManage: boolean }> {
  const res = await api<{ addons: AddonSummary[]; canManage: boolean }>('GET', '/api/v2/addons');
  cachedAddons = res.addons || [];
  cachedCanManage = Boolean(res.canManage);
  return { addons: cachedAddons, canManage: cachedCanManage };
}

export async function loadEnabledAddons(force = false): Promise<AddonSummary[]> {
  if (!hasSession()) return [];
  if (loadPromise && !force) return loadPromise;

  loadPromise = (async () => {
    const { addons } = await fetchAddonList();
    if (force) {
      loadedModules.clear();
      registeredJobTabs.length = 0;
      registeredTaxProviders.length = 0;
    }

    if (typeof document === 'undefined') return addons;

    for (const addon of addons) {
      if (!addon.enabled || loadedModules.has(addon.id)) continue;
      try {
        const mod = (await import(/* @vite-ignore */ `${addon.clientEntryUrl}?v=${encodeURIComponent(addon.version)}`)) as GeAddonModule;
        const resolved: GeAddonModule = (mod as any).default?.App ? (mod as any).default : mod;
        if (!resolved || typeof resolved.App !== 'function') {
          console.warn(`[addons] "${addon.id}" client entry does not export an App component`);
          continue;
        }
        const sdk = createAddonSdk(addon.id);
        if (typeof resolved.register === 'function') {
          await resolved.register(sdk, {
            registerJobTab: (tab) => {
              if (!registeredJobTabs.some(t => t.addonId === addon.id && t.id === tab.id)) {
                registeredJobTabs.push({ ...tab, addonId: addon.id });
              }
            },
            registerTaxProvider: (provider) => {
              if (!registeredTaxProviders.some(p => p.addonId === addon.id && p.provider === provider)) {
                registeredTaxProviders.push({ addonId: addon.id, provider });
              }
            },
          });
        }
        loadedModules.set(addon.id, { summary: addon, module: resolved });
      } catch (err) {
        console.error(`[addons] Failed to load client bundle for "${addon.id}":`, err);
      }
    }
    return addons;
  })();

  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

export const getAddonsSnapshot = () => ({ addons: cachedAddons, canManage: cachedCanManage });
export const getLoadedClientAddon = (addonId: string): LoadedClientAddon | null => loadedModules.get(addonId) ?? null;

export function getRegisteredJobTabs(job: JobView): JobTabRegistration[] {
  return registeredJobTabs.filter(t => !t.match || t.match(job));
}

export async function collectAddonTaxContributions(taxYear: number): Promise<TaxContribution> {
  if (!hasSession()) return {};
  if (registeredTaxProviders.length === 0) {
    try { await loadEnabledAddons(); } catch { return {}; }
  }
  let businessMiles = 0;
  const vehicles: NonNullable<TaxContribution['vehicles']> = [];
  for (const { addonId, provider } of registeredTaxProviders) {
    try {
      const res = await provider(taxYear, createAddonSdk(addonId));
      if (!res) continue;
      if (typeof res.businessMiles === 'number' && Number.isFinite(res.businessMiles)) {
        businessMiles += res.businessMiles;
      }
      if (Array.isArray(res.vehicles)) vehicles.push(...res.vehicles);
    } catch (err) {
      console.warn(`[addons] Tax provider "${addonId}" failed:`, err);
    }
  }
  return { businessMiles, vehicles };
}

export async function toggleAddonEnabled(id: string, enabled: boolean): Promise<void> {
  await api('PATCH', `/api/v2/addons/${id}`, { body: { enabled } });
  await loadEnabledAddons(true);
}

export async function installAddonArchive(url: string, sha256?: string): Promise<void> {
  await api('POST', '/api/v2/addons/install', { body: { url, ...(sha256 ? { sha256 } : {}) } });
  await loadEnabledAddons(true);
}

export async function uninstallAddon(id: string): Promise<void> {
  await api('DELETE', `/api/v2/addons/${id}`);
  await loadEnabledAddons(true);
}

export async function checkAddonUpdates(): Promise<AddonUpdateStatus[]> {
  const res = await api<{ updates: AddonUpdateStatus[] }>('GET', '/api/v2/addons/updates');
  return res.updates || [];
}

export async function updateAddonFromRelease(id: string): Promise<{ id: string; name: string; version: string; repository: string | null }> {
  const res = await api<{ success: boolean; addon: { id: string; name: string; version: string; repository: string | null } }>(
    'POST',
    `/api/v2/addons/${id}/update`,
  );
  await loadEnabledAddons(true);
  return res.addon;
}
