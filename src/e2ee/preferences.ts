import { getBlob, setBlob } from './store';

export type AccountMode = 'personal' | 'organization';

export interface AccountPreferences {
  account_mode?: AccountMode;
  onboarding_completed?: boolean;
  active_org_id?: string | null;
  /** Hours to keep the E2EE vault unlocked on this device (0 = current tab only, default 24). */
  vault_timeout_hours?: number;
  [key: string]: any;
}

export async function getAccountPreferences(): Promise<AccountPreferences> {
  const raw = await getBlob<AccountPreferences>('preferences', {});
  return raw && typeof raw === 'object' ? raw : {};
}

export async function saveAccountPreferences(patch: Partial<AccountPreferences>): Promise<AccountPreferences> {
  const current = await getAccountPreferences();
  const next: AccountPreferences = { ...current, ...patch };
  await setBlob('preferences', next);
  return next;
}
