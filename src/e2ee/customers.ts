/**
 * Client-side E2EE CRM store for Customers, Saved Subjects ("Variables"), Job linking & Service History.
 *
 * Key model:
 *  - Owners derive `crmKey` + `crmIndexKey` deterministically from `masterKey` via HKDF,
 *    and per-customer keys `customerKey = HKDF(crmKey, 'glassexpense/customer/v2|' + customerId)`.
 *  - Assigned technicians who do NOT own the customer unwrap `customerKey` from `job_customer_access.wrapped_customer_key`
 *    using that job's `jobKey`, giving cryptographically strict per-customer isolation.
 */
import * as C from './crypto';
import { api, getJobKey, getSession, requireJobKey } from './session';
import { uuid, type JobBlob } from './store';
import { normalizeEmail, normalizePhone, resolveJobIntake } from '../invoice/intake';
import {
  normalizeCustomerRecord, normalizeCustomerSubject,
  type CustomerJobHistoryItem, type CustomerRecord, type CustomerSubject, type CustomerView, type SubjectKind,
} from '../crm/types';
import { invoicesApi } from '../invoice/client';
import { calculateTotals } from '../invoice/totals';
import { summarizePayments } from '../invoice/salestax';

async function ownerCrmKeys() {
  const s = getSession();
  return C.deriveCrmKeys(s.keys.masterKey);
}

async function resolveKeyForCustomer(
  customerId: string,
  ownerId: string,
  shared?: { jobId?: string; wrappedCustomerKey?: string | null },
): Promise<Uint8Array | null> {
  const s = getSession();
  if (ownerId === s.userId) {
    const { crmKey } = await ownerCrmKeys();
    return C.deriveCustomerKey(crmKey, customerId);
  }
  if (shared?.jobId && shared.wrappedCustomerKey) {
    const jobKey = await getJobKey(shared.jobId);
    if (!jobKey) return null;
    try {
      return await C.unwrapCustomerKeyFromJob(jobKey, shared.jobId, customerId, shared.wrappedCustomerKey);
    } catch {
      return null;
    }
  }
  return null;
}

export async function listCustomers(opts: { includeArchived?: boolean; search?: string } = {}): Promise<CustomerView[]> {
  const s = getSession();
  const { crmKey } = await ownerCrmKeys();
  const qs = opts.includeArchived ? '?include_archived=true' : '';
  const rows = await api<any[]>('GET', `/api/v2/customers${qs}`);
  const out: CustomerView[] = [];
  for (const r of rows) {
    try {
      const cKey = await C.deriveCustomerKey(crmKey, r.id);
      const data = await C.decryptJson<CustomerRecord>(cKey, r.enc, C.aad.customer(s.userId, r.id));
      out.push({
        ...normalizeCustomerRecord({ ...data, id: r.id }),
        status: r.status || 'active',
        rev: Number(r.rev) || 1,
        hasPortalAccount: Boolean(r.has_portal_account),
        subjectCount: Number(r.subject_count) || 0,
      });
    } catch { /* unreadable row skipped */ }
  }
  const q = (opts.search || '').trim().toLowerCase();
  if (!q) return out;
  return out.filter(c =>
    [c.displayName, c.email, c.phone, c.company, ...c.tags, ...c.addresses.map(a => a.raw)]
      .some(v => String(v || '').toLowerCase().includes(q)),
  );
}

export async function getCustomer(customerId: string): Promise<CustomerView | null> {
  const row = await api<any>('GET', `/api/v2/customers/${encodeURIComponent(customerId)}`);
  if (!row) return null;
  const cKey = await resolveKeyForCustomer(row.id, row.owner_id, {
    jobId: row.shared_via_job_id,
    wrappedCustomerKey: row.wrapped_customer_key,
  });
  if (!cKey) return null;
  const data = await C.decryptJson<CustomerRecord>(cKey, row.enc, C.aad.customer(row.owner_id, row.id));
  const subjects: CustomerSubject[] = [];
  for (const sr of row.subjects || []) {
    try {
      const sd = await C.decryptJson<CustomerSubject>(cKey, sr.enc, C.aad.subject(row.id, sr.id));
      subjects.push(normalizeCustomerSubject({ ...sd, id: sr.id, customerId: row.id, archived: Boolean(sr.is_archived) }));
    } catch { /* skip */ }
  }
  return {
    ...normalizeCustomerRecord({ ...data, id: row.id }),
    status: row.status || 'active',
    rev: Number(row.rev) || 1,
    hasPortalAccount: Boolean(row.has_portal_account),
    subjectCount: subjects.filter(x => !x.archived).length,
    subjects,
  };
}

export async function upsertCustomer(
  input: Partial<CustomerRecord> & { id?: string; status?: 'active' | 'archived' | 'blocked'; orgId?: string | null },
): Promise<CustomerView> {
  const s = getSession();
  const id = input.id || uuid();
  const { crmKey, crmIndexKey } = await ownerCrmKeys();
  const cKey = await C.deriveCustomerKey(crmKey, id);

  let existing: CustomerRecord | null = null;
  if (input.id) {
    try { existing = await getCustomer(input.id); } catch { /* new */ }
  }
  const merged = normalizeCustomerRecord({
    ...(existing ?? {}),
    ...input,
    id,
    createdAt: existing?.createdAt ?? input.createdAt,
  });
  const normEmail = normalizeEmail(merged.email);
  const normPhone = normalizePhone(merged.phone);
  if (normEmail) merged.email = normEmail;
  if (normPhone) merged.phone = normPhone;

  const [enc, email_hash, phone_hash] = await Promise.all([
    C.encryptJson(cKey, merged, C.aad.customer(s.userId, id)),
    normEmail ? C.blindIndexHash(crmIndexKey, normEmail) : Promise.resolve(null),
    normPhone ? C.blindIndexHash(crmIndexKey, normPhone) : Promise.resolve(null),
  ]);

  const saved = await api<any>('PUT', `/api/v2/customers/${encodeURIComponent(id)}`, {
    body: {
      enc,
      email_hash,
      phone_hash,
      status: input.status || 'active',
      org_id: input.orgId ?? null,
    },
  });
  return {
    ...merged,
    status: saved.status || 'active',
    rev: Number(saved.rev) || 1,
    subjectCount: (existing as CustomerView | null)?.subjectCount ?? 0,
    subjects: (existing as CustomerView | null)?.subjects,
  };
}

export async function deleteCustomer(customerId: string): Promise<void> {
  await api('DELETE', `/api/v2/customers/${encodeURIComponent(customerId)}`);
}

export async function listCustomerSubjects(
  customerId: string,
  opts: { kind?: SubjectKind; includeArchived?: boolean } = {},
): Promise<CustomerSubject[]> {
  const cust = await getCustomer(customerId);
  if (!cust?.subjects) return [];
  return cust.subjects.filter(s =>
    (opts.includeArchived || !s.archived) && (!opts.kind || s.kind === opts.kind),
  );
}

export async function upsertCustomerSubject(
  customerId: string,
  input: Partial<CustomerSubject> & { id?: string; labelTemplate?: string },
): Promise<CustomerSubject> {
  const row = await api<any>('GET', `/api/v2/customers/${encodeURIComponent(customerId)}`);
  if (!row) throw new Error('Customer not found');
  const cKey = await resolveKeyForCustomer(row.id, row.owner_id, {
    jobId: row.shared_via_job_id,
    wrappedCustomerKey: row.wrapped_customer_key,
  });
  if (!cKey) throw new Error('Customer encryption key is not available');

  const subjectId = input.id || uuid();
  let existing: CustomerSubject | null = null;
  const existingRow = (row.subjects || []).find((sr: any) => sr.id === subjectId);
  if (existingRow) {
    try {
      existing = await C.decryptJson<CustomerSubject>(cKey, existingRow.enc, C.aad.subject(customerId, subjectId));
    } catch { /* treat as fresh */ }
  }

  const merged = normalizeCustomerSubject(
    {
      ...(existing ?? {}),
      ...input,
      fields: { ...(existing?.fields ?? {}), ...(input.fields ?? {}) },
      id: subjectId,
      customerId,
      createdAt: existing?.createdAt ?? input.createdAt,
    },
    new Date().toISOString(),
    input.labelTemplate,
  );
  const enc = await C.encryptJson(cKey, merged, C.aad.subject(customerId, subjectId));
  await api('PUT', `/api/v2/customers/${encodeURIComponent(customerId)}/subjects/${encodeURIComponent(subjectId)}`, {
    body: {
      enc,
      kind: merged.kind,
      schema_key: merged.schemaKey,
      is_archived: Boolean(merged.archived),
    },
  });
  return merged;
}

export async function deleteCustomerSubject(customerId: string, subjectId: string): Promise<void> {
  await api('DELETE', `/api/v2/customers/${encodeURIComponent(customerId)}/subjects/${encodeURIComponent(subjectId)}`);
}

export async function getJobCustomer(jobId: string): Promise<{
  customer: CustomerView;
  subjects: CustomerSubject[];
  linkedSubjectIds: string[];
} | null> {
  const res = await api<any>('GET', `/api/v2/jobs/${encodeURIComponent(jobId)}/customer`);
  if (!res?.customer) return null;
  const row = res.customer;
  const cKey = await resolveKeyForCustomer(row.id, row.owner_id, {
    jobId,
    wrappedCustomerKey: res.wrapped_customer_key,
  });
  if (!cKey) return null;
  const data = await C.decryptJson<CustomerRecord>(cKey, row.enc, C.aad.customer(row.owner_id, row.id));
  const subjects: CustomerSubject[] = [];
  for (const sr of res.subjects || []) {
    try {
      const sd = await C.decryptJson<CustomerSubject>(cKey, sr.enc, C.aad.subject(row.id, sr.id));
      subjects.push(normalizeCustomerSubject({ ...sd, id: sr.id, customerId: row.id, archived: Boolean(sr.is_archived) }));
    } catch { /* skip */ }
  }
  return {
    customer: {
      ...normalizeCustomerRecord({ ...data, id: row.id }),
      status: row.status || 'active',
      rev: Number(row.rev) || 1,
      hasPortalAccount: Boolean(row.has_portal_account),
      subjectCount: subjects.length,
      subjects,
    },
    subjects,
    linkedSubjectIds: Array.isArray(res.linked_subject_ids) ? res.linked_subject_ids : [],
  };
}

export async function linkJobToCustomer(jobId: string, customerId: string | null, subjectIds: string[] = []): Promise<void> {
  if (!customerId) {
    await api('PUT', `/api/v2/jobs/${encodeURIComponent(jobId)}/customer`, { body: { customer_id: null } });
    return;
  }
  const [{ crmKey }, jobKey] = await Promise.all([ownerCrmKeys(), requireJobKey(jobId)]);
  const cKey = await C.deriveCustomerKey(crmKey, customerId);
  const wrapped_customer_key = await C.wrapCustomerKeyForJob(jobKey, jobId, customerId, cKey);
  await api('PUT', `/api/v2/jobs/${encodeURIComponent(jobId)}/customer`, {
    body: { customer_id: customerId, subject_ids: subjectIds, wrapped_customer_key },
  });
}

export async function listCustomerJobHistory(
  customerId: string,
  opts: { subjectId?: string } = {},
): Promise<CustomerJobHistoryItem[]> {
  const qs = opts.subjectId ? `?subject_id=${encodeURIComponent(opts.subjectId)}` : '';
  const [rows, cust, allInvoices] = await Promise.all([
    api<any[]>('GET', `/api/v2/customers/${encodeURIComponent(customerId)}/jobs${qs}`),
    getCustomer(customerId).catch(() => null),
    invoicesApi.list().catch(() => []),
  ]);
  const subjectById = new Map<string, CustomerSubject>((cust?.subjects || []).map(s => [s.id, s]));
  const invByJob = new Map<string, any>();
  for (const r of allInvoices) {
    const prev = invByJob.get(r.job_id);
    if (!prev || r.invoice.meta?.docType === 'invoice') invByJob.set(r.job_id, r.invoice);
  }

  const out: CustomerJobHistoryItem[] = [];
  for (const r of rows) {
    const key = await getJobKey(r.id);
    if (!key || !r.enc) continue;
    try {
      const blob = await C.decryptJson<JobBlob>(key, r.enc, C.aad.job(r.id));
      const intake = resolveJobIntake(blob);
      const inv = invByJob.get(r.id);
      const totals = inv ? calculateTotals(inv) : null;
      const pay = inv && totals ? summarizePayments(inv, totals) : null;
      const subjIds: string[] = Array.isArray(r.subject_ids) ? r.subject_ids : [];
      const subjLabels = subjIds
        .map(id => subjectById.get(id)?.label)
        .filter((x): x is string => Boolean(x));
      if (!subjLabels.length && intake.vehicle) {
        const fallback = [intake.vehicle.year, intake.vehicle.make, intake.vehicle.model].filter(Boolean).join(' ');
        if (fallback) subjLabels.push(fallback);
      }
      out.push({
        jobId: r.id,
        title: blob.title || 'Job',
        startDate: r.start_date || null,
        endDate: r.end_date || null,
        invoiceNumber: blob.invoice_number || inv?.meta?.invoiceNumber || null,
        services: intake.services || [],
        subjectIds: subjIds,
        subjectLabels: subjLabels,
        mileage: intake.fields?.mileage || intake.vehicles?.[0]?.mileage || undefined,
        invoiceStatus: inv?.meta?.status ?? null,
        ...(totals ? { grandTotal: totals.grandTotal } : {}),
        ...(pay ? { paid: pay.paid } : {}),
        createdAt: r.created_at,
      });
    } catch { /* skip unreadable */ }
  }
  return out;
}
