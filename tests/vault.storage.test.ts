/**
 * Unit tests for persisted E2EE vault session timeout (default 24h, customizable in Settings).
 * Pure: needs no server. Run: npx tsx tests/vault.storage.test.ts
 */
import assert from 'node:assert/strict';
import {
  DEFAULT_VAULT_TIMEOUT_HOURS,
  MAX_VAULT_TIMEOUT_HOURS,
  clearPersistedMasterKey,
  normalizeVaultTimeoutHours,
  readPersistedMasterKey,
  readVaultTimeoutHours,
  writePersistedMasterKey,
  writeVaultTimeoutHours,
  type StorageLike,
} from '../src/e2ee/vaultStorage.ts';

function memStorage(): StorageLike {
  const m = new Map<string, string>();
  return {
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}

let passed = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('PASS ', name); }
  catch (e: any) { console.log('FAIL ', name, '\n      ', e.stack || e.message); process.exitCode = 1; }
};

const HOUR = 3_600_000;

t('defaults to 24 hours and normalizes/clamps bounds cleanly', () => {
  const local = memStorage();
  assert.equal(DEFAULT_VAULT_TIMEOUT_HOURS, 24);
  assert.equal(readVaultTimeoutHours({ local, session: memStorage() }), 24);
  assert.equal(normalizeVaultTimeoutHours(0), 0);
  assert.equal(normalizeVaultTimeoutHours(48), 48);
  assert.equal(normalizeVaultTimeoutHours(9999), MAX_VAULT_TIMEOUT_HOURS);
  assert.equal(normalizeVaultTimeoutHours(-5), 24);
  assert.equal(normalizeVaultTimeoutHours('bogus'), 24);
});

t('persists master key across new tabs / PWA restarts for 24 hours by default, then expires and wipes', () => {
  let now = 1_700_000_000_000;
  const local = memStorage();
  const tab1Session = memStorage();
  const expiresAt = writePersistedMasterKey('secret-mk', undefined, { local, session: tab1Session, now: () => now });
  assert.equal(expiresAt, now + 24 * HOUR);

  // New tab / PWA reopen 23h59m later (fresh sessionStorage): still unlocked!
  now += 24 * HOUR - 60_000;
  const tab2Session = memStorage();
  const stillValid = readPersistedMasterKey({ local, session: tab2Session, now: () => now });
  assert.equal(stillValid.key, 'secret-mk');
  assert.equal(stillValid.expiresAt, expiresAt);
  assert.equal(tab2Session.getItem('master_key'), 'secret-mk');

  // 2 minutes later (past 24h): expired and wiped from both stores!
  now += 120_000;
  const expired = readPersistedMasterKey({ local, session: tab2Session, now: () => now });
  assert.deepEqual(expired, { key: null, expiresAt: null });
  assert.equal(local.getItem('ge_vault_session'), null);
  assert.equal(tab2Session.getItem('master_key'), null);
});

t('setting timeout to 0 (Tab only) keeps key in sessionStorage only and locks in new tabs', () => {
  const now = 1_700_000_000_000;
  const local = memStorage();
  const tab1 = memStorage();
  const exp = writePersistedMasterKey('secret-mk', 0, { local, session: tab1, now: () => now });
  assert.equal(exp, null);
  assert.equal(readVaultTimeoutHours({ local, session: tab1 }), 0);
  assert.equal(local.getItem('ge_vault_session'), null);
  assert.equal(readPersistedMasterKey({ local, session: tab1, now: () => now }).key, 'secret-mk');

  // New tab has empty sessionStorage → locked
  const tab2 = memStorage();
  assert.equal(readPersistedMasterKey({ local, session: tab2, now: () => now }).key, null);
});

t('custom timeout and explicit clear work immediately', () => {
  let now = 1_700_000_000_000;
  const local = memStorage();
  const session = memStorage();
  writeVaultTimeoutHours(72, { local, session });
  const exp = writePersistedMasterKey('mk-72', undefined, { local, session, now: () => now });
  assert.equal(exp, now + 72 * HOUR);

  now += 50 * HOUR;
  assert.equal(readPersistedMasterKey({ local, session: memStorage(), now: () => now }).key, 'mk-72');

  clearPersistedMasterKey({ local, session });
  assert.equal(readPersistedMasterKey({ local, session, now: () => now }).key, null);
});

console.log(`${passed} vault storage checks passed`);
