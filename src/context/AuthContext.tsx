import { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { clearLocalUserData } from '../utils/sync';
import { restoreSession } from '../e2ee/auth';
import { setSession, hasSession } from '../e2ee/session';
import { getAccountPreferences, saveAccountPreferences } from '../e2ee/preferences';
import {
  clearPersistedMasterKey,
  normalizeVaultTimeoutHours,
  readPersistedMasterKey,
  readVaultTimeoutHours,
  writePersistedMasterKey,
  writeVaultTimeoutHours,
} from '../e2ee/vaultStorage';

interface User {
  id: string;
  username: string;
  email?: string;
  isAdmin?: boolean;
  plan?: string;
  e2ee_version?: number;
  kdf_version?: number;
  master_key_encrypted?: string | null;
  public_key?: string | null;
  private_key_encrypted?: string | null;
  calendar_key_encrypted?: string | null;
  server_calendar_sync?: boolean;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  masterKey: string | null;
  isVaultLocked: boolean;
  vaultTimeoutHours: number;
  vaultExpiresAt: number | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  lockVault: () => void;
  setMasterKey: (key: string) => void;
  setVaultTimeoutHours: (hours: number) => Promise<number>;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const initialVault = readPersistedMasterKey();
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(localStorage.getItem('token'));
  const [masterKey, setMasterKeyState] = useState<string | null>(initialVault.key);
  const [vaultExpiresAt, setVaultExpiresAt] = useState<number | null>(initialVault.expiresAt);
  const [vaultTimeoutHours, setVaultTimeoutHoursState] = useState<number>(() => readVaultTimeoutHours());
  const [loading, setLoading] = useState(true);

  // Locked = signed in, but this device doesn't hold an unexpired master key. The user re-enters their password.
  const isVaultLocked = !!(user && (user.public_key || user.master_key_encrypted) && !masterKey);

  const lockVault = useCallback(() => {
    setSession(null);
    clearPersistedMasterKey();
    setMasterKeyState(null);
    setVaultExpiresAt(null);
  }, []);

  const setMasterKey = useCallback((key: string) => {
    const expiresAt = writePersistedMasterKey(key);
    setMasterKeyState(key);
    setVaultExpiresAt(expiresAt);
  }, []);

  const setVaultTimeoutHours = useCallback(async (hours: number): Promise<number> => {
    const clean = writeVaultTimeoutHours(hours);
    setVaultTimeoutHoursState(clean);
    if (masterKey) {
      const expiresAt = writePersistedMasterKey(masterKey, clean);
      setVaultExpiresAt(expiresAt);
    }
    if (hasSession()) {
      try {
        await saveAccountPreferences({ vault_timeout_hours: clean });
      } catch { /* keep local preference even if offline */ }
    }
    return clean;
  }, [masterKey]);

  const logout = useCallback(() => {
    void clearLocalUserData();
    setSession(null);
    localStorage.removeItem('token');
    clearPersistedMasterKey();
    setToken(null);
    setUser(null);
    setMasterKeyState(null);
    setVaultExpiresAt(null);
  }, []);

  // Boot: verify JWT and restore E2EE key session from the persisted master key (if not expired).
  useEffect(() => {
    if (!token) { setLoading(false); return; }
    setLoading(true);
    fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => {
        if (res.ok) return res.json();
        throw new Error('Invalid token');
      })
      .then(async (data) => {
        const persisted = readPersistedMasterKey();
        if (persisted.key) {
          if (!hasSession()) await restoreSession(token, data.user, persisted.key);
          setMasterKeyState(persisted.key);
          setVaultExpiresAt(persisted.expiresAt);
        } else {
          setMasterKeyState(null);
          setVaultExpiresAt(null);
        }
        setUser(data.user);
      })
      .catch(() => { logout(); })
      .finally(() => { setLoading(false); });
  }, [token, logout]);

  // Sync the user's saved vault_timeout_hours preference from their encrypted vault once unlocked.
  useEffect(() => {
    if (!user || !masterKey || !hasSession()) return;
    let alive = true;
    getAccountPreferences()
      .then((prefs) => {
        if (!alive || prefs.vault_timeout_hours === undefined) return;
        const clean = normalizeVaultTimeoutHours(prefs.vault_timeout_hours);
        const localHours = readVaultTimeoutHours();
        if (clean !== localHours) {
          writeVaultTimeoutHours(clean);
          setVaultTimeoutHoursState(clean);
          const expiresAt = writePersistedMasterKey(masterKey, clean);
          setVaultExpiresAt(expiresAt);
        }
      })
      .catch(() => { /* best effort */ });
    return () => { alive = false; };
  }, [user, masterKey]);

  // Auto-lock when the persisted vault session expires (checked periodically and when returning to the app/PWA).
  useEffect(() => {
    if (!masterKey || !vaultExpiresAt) return;
    const checkExpiry = () => {
      if (Date.now() >= vaultExpiresAt) lockVault();
    };
    const interval = window.setInterval(checkExpiry, 60_000);
    const onVis = () => { if (document.visibilityState === 'visible') checkExpiry(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [masterKey, vaultExpiresAt, lockVault]);

  // Keep lock/logout synchronized across open tabs on the same device.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'token' && !e.newValue) {
        setSession(null);
        clearPersistedMasterKey();
        setToken(null);
        setUser(null);
        setMasterKeyState(null);
        setVaultExpiresAt(null);
      } else if (e.key === 'ge_vault_session' && !e.newValue && readVaultTimeoutHours() > 0) {
        lockVault();
      } else if (e.key === 'ge_vault_timeout_hours' && e.newValue !== null) {
        setVaultTimeoutHoursState(normalizeVaultTimeoutHours(e.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [lockVault]);

  const login = (newToken: string, newUser: User) => {
    localStorage.setItem('token', newToken);
    setToken(newToken);
    setUser(newUser);
  };

  return (
    <AuthContext.Provider value={{
      user, token, masterKey, isVaultLocked,
      vaultTimeoutHours, vaultExpiresAt,
      login, logout, lockVault, setMasterKey, setVaultTimeoutHours, loading,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
