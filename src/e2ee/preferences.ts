import { getBlob, setBlob } from './store';

export type AccountMode = 'personal' | 'organization';

export interface AccountPreferences {
  account_mode?: AccountMode;
  onboarding_completed?: boolean;
  active_org_id?: string | null;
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
