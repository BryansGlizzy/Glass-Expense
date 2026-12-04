import * as C from './crypto';
import { api, getSession, requireJobKey, invalidate } from './session';
import { uuid } from './store';

export type OrgRole = 'owner' | 'admin' | 'technician';

export interface OrgView {
  id: string;
  name: string;
  owner_id: string;
  owner_name?: string;
  role: OrgRole;
  status: 'pending' | 'active';
  auto_adopt_jobs: boolean;
  member_count: number;
  pending_count: number;
  created_at: string;
  updated_at: string;
  locked?: boolean;
}

export interface OrgMemberView {
  user_id: string;
  username: string;
  email: string | null;
  public_key: string | null;
  fingerprint: string | null;
  role: OrgRole;
  status: 'pending' | 'active';
  has_key: boolean;
  joined_at: string;
}

export interface OrgAssignmentView {
  job_id: string;
  user_id: string;
  org_id: string;
  assigned_by: string;
  assigned_at: string;
  username: string;
  role: OrgRole | null;
}

const orgKeyCache = new Map<string, Uint8Array>();

export async function getOrgKey(orgId: string): Promise<Uint8Array | null> {
  const cached = orgKeyCache.get(orgId);
  if (cached) return cached;
  const rows = await api<any[]>('GET', '/api/v2/orgs');
  const row = rows.find(r => r.id === orgId);
  return row ? unwrapOrgKeyRow(row) : null;
}

async function unwrapOrgKeyRow(row: any): Promise<Uint8Array | null> {
  const cached = orgKeyCache.get(row.id);
  if (cached) return cached;
  if (!row.encrypted_org_key) return null;
  const s = getSession();
  try {
    const raw = row.wrapped_by && row.wrapper_public_key
      ? await C.unwrapOrgKeyFromMember(s.keys.privateKeyPkcs8, row.wrapper_public_key, row.id, row.encrypted_org_key)
      : await C.unwrapOrgKeyForSelf(s.keys.mk, row.encrypted_org_key);
    orgKeyCache.set(row.id, raw);
    return raw;
  } catch {
    return null;
  }
}

export async function listOrgs(): Promise<OrgView[]> {
  const rows = await api<any[]>('GET', '/api/v2/orgs');
  const out: OrgView[] = [];
  for (const r of rows) {
    const key = await unwrapOrgKeyRow(r);
    let name = r.status === 'pending' ? '🔒 Waiting for approval' : '🔒 Locked organization';
    let locked = true;
    if (key && r.name_enc) {
      try {
        name = await C.decryptJson<string>(key, r.name_enc, C.aad.orgName(r.id));
        locked = false;
      } catch { /* stay locked */ }
    }
    out.push({
      id: r.id,
      name,
      owner_id: r.owner_id,
      owner_name: r.owner_name,
      role: r.role,
      status: r.status,
      auto_adopt_jobs: Boolean(r.auto_adopt_jobs),
      member_count: Number(r.member_count) || 0,
      pending_count: Number(r.pending_count) || 0,
      created_at: r.created_at,
      updated_at: r.updated_at,
      locked,
    });
  }
  return out;
}

export async function createOrg(name: string, autoAdoptJobs = false): Promise<OrgView> {
  const trimmed = name.trim().slice(0, 120);
  if (!trimmed) throw new Error('Organization name is required');
  const s = getSession();
  const id = uuid();
  const orgKey = C.generateOrgKey();
  const nameEnc = await C.encryptJson(orgKey, trimmed, C.aad.orgName(id));
  const key = await C.wrapOrgKeyForSelf(s.keys.mk, orgKey);
  await api('POST', '/api/v2/orgs', { body: { id, name_enc: nameEnc, key, auto_adopt_jobs: autoAdoptJobs } });
  orgKeyCache.set(id, orgKey);
  const all = await listOrgs();
  return all.find(o => o.id === id)!;
}

export async function updateOrg(orgId: string, patch: { name?: string; auto_adopt_jobs?: boolean }): Promise<void> {
  const body: any = {};
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim().slice(0, 120);
    if (!trimmed) throw new Error('Organization name cannot be empty');
    const orgs = await api<any[]>('GET', '/api/v2/orgs');
    const row = orgs.find(r => r.id === orgId);
    const key = row ? await unwrapOrgKeyRow(row) : null;
    if (!key) throw new Error('Organization key is not available');
    body.name_enc = await C.encryptJson(key, trimmed, C.aad.orgName(orgId));
  }
  if (patch.auto_adopt_jobs !== undefined) {
    body.auto_adopt_jobs = Boolean(patch.auto_adopt_jobs);
  }
  await api('PATCH', `/api/v2/orgs/${orgId}`, { body });
}

export async function deleteOrg(orgId: string): Promise<void> {
  await api('DELETE', `/api/v2/orgs/${orgId}`);
  orgKeyCache.delete(orgId);
  invalidate('jobs');
}

export async function listOrgMembers(orgId: string): Promise<OrgMemberView[]> {
  const rows = await api<any[]>('GET', `/api/v2/orgs/${orgId}/members`);
  const out: OrgMemberView[] = [];
  for (const r of rows) {
    out.push({
      user_id: r.user_id,
      username: r.username,
      email: r.email ?? null,
      public_key: r.public_key ?? null,
      fingerprint: r.public_key ? await C.fingerprint(r.public_key) : null,
      role: r.role,
      status: r.status,
      has_key: Boolean(r.has_key),
      joined_at: r.joined_at,
    });
  }
  return out;
}

export async function createOrgInvite(orgId: string, role: 'technician' | 'admin' = 'technician'): Promise<{ token: string; role: string; expires_at: string }> {
  return api('POST', `/api/v2/orgs/${orgId}/invites`, { body: { role } });
}

export async function revokeOrgInvites(orgId: string): Promise<void> {
  await api('DELETE', `/api/v2/orgs/${orgId}/invites`);
}

export async function redeemOrgInvite(token: string): Promise<{ org_id: string; role: string; status: string }> {
  return api('POST', '/api/v2/org-invites/redeem', { body: { token: token.trim() } });
}

export async function approveOrgMember(orgId: string, member: OrgMemberView, expectedFingerprint?: string): Promise<void> {
  if (!member.public_key) throw new Error('This member has not upgraded their account keys yet.');
  if (expectedFingerprint && member.fingerprint && expectedFingerprint.replace(/\s/g, '').toUpperCase() !== member.fingerprint) {
    throw new Error('Fingerprint mismatch: this member’s key is not the one you verified. Do not approve.');
  }
  const orgs = await api<any[]>('GET', '/api/v2/orgs');
  const row = orgs.find(r => r.id === orgId);
  const orgKey = row ? await unwrapOrgKeyRow(row) : null;
  if (!orgKey) throw new Error('Organization key is not available');
  const s = getSession();
  const wrapped = await C.wrapOrgKeyForMember(s.keys.privateKeyPkcs8, member.public_key, orgId, orgKey);
  await api('PUT', `/api/v2/orgs/${orgId}/members/${member.user_id}/key`, { body: { encrypted_key: wrapped } });
}

export async function updateOrgMemberRole(orgId: string, userId: string, role: 'admin' | 'technician'): Promise<void> {
  await api('PATCH', `/api/v2/orgs/${orgId}/members/${userId}`, { body: { role } });
}

export async function removeOrgMember(orgId: string, userId: string): Promise<void> {
  await api('DELETE', `/api/v2/orgs/${orgId}/members/${userId}`);
  invalidate('jobs');
}

export async function listOrgAssignments(orgId: string, jobId?: string): Promise<OrgAssignmentView[]> {
  const qs = jobId ? `?job_id=${encodeURIComponent(jobId)}` : '';
  return api<OrgAssignmentView[]>('GET', `/api/v2/orgs/${orgId}/assignments${qs}`);
}

/**
 * Assigns a Job or specific Expense Account to an active org member without per-job invite friction.
 * Reuses the existing jobKey, ECDH-wrapped for the member's already-verified org public_key.
 */
export async function assignJobToMember(orgId: string, jobId: string, member: OrgMemberView): Promise<void> {
  if (!member.public_key) throw new Error('Member has no public key');
  const s = getSession();
  const jobKey = await requireJobKey(jobId);
  const wrapped = await C.wrapJobKeyForMember(s.keys.privateKeyPkcs8, member.public_key, jobId, jobKey);
  await api('POST', `/api/v2/orgs/${orgId}/assignments`, {
    body: { job_id: jobId, user_id: member.user_id, encrypted_job_key: wrapped },
  });
  invalidate('jobs');
}

export async function unassignJobFromMember(orgId: string, jobId: string, userId: string): Promise<void> {
  await api('DELETE', `/api/v2/orgs/${orgId}/assignments/${jobId}/${userId}`);
  invalidate('jobs');
}

/**
 * Builds ECDH-wrapped job keys for all active members of an org when `auto_adopt_jobs` is enabled
 * and a new Client Job (`mode === 'budget'`) is created.
 */
export async function buildAutoAdoptMemberKeys(
  orgId: string,
  jobId: string,
  jobKey: Uint8Array,
): Promise<Array<{ user_id: string; encrypted_key: string }>> {
  const s = getSession();
  const members = await listOrgMembers(orgId);
  const out: Array<{ user_id: string; encrypted_key: string }> = [];
  for (const m of members) {
    if (m.status !== 'active' || !m.public_key || m.user_id === s.userId) continue;
    const wrapped = await C.wrapJobKeyForMember(s.keys.privateKeyPkcs8, m.public_key, jobId, jobKey);
    out.push({ user_id: m.user_id, encrypted_key: wrapped });
  }
  return out;
}
