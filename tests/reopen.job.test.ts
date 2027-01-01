import './shim.ts';
import assert from 'node:assert/strict';
import { installE2eeRouter } from '../src/e2ee/router.ts';
import { register } from '../src/e2ee/auth.ts';
import { setSession, getSession } from '../src/e2ee/session.ts';
import { buildReopenedJobBlob } from '../src/e2ee/handlers/jobs.ts';
import { createAddonSdk, loadDeclarativeJobCards } from '../src/addons/sdk.ts';
import { upsertCustomer, upsertCustomerSubject, linkJobToCustomer, getJobCustomer } from '../src/e2ee/customers.ts';
import { resolveJobIntake } from '../src/invoice/intake.ts';
import { buildNewInvoice } from '../src/invoice/prefill.ts';
import { defaultSettings } from '../src/invoice/settings.ts';
import * as C from '../src/e2ee/crypto.ts';
import type { JobView } from '../src/e2ee/store.ts';

let passed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn();
    passed++;
    console.log('PASS ', name);
  } catch (e: any) {
    console.log('FAIL ', name, '\n      ', (e.stack || e.message).split('\n').slice(0, 4).join('\n       '));
    process.exitCode = 1;
  }
};

const page = async (method: string, path: string, body?: any) => {
  const init: any = { method, headers: { Authorization: 'Bearer ignored' } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  let json: any = null;
  try { json = await res.clone().json(); } catch {}
  return { status: res.status, json, res };
};

// ── 1. Pure unit tests on buildReopenedJobBlob ────────────────────────────────
await t('buildReopenedJobBlob: carries client & addon intake fields while clearing visit-specific data', () => {
  const source: JobView = {
    id: 'old-job-1',
    created_by: 'u1',
    is_archived: 1,
    start_date: '2026-01-10',
    end_date: '2026-01-11',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-12T00:00:00Z',
    role: 'owner',
    total_expenses: 450,
    total_income: 1200,
    title: 'Jane Doe — 2020 Ford F-150',
    description: 'Customer: Jane Doe\nPhone: (555) 234-5678\nGate Code: 4411\nNotes/Symptoms:\nFront brakes grinding\n\n### 🤖 AI Research\nOld research notes',
    mode: 'budget',
    ledger_type: 'client_job',
    client_name: 'Jane Doe',
    client_email: 'jane@example.com',
    client_phone: '(555) 234-5678',
    client_address: '123 Oak St, Richmond, VA 23220',
    job_rate: 85,
    invoice_notes: 'Thank you for your past visit!',
    invoice_tag: 'AUTO',
    invoice_seq: 1,
    invoice_number: 'AUTO-A00001',
    google_sync_expenses: 1,
    intake: {
      v: 1,
      source: 'api',
      externalRef: 'web-booking-999',
      receivedAt: '2026-01-01T00:00:00Z',
      contact: { name: 'Jane Doe', email: 'jane@example.com', phone: '+15552345678' },
      location: { raw: '123 Oak St, Richmond, VA 23220', street: '123 Oak St', city: 'Richmond', region: 'VA', postal: '23220', kind: 'customer_site' },
      services: ['Brake Pad Replacement', 'Oil Change'],
      vehicle: { year: 2020, make: 'Ford', model: 'F-150', engine: '3.5L EcoBoost', vin: '1FTEW1EP5LFA12345' },
      vehicles: [
        { id: 'veh-1', year: '2020', make: 'Ford', model: 'F-150', engine: '3.5L EcoBoost', vin: '1FTEW1EP5LFA12345', licensePlate: 'VA-9981', mileage: '84200' },
        { id: 'veh-2', year: '2018', make: 'Honda', model: 'Civic', vin: '2HGFC2F59JH500123', licensePlate: 'VA-2210', mileage: '61000' },
      ],
      fields: { vin: '1FTEW1EP5LFA12345', license_plate: 'VA-9981', mileage: '84200', bay_preference: 'Driveway' },
      partsPolicy: 'own-parts',
      symptoms: 'Front brakes grinding',
      preferred: { start: '2026-01-10', end: '2026-01-11', window: 'Morning' },
      quote: { hourlyRate: 85, baseFee: 45 },
      extra: { 'Gate Code': '4411', line1: 'Random old note' },
      warnings: [{ code: 'customer_parts', message: 'Old warning' }],
    },
  };

  const blob = buildReopenedJobBlob(source, { invoiceNumber: 'AUTO-A00002', nextSeq: 2 });

  assert.equal(blob.title, 'Jane Doe — 2020 Ford F-150');
  assert.equal(blob.description, null, 'old description and AI research should be cleared');
  assert.equal(blob.mode, 'budget');
  assert.equal(blob.ledger_type, 'client_job');
  assert.equal(blob.client_name, 'Jane Doe');
  assert.equal(blob.client_email, 'jane@example.com');
  assert.equal(blob.client_phone, '(555) 234-5678');
  assert.equal(blob.client_address, '123 Oak St, Richmond, VA 23220');
  assert.equal(blob.job_rate, 85);
  assert.equal(blob.invoice_notes, null);
  assert.equal(blob.invoice_tag, 'AUTO');
  assert.equal(blob.invoice_number, 'AUTO-A00002');
  assert.equal(blob.invoice_seq, 2);

  assert.ok(blob.intake, 'reusable intake should be carried over');
  assert.equal(blob.intake.contact.name, 'Jane Doe');
  assert.equal(blob.intake.contact.phone, '+15552345678');
  assert.equal(blob.intake.location?.city, 'Richmond');
  assert.equal(blob.intake.vehicle?.vin, '1FTEW1EP5LFA12345');
  assert.equal(blob.intake.vehicles?.length, 2);
  assert.equal(blob.intake.vehicles?.[1].vin, '2HGFC2F59JH500123');
  assert.equal(blob.intake.fields?.license_plate, 'VA-9981');
  assert.equal(blob.intake.fields?.bay_preference, 'Driveway');
  assert.equal(blob.intake.extra['Gate Code'], '4411');
  assert.equal(blob.intake.extra.line1, undefined, 'narrative lineN entries should not carry over');

  // Visit-specific intake fields must be blank/reset
  assert.deepEqual(blob.intake.services, []);
  assert.equal(blob.intake.symptoms, undefined);
  assert.equal(blob.intake.preferred, undefined);
  assert.equal(blob.intake.quote, undefined);
  assert.equal(blob.intake.externalRef, undefined);
  assert.equal(blob.intake.partsPolicy, 'unknown');
  assert.deepEqual(blob.intake.warnings, []);
});

await t('buildReopenedJobBlob: hydrates reusable info from description-only legacy archived jobs', () => {
  const legacySource: JobView = {
    id: 'legacy-1',
    created_by: 'u1',
    is_archived: 1,
    start_date: null,
    end_date: null,
    created_at: '2025-12-01T00:00:00Z',
    updated_at: '2025-12-01T00:00:00Z',
    role: 'owner',
    total_expenses: 0,
    total_income: 0,
    title: 'Legacy Client',
    description: 'Customer: Bob Smith\nPhone: 804-555-0199\nVehicle: 2019 Toyota Camry\nVIN: 4T1B11HK9KU123456\nServices: Oil Change',
    mode: 'budget',
    ledger_type: 'client_job',
    client_name: null,
    client_email: null,
    client_phone: null,
    client_address: null,
    intake: null,
    job_rate: 0,
    invoice_notes: null,
    invoice_tag: null,
    invoice_seq: 1,
    invoice_number: 'INV-A00001',
    google_sync_expenses: 0,
  };

  const blob = buildReopenedJobBlob(legacySource, { invoiceNumber: 'INV-A00002', nextSeq: 2 }, { title: 'Bob Smith — Return Visit' });
  assert.equal(blob.title, 'Bob Smith — Return Visit');
  assert.equal(blob.description, null);
  assert.equal(blob.client_name, 'Bob Smith');
  assert.equal(blob.client_phone, '(804) 555-0199');
  assert.equal(blob.intake?.vehicle?.make, 'Toyota');
  assert.equal(blob.intake?.vehicle?.model, 'Camry');
  assert.equal(blob.intake?.vehicle?.vin, '4T1B11HK9KU123456');
  assert.deepEqual(blob.intake?.services, []);
});

// ── 2. Full E2EE round-trip against the live test server ──────────────────────
installE2eeRouter();

const mkUser = async (prefix: string) => {
  const name = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const mnemonic = C.generateMnemonic();
  const out = await register({ username: name, email: `${name}@example.com`, password: 'correct horse battery staple', mnemonic });
  return { name, out, session: { ...getSession() } };
};

const owner = await mkUser('reopen_owner');
const outsider = await mkUser('reopen_other');
setSession({ ...owner.session });

await t('POST /api/jobs/:id/reopen: creates blank new job with client, addon intake, _job_card, and CRM link while keeping archived job intact', async () => {
  // 1. Create a job with client info, old description + AI notes, expenses, and wishlist
  const created = await page('POST', '/api/jobs', {
    title: 'Alex Rivera — F-150 Service',
    description: 'Customer: Alex Rivera\nPhone: (804) 555-0142\nServices: Alternator Replacement\nNotes/Symptoms:\nBattery draining overnight\n\n### 🤖 AI Research\nCheck alternator output',
    mode: 'budget',
    ledger_type: 'client_job',
    start_date: '2026-04-01',
    end_date: '2026-04-02',
    invoice_tag: 'AUTO',
    client_name: 'Alex Rivera',
    client_email: 'alex@example.com',
    client_phone: '(804) 555-0142',
    client_address: '450 Broad St, Richmond, VA 23219',
    job_rate: 95,
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const oldJobId: string = created.json.id;
  assert.equal(created.json.invoice_number, 'AUTO-A00001');

  // Add an expense and a wishlist item to the old job
  const fd = new FormData();
  fd.append('amount', '189.50');
  fd.append('description', 'OEM Alternator');
  fd.append('entry_type', 'expense');
  fd.append('date', '2026-04-01');
  assert.equal((await page('POST', `/api/jobs/${oldJobId}/expenses`, fd)).status, 200);
  assert.equal((await page('POST', `/api/jobs/${oldJobId}/wishlist`, { name: 'Serpentine belt', estimated_cost: 35 })).status, 200);

  // 2. Inject automotive addon data (intake + _job_card + visit-scoped records) AND a second addon's data
  const autoSdk = createAddonSdk('automotive', {
    permissions: ['jobs:read', 'jobs:write_intake', 'app_records:read_write'],
    sandbox: 2,
  });
  await autoSdk.jobs.updateIntake(oldJobId, {
    vehicles: [
      { id: 'veh-1', year: '2021', make: 'Ford', model: 'F-150', engine: '3.5L EcoBoost', vin: '1FTEW1EP5MFA12345', licensePlate: 'VA-AUTO1', mileage: '72450' },
    ],
    fields: { license_plate: 'VA-AUTO1', mileage: '72450', vin: '1FTEW1EP5MFA12345' },
  });
  await autoSdk.jobs.setAddonCard(oldJobId, {
    title: 'GE Automotive',
    subtitle: '2021 Ford F-150 3.5L EcoBoost',
    badges: [
      { label: 'VIN', value: '1FTEW1EP5MFA12345' },
      { label: 'Plate', value: 'VA-AUTO1' },
      { label: 'Odometer', value: '72,450 mi' },
    ],
    actionLabel: 'Open in GE Auto',
  });
  // Visit-scoped records that MUST NOT be copied to the reopened job
  await autoSdk.records.put({ scopeType: 'job', scopeId: oldJobId, recordType: 'job_status', data: { stage: 'completed', updated_at: new Date().toISOString() } });
  await autoSdk.records.put({ scopeType: 'job', scopeId: oldJobId, recordType: 'job_timer', data: { status: 'stopped', accumulatedMs: 5400000, segments: [] } });
  await autoSdk.records.put({ scopeType: 'job', scopeId: oldJobId, recordType: 'labor_log', data: { description: 'Replace alternator', hours: 1.5, rate: 95 } });

  const hvacSdk = createAddonSdk('hvac', {
    permissions: ['jobs:read', 'jobs:write_intake', 'app_records:read_write'],
    sandbox: 2,
  });
  await hvacSdk.jobs.updateIntake(oldJobId, { fields: { unit_serial: 'SN-88210-X' } });
  await hvacSdk.jobs.setAddonCard(oldJobId, {
    title: 'GE HVAC',
    subtitle: 'Carrier 3-Ton Heat Pump',
    badges: [{ label: 'Serial', value: 'SN-88210-X' }],
  });

  // 3. Link CRM customer + saved vehicle subject
  const customer = await upsertCustomer({
    displayName: 'Alex Rivera',
    email: 'alex@example.com',
    phone: '+18045550142',
    addresses: [{ id: 'a1', label: 'Primary', raw: '450 Broad St, Richmond, VA 23219', isDefault: true }],
  });
  const subject = await upsertCustomerSubject(customer.id, {
    kind: 'vehicle',
    schemaKey: 'automotive',
    fields: { year: '2021', make: 'Ford', model: 'F-150', vin: '1FTEW1EP5MFA12345', license_plate: 'VA-AUTO1' },
  });
  await linkJobToCustomer(oldJobId, customer.id, [subject.id]);

  // 4. Archive the old job
  assert.equal((await page('PATCH', `/api/jobs/${oldJobId}/archive`, { is_archived: true })).status, 200);
  const archivedCheck = await page('GET', `/api/jobs/${oldJobId}`);
  assert.equal(archivedCheck.json.is_archived, 1);

  // 5. Reopen as a brand-new blank job
  const reopened = await page('POST', `/api/jobs/${oldJobId}/reopen`, {});
  assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
  const newJob = reopened.json;
  assert.notEqual(newJob.id, oldJobId, 'must create a brand-new job id');
  assert.equal(newJob.is_archived, 0, 'new job must be active');
  assert.equal(newJob.invoice_number, 'AUTO-A00002', 'new job gets next sequential invoice number');
  assert.equal(newJob.copied_addon_cards, 2, 'both declarative addon cards should copy over');
  assert.equal(newJob.linked_customer, true, 'CRM customer link should copy over');

  // Verify old job is STILL archived and untouched
  const oldAfter = await page('GET', `/api/jobs/${oldJobId}`);
  assert.equal(oldAfter.json.is_archived, 1, 'old job must remain archived');
  assert.equal((await page('GET', `/api/jobs/${oldJobId}/expenses`)).json.length, 1);
  assert.equal((await page('GET', `/api/jobs/${oldJobId}/wishlist`)).json.length, 1);

  // Verify new job has a fresh E2EE key and is completely blank of transactions/notes/dates
  const oldKey = (await page('GET', `/api/jobs/${oldJobId}/keys`)).json.key;
  const newKey = (await page('GET', `/api/jobs/${newJob.id}/keys`)).json.key;
  assert.ok(oldKey && newKey && oldKey !== newKey, 'new job must use a fresh E2EE key');
  assert.equal((await page('GET', `/api/jobs/${newJob.id}/expenses`)).json.length, 0);
  assert.equal((await page('GET', `/api/jobs/${newJob.id}/wishlist`)).json.length, 0);
  assert.equal(newJob.description, null);
  assert.equal(newJob.start_date, null);
  assert.equal(newJob.end_date, null);

  // Verify client + automotive + second-addon intake data carried over
  assert.equal(newJob.client_name, 'Alex Rivera');
  assert.equal(newJob.client_email, 'alex@example.com');
  assert.equal(newJob.client_phone, '(804) 555-0142');
  assert.equal(newJob.client_address, '450 Broad St, Richmond, VA 23219');
  assert.equal(newJob.job_rate, 95);
  assert.equal(newJob.intake?.vehicle?.vin, '1FTEW1EP5MFA12345');
  assert.equal(newJob.intake?.vehicle?.make, 'Ford');
  assert.equal(newJob.intake?.vehicles?.[0]?.licensePlate, 'VA-AUTO1');
  assert.equal(newJob.intake?.vehicles?.[0]?.mileage, '72450');
  assert.equal(newJob.intake?.fields?.unit_serial, 'SN-88210-X');
  assert.deepEqual(newJob.intake?.services, []);
  assert.equal(newJob.intake?.symptoms, undefined);

  // Verify declarative addon cards decrypted cleanly under the new job's key
  const newCards = await loadDeclarativeJobCards(newJob.id);
  assert.equal(newCards.length, 2);
  const autoCard = newCards.find(c => c.addonId === 'automotive');
  const hvacCard = newCards.find(c => c.addonId === 'hvac');
  assert.equal(autoCard?.card.subtitle, '2021 Ford F-150 3.5L EcoBoost');
  assert.ok(autoCard?.card.badges?.some(b => b.label === 'VIN' && b.value === '1FTEW1EP5MFA12345'));
  assert.equal(hvacCard?.card.subtitle, 'Carrier 3-Ton Heat Pump');

  // Verify visit-scoped addon records did NOT copy over
  assert.equal((await autoSdk.records.list('job', newJob.id, 'job_status')).length, 0);
  assert.equal((await autoSdk.records.list('job', newJob.id, 'job_timer')).length, 0);
  assert.equal((await autoSdk.records.list('job', newJob.id, 'labor_log')).length, 0);

  // Verify CRM customer & saved subject link carried over
  const newCustLink = await getJobCustomer(newJob.id);
  assert.equal(newCustLink?.customer.id, customer.id);
  assert.deepEqual(newCustLink?.linkedSubjectIds, [subject.id]);

  // Verify Invoicing 2.0 prefill picks up all carried-over data on the new job
  const prefilled = buildNewInvoice({
    job: newJob,
    intake: resolveJobIntake(newJob),
    settings: defaultSettings(),
    docType: 'estimate',
  }).invoice;
  assert.equal(prefilled.customer.name, 'Alex Rivera');
  assert.equal(prefilled.customer.phone, '(804) 555-0142');
  assert.equal(prefilled.vehicle.vin, '1FTEW1EP5MFA12345');
  assert.equal(prefilled.vehicle.licensePlate, 'VA-AUTO1');
  assert.equal(prefilled.vehicle.mileage, '72450');

  // Verify outsider cannot reopen someone else's job
  setSession({ ...outsider.session });
  const denied = await page('POST', `/api/jobs/${oldJobId}/reopen`, {});
  assert.equal(denied.status, 404);
  setSession({ ...owner.session });
});

console.log(`\n${passed} reopen job tests passed`);
process.exit(process.exitCode || 0);
