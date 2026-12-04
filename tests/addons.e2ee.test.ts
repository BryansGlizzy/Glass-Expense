import assert from 'node:assert/strict';
import * as C from '../src/e2ee/crypto.ts';
import { call, registerUser, uuid } from './helpers.ts';

async function run() {
  const owner = await registerUser(`addon_owner_${Date.now()}`);
  const outsider = await registerUser(`addon_outsider_${Date.now()}`);

  // 1. Addon discovery & standalone PWA manifest (hello-addon loaded via GE_LOCAL_ADDONS)
  const listRes = await call('GET', '/api/v2/addons', { token: owner.token });
  assert.equal(listRes.status, 200);
  const hello = listRes.json.addons.find((a: any) => a.id === 'hello');
  assert.ok(hello, 'hello-addon should be discovered via GE_LOCAL_ADDONS');
  assert.equal(hello.routePrefix, '/apps/hello');
  assert.equal(hello.enabled, true);
  assert.equal(hello.hasServerApi, true);

  // Per-addon PWA manifest
  const manifestRes = await call('GET', '/apps/hello/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.json.start_url, '/apps/hello');
  assert.equal(manifestRes.json.scope, '/apps/hello');
  assert.equal(manifestRes.json.display, 'standalone');

  // Sandboxed static serving: client entry allowed, server entry blocked (403)
  const clientRes = await call('GET', '/addons/hello/dist/client/index.js');
  assert.equal(clientRes.status, 200);
  const serverBlocked = await call('GET', '/addons/hello/dist/server/index.js');
  assert.equal(serverBlocked.status, 403, 'Addon server code must never be served statically');

  // Addon server router: authenticated ping works, unauthenticated rejected (401)
  const pingUnauth = await call('GET', '/api/addons/hello/ping');
  assert.equal(pingUnauth.status, 401);
  const pingOk = await call('GET', '/api/addons/hello/ping', { token: owner.token });
  assert.equal(pingOk.status, 200);
  assert.deepEqual(pingOk.json, { ok: true, addonId: 'hello' });

  // 2. Encrypted job_attachments: upload, list, download, outsider rejected, delete
  const jobId = uuid();
  const jobKey = C.generateJobKey();
  await call('POST', '/api/v2/jobs', {
    token: owner.token,
    body: {
      id: jobId,
      enc: await C.encryptJson(jobKey, { title: '2021 Tacoma', mode: 'budget', ledger_type: 'client_job' }, C.aad.job(jobId)),
      key: await C.wrapJobKeyForSelf(owner.keys.mk, jobKey),
    },
  });

  const attId = uuid();
  const plainBytes = new TextEncoder().encode('fake-encrypted-vin-photo-bytes');
  const sealedBytes = await C.seal(await C.cachedAesKey(jobKey), plainBytes);
  const form = new FormData();
  form.append('id', attId);
  form.append('app_id', 'automotive');
  form.append('category', 'vin');
  form.append('mime_enc', await C.encryptJson(jobKey, 'image/jpeg', C.aad.attachmentMime(jobId, attId)));
  form.append('meta_enc', await C.encryptJson(jobKey, { caption: 'Windshield VIN' }, C.aad.attachmentMeta(jobId, attId)));
  form.append('file', new Blob([sealedBytes], { type: 'application/octet-stream' }), 'vin.bin');

  const upRes = await call('POST', `/api/v2/jobs/${jobId}/attachments`, { token: owner.token, form });
  assert.equal(upRes.status, 200, `upload attachment: ${JSON.stringify(upRes.json)}`);
  assert.equal(upRes.json.category, 'vin');

  const attList = await call('GET', `/api/v2/jobs/${jobId}/attachments`, { token: owner.token });
  assert.equal(attList.status, 200);
  assert.equal(attList.json.length, 1);

  const filename = upRes.json.file_url.split('/').pop();
  const dlOwner = await call('GET', `/api/v2/attachments/${filename}`, { token: owner.token });
  assert.equal(dlOwner.status, 200);
  const decryptedBytes = await C.open(await C.cachedAesKey(jobKey), dlOwner.bytes);
  assert.equal(new TextDecoder().decode(decryptedBytes), 'fake-encrypted-vin-photo-bytes');

  const dlOutsider = await call('GET', `/api/v2/attachments/${filename}`, { token: outsider.token });
  assert.equal(dlOutsider.status, 404, 'Outsider must not download job attachment');

  // 3. Generic E2EE app_records: user scope + job scope + outsider blocked
  const tripId = uuid();
  const tripData = { miles: 24.6, start: 'Shop', dest: '123 Main St, VA', jobId };
  const tripEnc = await C.encryptJson(owner.keys.udk, tripData, C.aad.appRecord('automotive', 'user', owner.id, tripId));
  const putTrip = await call('PUT', `/api/v2/app-records/${tripId}`, {
    token: owner.token,
    body: { app_id: 'automotive', record_type: 'mileage_trip', scope_type: 'user', scope_id: owner.id, enc: tripEnc },
  });
  assert.equal(putTrip.status, 200);

  const listTrips = await call('GET', `/api/v2/app-records?app_id=automotive&scope_type=user&scope_id=${owner.id}&record_type=mileage_trip`, { token: owner.token });
  assert.equal(listTrips.status, 200);
  assert.equal(listTrips.json.length, 1);
  const decTrip = await C.decryptJson<typeof tripData>(owner.keys.udk, listTrips.json[0].enc, C.aad.appRecord('automotive', 'user', owner.id, tripId));
  assert.equal(decTrip.miles, 24.6);

  const outsiderTrips = await call('GET', `/api/v2/app-records?app_id=automotive&scope_type=user&scope_id=${owner.id}`, { token: outsider.token });
  assert.equal(outsiderTrips.status, 403, 'Outsider must not read another user app_records');

  // Clean up attachment
  const delAtt = await call('DELETE', `/api/v2/jobs/${jobId}/attachments/${attId}`, { token: owner.token });
  assert.equal(delAtt.status, 200);

  console.log('✓ addons.e2ee.test.ts passed');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
