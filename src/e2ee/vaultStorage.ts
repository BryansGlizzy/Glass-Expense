/**
 * Persists the unlocked E2EE master key across tabs, reloads, and PWA restarts (e.g. switching between GlassExpense
 * and standalone addons like GE-Automotive) for a user-configurable duration.
 *
 * Default: 24 hours.
 * Setting timeoutHours = 0 restricts persistence to `sessionStorage` (current tab only — locks on tab close).
 * Signing out or clicking "Lock Vault Now" clears both `localStorage` and `sessionStorage` immediately.
 */

export const DEFAULT_VAULT_TIMEOUT_HOURS = 24;
export const MAX_VAULT_TIMEOUT_HOURS = 336; // 14 days (matches default JWT_EXPIRES_IN)

export const VAULT_TIMEOUT_PRESETS: ReadonlyArray<{ hours: number; label: string }> = [
  { hours: 0, label: 'Tab only' },
  { hours: 1, label: '1 hour' },
  { hours: 8, label: '8 hours' },
  { hours: 24, label: '24 hours' },
  { hours: 72, label: '3 days' },
  { hours: 168, label: '7 days' },
  { hours: 336, label: '14 days' },
];

const KEY_SESSION = 'master_key';
const KEY_PERSISTED = 'ge_vault_session';
const KEY_TIMEOUT = 'ge_vault_timeout_hours';

export interface PersistedVault {
  key: string;
  expiresAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface VaultStorageEnv {
  local: StorageLike | null;
  session: StorageLike | null;
  now?: () => number;
}

const defaultEnv = (): VaultStorageEnv => ({
  local: typeof localStorage !== 'undefined' ? localStorage : null,
  session: typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  now: () => Date.now(),
});

/** Clamps a user-supplied timeout to [0, MAX_VAULT_TIMEOUT_HOURS], falling back to DEFAULT_VAULT_TIMEOUT_HOURS. */
export function normalizeVaultTimeoutHours(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return DEFAULT_VAULT_TIMEOUT_HOURS;
  if (n === 0) return 0;
  return Math.min(MAX_VAULT_TIMEOUT_HOURS, Math.max(0.25, Math.round(n * 100) / 100));
}

export function readVaultTimeoutHours(env: VaultStorageEnv = defaultEnv()): number {
  try {
    const raw = env.local?.getItem(KEY_TIMEOUT);
    if (raw === null || raw === undefined || raw === '') return DEFAULT_VAULT_TIMEOUT_HOURS;
    return normalizeVaultTimeoutHours(raw);
  } catch {
    return DEFAULT_VAULT_TIMEOUT_HOURS;
  }
}

export function writeVaultTimeoutHours(hours: number, env: VaultStorageEnv = defaultEnv()): number {
  const clean = normalizeVaultTimeoutHours(hours);
  try {
    env.local?.setItem(KEY_TIMEOUT, String(clean));
  } catch { /* storage unavailable */ }
  return clean;
}

/**
 * Reads the currently valid master key (and its expiry timestamp if persisted in localStorage).
 * If a persisted session has expired, it is wiped automatically and null is returned.
 */
export function readPersistedMasterKey(env: VaultStorageEnv = defaultEnv()): { key: string | null; expiresAt: number | null } {
  const now = (env.now ?? Date.now)();
  const timeout = readVaultTimeoutHours(env);

  // If the user configured "Tab only" (0 hours), never trust or keep a localStorage copy.
  if (timeout === 0) {
    try { env.local?.removeItem(KEY_PERSISTED); } catch { /* ignore */ }
    try { return { key: env.session?.getItem(KEY_SESSION) ?? null, expiresAt: null }; }
    catch { return { key: null, expiresAt: null }; }
  }

  try {
    const raw = env.local?.getItem(KEY_PERSISTED);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedVault>;
      if (typeof parsed?.key === 'string' && parsed.key && typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
        if (now < parsed.expiresAt) {
          // Keep sessionStorage mirrored so any legacy reader still sees it in this tab.
          try { env.session?.setItem(KEY_SESSION, parsed.key); } catch { /* ignore */ }
          return { key: parsed.key, expiresAt: parsed.expiresAt };
        }
        // Expired: wipe both stores so the vault locks cleanly.
        env.local?.removeItem(KEY_PERSISTED);
        env.session?.removeItem(KEY_SESSION);
        return { key: null, expiresAt: null };
      }
      env.local?.removeItem(KEY_PERSISTED);
    }
  } catch {
    try { env.local?.removeItem(KEY_PERSISTED); } catch { /* ignore */ }
  }

  // Fallback for an existing tab that unlocked before this update (only in sessionStorage).
  try {
    const legacy = env.session?.getItem(KEY_SESSION) ?? null;
    if (legacy) {
      const expiresAt = now + Math.round(timeout * 3_600_000);
      try { env.local?.setItem(KEY_PERSISTED, JSON.stringify({ key: legacy, expiresAt } satisfies PersistedVault)); } catch { /* ignore */ }
      return { key: legacy, expiresAt };
    }
  } catch { /* ignore */ }

  return { key: null, expiresAt: null };
}

/** Stores the master key according to the configured timeout. Returns the expiry timestamp (or null for tab-only). */
export function writePersistedMasterKey(key: string, timeoutHours?: number, env: VaultStorageEnv = defaultEnv()): number | null {
  const now = (env.now ?? Date.now)();
  const hours = timeoutHours !== undefined ? writeVaultTimeoutHours(timeoutHours, env) : readVaultTimeoutHours(env);
  try { env.session?.setItem(KEY_SESSION, key); } catch { /* ignore */ }

  if (hours === 0) {
    try { env.local?.removeItem(KEY_PERSISTED); } catch { /* ignore */ }
    return null;
  }

  const expiresAt = now + Math.round(hours * 3_600_000);
  try {
    env.local?.setItem(KEY_PERSISTED, JSON.stringify({ key, expiresAt } satisfies PersistedVault));
  } catch { /* ignore */ }
  return expiresAt;
}

/** Immediately wipes the master key from both localStorage and sessionStorage. */
export function clearPersistedMasterKey(env: VaultStorageEnv = defaultEnv()): void {
  try { env.session?.removeItem(KEY_SESSION); } catch { /* ignore */ }
  try { env.local?.removeItem(KEY_PERSISTED); } catch { /* ignore */ }
}
