import { api, hasSession } from '../e2ee/session';
import { createAddonSdk, loadDeclarativeTaxContributions } from './sdk';
import type {
  AddonSummary, AddonUpdateStatus, GeAddonModule, InspectedAddonArchive, JobTabRegistration, TaxContribution, TaxDataProvider,
} from './types';
import type { JobView } from '../e2ee/store';

interface LoadedClientAddon {
  summary: AddonSummary;
  module: GeAddonModule;
}

let cachedAddons: AddonSummary[] = [];
let cachedCanManage = false;
let cachedCanInstallPersonal = false;
let cachedAllowServerCode = false;
const loadedModules = new Map<string, LoadedClientAddon>();
const registeredJobTabs: JobTabRegistration[] = [];
const registeredTaxProviders: Array<{ addonId: string; provider: TaxDataProvider }> = [];
let loadPromise: Promise<AddonSummary[]> | null = null;

export async function fetchAddonList(): Promise<{
  addons: AddonSummary[];
  canManage: boolean;
  canInstallPersonal: boolean;
  allowServerCode: boolean;
}> {
  const res = await api<{
    addons: AddonSummary[];
    canManage: boolean;
    canInstallPersonal?: boolean;
    allowServerCode?: boolean;
  }>('GET', '/api/v2/addons');
  cachedAddons = res.addons || [];
  cachedCanManage = Boolean(res.canManage);
  cachedCanInstallPersonal = Boolean(res.canInstallPersonal ?? res.canManage);
  cachedAllowServerCode = Boolean(res.allowServerCode);
  return {
    addons: cachedAddons,
    canManage: cachedCanManage,
    canInstallPersonal: cachedCanInstallPersonal,
    allowServerCode: cachedAllowServerCode,
  };
}

/**
 * Fetches the user's enabled addons.
 * Security: Only legacy `sandbox === 1` global addons are imported into GlassExpense's host window;
 * modern `sandbox === 2` addons (and all per-user addons) NEVER execute JS in GlassExpense's main window —
 * they only execute inside an opaque-origin `<iframe sandbox="allow-scripts">` when opened.
 */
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
      // Sandboxed v2 addons (and all user-scoped addons) NEVER import into the host window.
      if (!addon.enabled || addon.sandbox === 2 || addon.scope === 'user' || loadedModules.has(addon.id)) continue;
      try {
        const mod = (await import(/* @vite-ignore */ `${addon.clientEntryUrl}?v=${encodeURIComponent(addon.version)}`)) as GeAddonModule;
        const resolved: GeAddonModule = (mod as any).default?.App ? (mod as any).default : mod;
        if (!resolved || typeof resolved.App !== 'function') {
          console.warn(`[addons] "${addon.id}" client entry does not export an App component`);
          continue;
        }
        const sdk = createAddonSdk(addon.id, { permissions: addon.permissions, sandbox: 1 });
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
        console.error(`[addons] Failed to load legacy client bundle for "${addon.id}":`, err);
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

export const getAddonsSnapshot = () => ({
  addons: cachedAddons,
  canManage: cachedCanManage,
  canInstallPersonal: cachedCanInstallPersonal,
  allowServerCode: cachedAllowServerCode,
});
export const getLoadedClientAddon = (addonId: string): LoadedClientAddon | null => loadedModules.get(addonId) ?? null;

export function getRegisteredJobTabs(job: JobView): JobTabRegistration[] {
  return registeredJobTabs.filter(t => !t.match || t.match(job));
}

export async function collectAddonTaxContributions(taxYear: number): Promise<TaxContribution> {
  if (!hasSession()) return {};

  // 1. Declarative encrypted `_tax_contribution` records from sandboxed v2 addons (zero addon JS execution!)
  const decl = await loadDeclarativeTaxContributions(taxYear);
  let businessMiles = decl.businessMiles || 0;
  const vehicles: NonNullable<TaxContribution['vehicles']> = [...(decl.vehicles || [])];
  const seenVehicleIds = new Set(vehicles.map(v => v.id));

  // 2. Legacy v1 registered providers (only if any legacy v1 addon is active)
  if (registeredTaxProviders.length === 0) {
    try { await loadEnabledAddons(); } catch { /* ignore */ }
  }
  for (const { addonId, provider } of registeredTaxProviders) {
    try {
      const addon = cachedAddons.find(a => a.id === addonId);
      const res = await provider(taxYear, createAddonSdk(addonId, { permissions: addon?.permissions, sandbox: 1 }));
      if (!res) continue;
      if (typeof res.businessMiles === 'number' && Number.isFinite(res.businessMiles) && businessMiles === 0) {
        businessMiles += res.businessMiles;
      }
      if (Array.isArray(res.vehicles)) {
        for (const v of res.vehicles) {
          if (!seenVehicleIds.has(v.id)) {
            vehicles.push(v);
            seenVehicleIds.add(v.id);
          }
        }
      }
    } catch (err) {
      console.warn(`[addons] Tax provider "${addonId}" failed:`, err);
    }
  }
  return { businessMiles, vehicles };
}

export async function toggleAddonEnabled(id: string, enabled: boolean, globalToggle = false): Promise<void> {
  await api('PATCH', `/api/v2/addons/${encodeURIComponent(id)}`, { body: { enabled, ...(globalToggle ? { global: true } : {}) } });
  await loadEnabledAddons(true);
}

export async function inspectAddonArchive(url: string, sha256?: string, existingId?: string): Promise<InspectedAddonArchive> {
  return api<InspectedAddonArchive>('POST', '/api/v2/addons/inspect', {
    body: { url, ...(sha256 ? { sha256 } : {}), ...(existingId ? { existingId } : {}) },
  });
}

export async function installAddonArchive(url: string, sha256?: string, scope?: 'global' | 'user'): Promise<void> {
  await api('POST', '/api/v2/addons/install', {
    body: { url, ...(sha256 ? { sha256 } : {}), ...(scope ? { scope } : {}) },
  });
  await loadEnabledAddons(true);
}

export async function uninstallAddon(id: string): Promise<void> {
  await api('DELETE', `/api/v2/addons/${encodeURIComponent(id)}`);
  await loadEnabledAddons(true);
}

export async function checkAddonUpdates(): Promise<AddonUpdateStatus[]> {
  const res = await api<{ updates: AddonUpdateStatus[] }>('GET', '/api/v2/addons/updates');
  return res.updates || [];
}

export async function updateAddonFromRelease(
  id: string,
  approvedEscalation = false,
): Promise<{
  updated?: AddonSummary;
  requiresApproval?: boolean;
  inspection?: InspectedAddonArchive;
}> {
  const resp = await fetch(`/api/v2/addons/${encodeURIComponent(id)}/update`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${localStorage.getItem('token') || ''}`,
    },
    body: JSON.stringify({ approvedEscalation }),
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 409 && data?.requiresApproval) {
    return { requiresApproval: true, inspection: data.inspection };
  }
  if (!resp.ok) throw new Error(data?.error || `Failed to update addon (${resp.status})`);
  await loadEnabledAddons(true);
  return { updated: data.addon };
}
