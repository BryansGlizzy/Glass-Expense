import './shim.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { call } from './helpers.ts';
import { installE2eeRouter } from '../src/e2ee/router.ts';
import { register } from '../src/e2ee/auth.ts';
import { getSession, invalidate, ensureJobKeys } from '../src/e2ee/session.ts';
import { syncAgentBundles } from '../src/e2ee/agent.ts';
import * as C from '../src/e2ee/crypto.ts';
import {
  listCustomers,
  upsertCustomer,
  upsertCustomerSubject,
  linkJobToCustomer,
  getJobCustomer,
  listCustomerJobHistory,
} from '../src/e2ee/customers.ts';

const DATA_DIR = process.env.DATA_DIR!;
let passed = 0;
const t = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    passed++;
    console.log('PASS ', name);
  } catch (e: any) {
    console.log('FAIL ', name, '\n      ', (e.stack || e.message).split('\n').slice(0, 6).join('\n       '));
    process.exitCode = 1;
  }
};

const page = async (method: string, path: string, body?: any) => {
  const init: any = { method, headers: { Authorization: `Bearer ${getSession().token}` } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(path, init);
  return { status: res.status, json: await res.json().catch(() => null) };
};

const agent = (key: string, method: string, path: string, body?: any) =>
  call(method, `/api/agent/v1${path}`, { apiKey: key, body });

const portal = (key: string, method: string, path: string, opts: { body?: any; bearer?: string } = {}) =>
  call(method, `/api/portal/v1${path}`, {
    headers: { 'x-portal-key': key },
    token: opts.bearer,
    body: opts.body,
  });

installE2eeRouter();
await register({
  username: 'crmowner',
  email: 'crmowner@example.com',
  password: 'correct horse battery staple',
  mnemonic: C.generateMnemonic(),
});
{
  const w = new Database(`${DATA_DIR}/data.db`);
  w.prepare("UPDATE users SET plan='pro' WHERE username='crmowner'").run();
  w.close();
}

const makeKey = async (name: string, agentOpts?: any) => {
  const r = await page('POST', '/api/keys', { name, ...(agentOpts ? { agent: agentOpts } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { id: r.json.key.id as string, header: r.json.headerKey as string, full: r.json.rawKey as string };
};

await t('crypto parity: browser deriveCrmKeys/deriveCustomerKey/blindIndexHash match server-crypto byte-for-byte', async () => {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123456789abcdef';
  }
  const SC = await import('../server/server-crypto.ts');
  const mk = getSession().keys.masterKey;
  const { crmKey, crmIndexKey } = await C.deriveCrmKeys(mk);
  const custId = crypto.randomUUID();
  const browserCustKey = await C.deriveCustomerKey(crmKey, custId);
  const serverCustKey = SC.deriveCustomerKeyServer(Buffer.from(crmKey), custId);
  assert.equal(Buffer.from(browserCustKey).toString('hex'), serverCustKey.toString('hex'));

  const browserHash = await C.blindIndexHash(crmIndexKey, 'Alice@Example.com');
  const serverHash = SC.blindIndexHashServer(Buffer.from(crmIndexKey), 'alice@example.com');
  assert.equal(browserHash, serverHash);
});

await t('browser E2EE CRM: upsert customer + subject + job link, zero plaintext PII in SQLite', async () => {
  const jobRes = await page('POST', '/api/jobs', { title: 'Brake Service - Direct', client_name: 'Maya Direct' });
  assert.equal(jobRes.status, 200, JSON.stringify(jobRes.json));
  const jobId = jobRes.json.id as string;

  const c = await upsertCustomer({
    displayName: 'Maya Direct',
    email: 'maya.direct@example.com',
    phone: '+15550109988',
    privateNotes: 'SUPER SECRET SHOP NOTE',
    tags: ['vip'],
  });
  const subj = await upsertCustomerSubject(c.id, {
    kind: 'vehicle',
    schemaKey: 'automotive',
    fields: { year: '2021', make: 'Subaru', model: 'Outback', vin: '4S4BTACC1M3123456', mileage: '41200' },
  });
  await linkJobToCustomer(jobId, c.id, [subj.id]);

  const loaded = await getJobCustomer(jobId);
  assert.ok(loaded, 'getJobCustomer returned linked customer');
  assert.equal(loaded.customer.displayName, 'Maya Direct');
  assert.equal(loaded.subjects.length, 1);
  assert.equal(loaded.subjects[0].fields.vin, '4S4BTACC1M3123456');

  const history = await listCustomerJobHistory(c.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].jobId, jobId);

  // Verify SQLite holds NO plaintext email, phone, VIN, or private notes
  const db = new Database(`${DATA_DIR}/data.db`, { readonly: true });
  const cRow = db.prepare('SELECT enc, email_hash, phone_hash FROM customers WHERE id = ?').get(c.id) as any;
  const sRow = db.prepare('SELECT enc FROM customer_subjects WHERE id = ?').get(subj.id) as any;
  db.close();
  assert.ok(cRow.enc.startsWith('v2.'));
  assert.ok(!cRow.enc.includes('maya.direct@example.com'));
  assert.ok(!cRow.enc.includes('SUPER SECRET SHOP NOTE'));
  assert.ok(sRow.enc.startsWith('v2.'));
  assert.ok(!sRow.enc.includes('4S4BTACC1M3123456'));
});

const level1Key = await makeKey('portal-level1', {
  access: 'write',
  all_jobs: true,
  invoices: 'read',
  customers: 'write',
  portal_level: 'level1',
  auto_save_customers: false,
});

const level2Key = await makeKey('portal-level2', {
  access: 'write',
  all_jobs: true,
  invoices: 'finalize',
  customers: 'write',
  portal_level: 'level2',
  auto_save_customers: false,
});

await t('guest bookings respect opt-in default (save_customer: false creates NO customer; true creates Customer + Subject; returning guest links silently)', async () => {
  // 1. Brand-new visitor, save_customer omitted/false -> NO customer created
  const g1 = await agent(level1Key.header, 'POST', '/jobs', {
    title: 'Guest No-Save Job',
    client_name: 'Transient Guest',
    client_email: 'transient@example.com',
    client_phone: '5550101111',
    vehicle: { year: 2019, make: 'Honda', model: 'Civic' },
    save_customer: false,
  });
  assert.equal(g1.status, 201, JSON.stringify(g1.json));
  const listAfterG1 = await agent(level1Key.header, 'GET', '/customers');
  assert.equal(listAfterG1.status, 200);
  assert.ok(!listAfterG1.json.some((c: any) => c.email === 'transient@example.com'), 'opt-in false must not create customer');

  // 2. Guest opts in (save_customer: true) -> creates Customer + Vehicle Subject
  const g2 = await agent(level2Key.header, 'POST', '/jobs', {
    title: 'Opt-In First Visit',
    client_name: 'Riley Returning',
    client_email: 'riley@example.com',
    client_phone: '5550102222',
    client_address: '42 Maple St, Austin, TX 78701',
    vehicle: { year: 2020, make: 'Ford', model: 'F-150', engine: '3.5L EcoBoost' },
    services: ['Front Brakes'],
    save_customer: true,
  });
  assert.equal(g2.status, 201, JSON.stringify(g2.json));
  const listAfterG2 = await agent(level2Key.header, 'GET', '/customers?q=riley');
  assert.equal(listAfterG2.json.length, 1);
  assert.equal(listAfterG2.json[0].subjects.length, 1);
  assert.equal(listAfterG2.json[0].subjects[0].fields.make, 'Ford');

  // 3. Returning guest books WITHOUT logging in and WITHOUT save_customer: true -> silently links, leaks nothing
  const g3 = await agent(level2Key.header, 'POST', '/jobs', {
    title: 'Returning Unauth Booking',
    client_name: 'Riley Returning',
    client_email: 'riley@example.com',
    client_phone: '5550102222',
    services: ['Oil Change'],
    save_customer: false,
  });
  assert.equal(g3.status, 201);
  assert.equal(g3.json.subjects, undefined, 'unauthenticated job creation must not leak saved subjects');
  const db = new Database(`${DATA_DIR}/data.db`, { readonly: true });
  const row = db.prepare('SELECT customer_id FROM jobs WHERE id = ?').get(g3.json.id) as any;
  db.close();
  assert.equal(row.customer_id, listAfterG2.json[0].id, 'existing customer silently linked by blind index');
});

let rileyToken = '';
let rileyRefresh = '';
let rileyCustomerId = '';
let rileyVehicleId = '';

await t('Portal Auth: config, signup (caller delivery), verify-email claims existing guest Customer & Subjects, strips privateNotes', async () => {
  const cfg = await portal(level2Key.header, 'GET', '/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.portal_level, 'level2');
  assert.ok(cfg.json.capabilities.includes('portal:documents'));

  // Add privateNotes on Riley from owner side first, to confirm portal NEVER leaks it
  const customers = await listCustomers();
  const riley = customers.find(c => c.email === 'riley@example.com');
  assert.ok(riley, 'owner browser decrypts Riley created by agent key');
  rileyCustomerId = riley.id;
  await upsertCustomer({ id: riley.id, privateNotes: 'DO NOT SHOW TO RILEY', tags: ['secret-tag'] });

  // Signup with delivery: 'caller'
  const su = await portal(level2Key.header, 'POST', '/auth/signup', {
    body: {
      email: 'riley@example.com',
      password: 'RileyStrongPassword123!',
      displayName: 'Riley Returning',
      delivery: 'caller',
    },
  });
  assert.equal(su.status, 201, JSON.stringify(su.json));
  assert.equal(su.json.verification_required, true);
  assert.match(su.json.code, /^\d{6}$/);

  // Verify email -> claims existing guest Customer + saved 2020 Ford F-150!
  const ver = await portal(level2Key.header, 'POST', '/auth/verify-email', {
    body: {
      email: 'riley@example.com',
      code: su.json.code,
    },
  });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  assert.ok(ver.json.access_token);
  assert.ok(ver.json.refresh_token);
  assert.equal(ver.json.customer.id, rileyCustomerId, 'claimed existing guest customer record');
  assert.equal(ver.json.customer.privateNotes, undefined, 'privateNotes stripped from portal');
  assert.equal(ver.json.customer.tags, undefined, 'tags stripped from portal');
  assert.equal(ver.json.subjects.length, 1);
  assert.equal(ver.json.subjects[0].fields.model, 'F-150');

  rileyToken = ver.json.access_token;
  rileyRefresh = ver.json.refresh_token;
  rileyVehicleId = ver.json.subjects[0].id;
});

await t('Portal Auth: password login, OTP login, refresh rotation, and password reset token revocation', async () => {
  // Password login
  const lg = await portal(level2Key.header, 'POST', '/auth/login', {
    body: {
      email: 'riley@example.com',
      password: 'RileyStrongPassword123!',
    },
  });
  assert.equal(lg.status, 200, JSON.stringify(lg.json));
  assert.ok(lg.json.access_token);

  // Wrong password rejected
  const badLg = await portal(level2Key.header, 'POST', '/auth/login', {
    body: {
      email: 'riley@example.com',
      password: 'WrongPassword123!',
    },
  });
  assert.equal(badLg.status, 401);

  // Passwordless OTP flow
  const otpReq = await portal(level2Key.header, 'POST', '/auth/otp/request', {
    body: {
      email: 'riley@example.com',
      delivery: 'caller',
    },
  });
  assert.equal(otpReq.status, 200);
  assert.match(otpReq.json.code, /^\d{6}$/);
  const otpVer = await portal(level2Key.header, 'POST', '/auth/otp/verify', {
    body: {
      email: 'riley@example.com',
      code: otpReq.json.code,
    },
  });
  assert.equal(otpVer.status, 200);
  assert.equal(otpVer.json.customer.id, rileyCustomerId);

  // Refresh rotation
  const ref = await portal(level2Key.header, 'POST', '/auth/refresh', { body: { refresh_token: rileyRefresh } });
  assert.equal(ref.status, 200);
  const rotatedRefresh = ref.json.refresh_token as string;
  assert.notEqual(rotatedRefresh, rileyRefresh);

  // Password reset revokes all refresh tokens
  const forgot = await portal(level2Key.header, 'POST', '/auth/password/forgot', {
    body: {
      email: 'riley@example.com',
      delivery: 'caller',
    },
  });
  assert.equal(forgot.status, 200);
  const reset = await portal(level2Key.header, 'POST', '/auth/password/reset', {
    body: {
      email: 'riley@example.com',
      code: forgot.json.code,
      newPassword: 'BrandNewPassword456!',
    },
  });
  assert.equal(reset.status, 200);

  const staleRef = await portal(level2Key.header, 'POST', '/auth/refresh', { body: { refresh_token: rotatedRefresh } });
  assert.equal(staleRef.status, 401, 'refresh token revoked after password reset');

  // Re-login with new password
  const relogin = await portal(level2Key.header, 'POST', '/auth/login', {
    body: {
      email: 'riley@example.com',
      password: 'BrandNewPassword456!',
    },
  });
  assert.equal(relogin.status, 200);
  rileyToken = relogin.json.access_token;
});

let portalBookingJobId = '';
let draftEstimateId = '';
let finalizedInvoiceId = '';

await t('Level 1 vs Level 2: Subject CRUD, 1-Tap Booking, stage visibility & Receipt PDF streaming + draft blocking', async () => {
  // Add a 2nd vehicle via Portal Level 1
  const addSubj = await portal(level1Key.header, 'POST', '/subjects', {
    bearer: rileyToken,
    body: {
      kind: 'vehicle',
      schemaKey: 'automotive',
      fields: { year: '2022', make: 'Toyota', model: 'RAV4', mileage: '21500' },
    },
  });
  assert.equal(addSubj.status, 201, JSON.stringify(addSubj.json));
  const secondVehicleId = addSubj.json.id as string;

  // 1-Tap Multi-Vehicle Booking via Portal
  const bk = await portal(level1Key.header, 'POST', '/bookings', {
    bearer: rileyToken,
    body: {
      subject_ids: [rileyVehicleId, secondVehicleId],
      services: ['Oil Change', 'Tire Rotation'],
      preferred: { start: '2026-08-15', window: 'Morning' },
      symptoms: 'Both cars in driveway',
    },
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  assert.equal(bk.json.subjects.length, 2);
  portalBookingJobId = bk.json.id;

  // Owner browser adopts the portal-created job key and syncs it to all `all_jobs` agent keys (e.g. level2Key)
  invalidate('');
  await ensureJobKeys(true);
  await syncAgentBundles();

  // Create a Draft Estimate (unshared) and a Finalized Invoice on this job via agent API
  const est = await agent(level2Key.header, 'POST', `/jobs/${portalBookingJobId}/invoices`, {
    external_ref: 'est-draft-1',
    invoice: {
      laborItems: [{ description: 'Oil Change', hours: 1, rate: 80 }],
    },
  });
  assert.equal(est.status, 201, JSON.stringify(est.json));
  draftEstimateId = est.json.id;

  const est2 = await agent(level2Key.header, 'POST', `/jobs/${portalBookingJobId}/invoices`, {
    external_ref: 'inv-final-2',
    invoice: {
      laborItems: [{ description: 'Multi-Vehicle Service', hours: 1.5, rate: 90 }],
    },
  });
  assert.equal(est2.status, 201, JSON.stringify(est2.json));
  finalizedInvoiceId = est2.json.id;
  const conf = await agent(level2Key.header, 'POST', `/invoices/${finalizedInvoiceId}/confirm`, { note: 'Ready for customer' });
  assert.equal(conf.status, 200, JSON.stringify(conf.json));

  // Level 1 key: GET /bookings returns appointments WITHOUT documents, and blocks /documents/:id/pdf with 403
  const l1Bookings = await portal(level1Key.header, 'GET', '/bookings', { bearer: rileyToken });
  assert.equal(l1Bookings.status, 200);
  const l1Match = l1Bookings.json.find((b: any) => b.id === portalBookingJobId);
  assert.ok(l1Match);
  assert.equal(l1Match.documents, undefined, 'Level 1 key must not expose billing documents');
  assert.equal(l1Match.stage, undefined, 'Level 1 key must not expose live job stage');

  const l1Pdf = await portal(level1Key.header, 'GET', `/documents/${finalizedInvoiceId}/pdf`, { bearer: rileyToken });
  assert.equal(l1Pdf.status, 403, 'Level 1 key must reject PDF downloads');

  // Level 2 key: GET /bookings includes ONLY the finalized invoice (NOT unshared draft estimate)
  const l2Bookings = await portal(level2Key.header, 'GET', '/bookings', { bearer: rileyToken });
  assert.equal(l2Bookings.status, 200);
  const l2Match = l2Bookings.json.find((b: any) => b.id === portalBookingJobId);
  assert.ok(l2Match);
  assert.equal(l2Match.documents.length, 1, 'only finalized/paid/shared documents listed');
  assert.equal(l2Match.documents[0].id, finalizedInvoiceId);

  // Level 2 key blocks unshared draft estimate PDF with 403
  const draftPdf = await portal(level2Key.header, 'GET', `/documents/${draftEstimateId}/pdf`, { bearer: rileyToken });
  assert.equal(draftPdf.status, 403, 'unshared draft estimate must not be downloadable');

  // Level 2 key streams valid PDF bytes for finalized invoice!
  const finalPdf = await portal(level2Key.header, 'GET', `/documents/${finalizedInvoiceId}/pdf`, { bearer: rileyToken });
  assert.equal(finalPdf.status, 200, `expected 200 PDF, got ${finalPdf.status}`);
  assert.match(finalPdf.headers.get('content-type') || '', /application\/pdf/i);
  const pdfHeader = new TextDecoder().decode(finalPdf.bytes.slice(0, 5));
  assert.equal(pdfHeader, '%PDF-', 'valid PDF header streamed');

  // Make sure browser owner can adopt the portal-created job key cleanly
  invalidate('');
  await ensureJobKeys(true);
  const ownerJobs = (await page('GET', '/api/jobs')).json;
  assert.ok(ownerJobs.some((j: any) => j.id === portalBookingJobId), 'owner browser adopts portal booking job');
});

console.log(`\n${passed} CRM & Customer Portal tests passed`);
