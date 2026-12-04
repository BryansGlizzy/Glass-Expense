import assert from 'node:assert/strict';
import * as C from '../src/e2ee/crypto.ts';
import { call, registerUser, uuid } from './helpers.ts';

async function run() {
  const owner = await registerUser(`org_owner_${Date.now()}`);
  const tech = await registerUser(`org_tech_${Date.now()}`);

  // 1. Create an org with E2EE name + orgKey
  const orgId = uuid();
  const orgKey = C.generateOrgKey();
  const nameEnc = await C.encryptJson(orgKey, "Future's Automotive", C.aad.orgName(orgId));
  const selfWrappedOrgKey = await C.wrapOrgKeyForSelf(owner.keys.mk, orgKey);

  const createRes = await call('POST', '/api/v2/orgs', {
    token: owner.token,
    body: { id: orgId, name_enc: nameEnc, key: selfWrappedOrgKey, auto_adopt_jobs: true },
  });
  assert.equal(createRes.status, 200, `create org: ${JSON.stringify(createRes.json)}`);

  // 2. Owner generates an org invite; tech redeems it
  const invRes = await call('POST', `/api/v2/orgs/${orgId}/invites`, {
    token: owner.token,
    body: { role: 'technician' },
  });
  assert.equal(invRes.status, 200);
  assert.ok(invRes.json.token.startsWith('oi_'));

  const redeemRes = await call('POST', '/api/v2/org-invites/redeem', {
    token: tech.token,
    body: { token: invRes.json.token },
  });
  assert.equal(redeemRes.status, 200);
  assert.equal(redeemRes.json.status, 'pending');

  // 3. Owner approves tech by ECDH-wrapping orgKey for tech's public key
  const wrappedOrgForTech = await C.wrapOrgKeyForMember(
    owner.keys.privateKeyPkcs8,
    tech.keys.publicKey,
    orgId,
    orgKey,
  );
  const approveRes = await call('PUT', `/api/v2/orgs/${orgId}/members/${tech.id}/key`, {
    token: owner.token,
    body: { encrypted_key: wrappedOrgForTech },
  });
  assert.equal(approveRes.status, 200);

  // Tech lists orgs and decrypts org name
  const techOrgs = await call('GET', '/api/v2/orgs', { token: tech.token });
  assert.equal(techOrgs.status, 200);
  assert.equal(techOrgs.json.length, 1);
  const orgRow = techOrgs.json[0];
  assert.equal(orgRow.status, 'active');
  const unwrappedOrgKey = await C.unwrapOrgKeyFromMember(
    tech.keys.privateKeyPkcs8,
    orgRow.wrapper_public_key,
    orgId,
    orgRow.encrypted_org_key,
  );
  const decryptedOrgName = await C.decryptJson<string>(unwrappedOrgKey, orgRow.name_enc, C.aad.orgName(orgId));
  assert.equal(decryptedOrgName, "Future's Automotive");

  // 4. Auto-adopt on Client Job creation: owner creates Job with member_keys
  const clientJobId = uuid();
  const clientJobKey = C.generateJobKey();
  const clientJobEnc = await C.encryptJson(
    clientJobKey,
    { title: '2019 Ford F-150 Brakes', mode: 'budget', ledger_type: 'client_job' },
    C.aad.job(clientJobId),
  );
  const wrappedJobForTech = await C.wrapJobKeyForMember(
    owner.keys.privateKeyPkcs8,
    tech.keys.publicKey,
    clientJobId,
    clientJobKey,
  );
  const jobCreate = await call('POST', '/api/v2/jobs', {
    token: owner.token,
    body: {
      id: clientJobId,
      enc: clientJobEnc,
      key: await C.wrapJobKeyForSelf(owner.keys.mk, clientJobKey),
      org_id: orgId,
      member_keys: [{ user_id: tech.id, encrypted_key: wrappedJobForTech }],
    },
  });
  assert.equal(jobCreate.status, 200);

  // 5. Per-ledger access control: create Vehicle ledger (assigned) + Overhead ledger (NOT assigned)
  const vehicleLedgerId = uuid();
  const vehicleKey = C.generateJobKey();
  await call('POST', '/api/v2/jobs', {
    token: owner.token,
    body: {
      id: vehicleLedgerId,
      enc: await C.encryptJson(vehicleKey, { title: 'Service Truck #1', mode: 'expense', ledger_type: 'vehicle' }, C.aad.job(vehicleLedgerId)),
      key: await C.wrapJobKeyForSelf(owner.keys.mk, vehicleKey),
      org_id: orgId,
    },
  });

  const overheadLedgerId = uuid();
  const overheadKey = C.generateJobKey();
  await call('POST', '/api/v2/jobs', {
    token: owner.token,
    body: {
      id: overheadLedgerId,
      enc: await C.encryptJson(overheadKey, { title: 'Shop Overhead & Taxes', mode: 'expense', ledger_type: 'overhead' }, C.aad.job(overheadLedgerId)),
      key: await C.wrapJobKeyForSelf(owner.keys.mk, overheadKey),
      org_id: orgId,
    },
  });

  // Assign ONLY Vehicle ledger to tech
  const assignRes = await call('POST', `/api/v2/orgs/${orgId}/assignments`, {
    token: owner.token,
    body: {
      job_id: vehicleLedgerId,
      user_id: tech.id,
      encrypted_job_key: await C.wrapJobKeyForMember(owner.keys.privateKeyPkcs8, tech.keys.publicKey, vehicleLedgerId, vehicleKey),
    },
  });
  assert.equal(assignRes.status, 200);

  // Tech should see Client Job + Vehicle Ledger, and MUST NOT see Overhead Ledger
  const techJobs = await call('GET', '/api/v2/jobs', { token: tech.token });
  const techJobIds = new Set(techJobs.json.map((j: any) => j.id));
  assert.ok(techJobIds.has(clientJobId), 'Tech should have auto-adopted Client Job');
  assert.ok(techJobIds.has(vehicleLedgerId), 'Tech should have assigned Vehicle Ledger');
  assert.ok(!techJobIds.has(overheadLedgerId), 'Tech MUST NOT see unassigned Overhead Ledger');

  // 6. Removing tech revokes org-assigned job access
  const removeRes = await call('DELETE', `/api/v2/orgs/${orgId}/members/${tech.id}`, { token: owner.token });
  assert.equal(removeRes.status, 200);
  const techJobsAfter = await call('GET', '/api/v2/jobs', { token: tech.token });
  assert.equal(techJobsAfter.json.length, 0, 'Removed tech should lose access to org-assigned jobs/ledgers');

  console.log('✓ orgs.e2ee.test.ts passed');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
