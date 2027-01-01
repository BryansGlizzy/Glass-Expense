import * as C from '../crypto';
import { parseInvoiceSequence } from '../../utils/invoice';
import { api, getSession, getJobKey, requireJobKey, invalidate, ensureJobKeys, rememberJobKey, HttpError } from '../session';
import {
  JobBlob, JobView, LedgerType, emptyJobBlob, listJobs, getJob, writeJob, listExpenses, getBlob, uuid, deterministicUuid, encExpense, toExpenseBlob,
} from '../store';
import { listOrgs, buildAutoAdoptMemberKeys } from '../orgs';
import { getAccountPreferences } from '../preferences';
import { getJobCustomer, linkJobToCustomer } from '../customers';
import { nextInvoiceForTag } from '../invoice';
import { displayPhone, resolveJobIntake, type JobIntake } from '../../invoice/intake';
import { normalizeSettings } from '../../invoice/settings';
import type { AddonJobCardData } from '../../addons/types';
import { Route, Req, Res, ok, bad, NotFound, Forbidden } from './types';

const clean = (v: any, max = 5000): string | null => {
  if (v === undefined || v === null || v === '') return null;
  return String(v).slice(0, max);
};
/** Accepts a parsed intake only in the documented shape and size; anything else is dropped (null clears it). */
const cleanIntake = (v: any): JobBlob['intake'] => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || v.v !== 1) return null;
  try { const text = JSON.stringify(v); return text.length > 20000 ? null : JSON.parse(text); } catch { return null; }
};
const date = (v: any): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

const VALID_LEDGER_TYPES: readonly LedgerType[] = ['client_job', 'vehicle', 'overhead', 'subscriptions', 'general'];
const cleanLedgerType = (v: any): LedgerType | null => (VALID_LEDGER_TYPES.includes(v) ? v : null);

const blobOf = (j: JobView): JobBlob => ({
  title: j.title, description: j.description, mode: j.mode, ledger_type: j.ledger_type ?? null, client_name: j.client_name, client_address: j.client_address,
  client_email: j.client_email, client_phone: j.client_phone ?? null, intake: j.intake ?? null, job_rate: j.job_rate, invoice_notes: j.invoice_notes, invoice_tag: j.invoice_tag,
  invoice_seq: j.invoice_seq, invoice_number: j.invoice_number, google_sync_expenses: j.google_sync_expenses,
});

async function ownedJobs(): Promise<JobView[]> {
  return (await listJobs()).filter(j => j.role === 'owner' && !j.locked);
}
async function defaultPrefix(): Promise<string> {
  const t = await getBlob<any>('invoice_template', null);
  return (t?.invoicing ? normalizeSettings(t.invoicing).numbering.prefix : t?.default_prefix) || 'INV';
}

async function loadJobOr404(id: string): Promise<JobView> {
  const job = await getJob(id);
  if (!job) throw new NotFound('Job not found');
  return job;
}

export interface ReopenJobOverrides {
  title?: string;
  description?: string | null;
  start_date?: string | null;
  end_date?: string | null;
}

/**
 * Builds a fresh, blank JobBlob prefilled with reusable client & addon-injected intake data
 * (contact, location, vehicle(s), custom addon fields) from an existing job. Visit-specific
 * fields (old description / AI research, old services, symptoms, preferred dates, quote,
 * externalRef, invoice notes) are intentionally cleared so the new job starts empty.
 */
export function buildReopenedJobBlob(
  source: JobView,
  nextInvoice: { invoiceNumber: string; nextSeq: number },
  overrides: ReopenJobOverrides = {},
  now: Date = new Date(),
): JobBlob {
  const resolved = resolveJobIntake(source, now);
  const title = clean(overrides.title, 200) || clean(source.title, 200) || 'Untitled Job';
  const description = overrides.description !== undefined ? clean(overrides.description, 100000) : null;
  const mode: 'budget' | 'expense' = source.mode === 'budget' ? 'budget' : 'expense';
  const ledgerType: LedgerType | null = cleanLedgerType(source.ledger_type) ?? (mode === 'budget' ? 'client_job' : null);

  const clientName = clean(source.client_name, 200) || clean(resolved.contact.name, 200);
  const clientEmail = clean(source.client_email, 254) || clean(resolved.contact.email, 254);
  const clientPhone = clean(source.client_phone, 40)
    || (resolved.contact.phone ? clean(displayPhone(resolved.contact.phone), 40) : null);
  const clientAddress = clean(source.client_address, 500) || clean(resolved.location?.raw, 500);
  const cleanTag = source.invoice_tag ? String(source.invoice_tag).replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() : null;

  const contact: JobIntake['contact'] = {
    ...(resolved.contact.name ? { name: resolved.contact.name } : {}),
    ...(resolved.contact.email ? { email: resolved.contact.email } : {}),
    ...(resolved.contact.phone ? { phone: resolved.contact.phone } : {}),
  };
  const location = resolved.location ? { ...resolved.location } : undefined;
  const vehicle = resolved.vehicle ? { ...resolved.vehicle } : undefined;
  const vehicles = Array.isArray(resolved.vehicles) && resolved.vehicles.length > 0
    ? resolved.vehicles.map(v => ({ ...v }))
    : undefined;
  const fields = resolved.fields && Object.keys(resolved.fields).length > 0
    ? { ...resolved.fields }
    : undefined;
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(resolved.extra ?? {})) {
    if (!/^line\d+$/.test(k) && typeof v === 'string' && v.trim()) {
      extra[k] = v;
    }
  }

  const hasReusableIntake = Boolean(
    contact.name || contact.email || contact.phone
    || location || vehicle || (vehicles && vehicles.length > 0)
    || fields || Object.keys(extra).length > 0,
  );

  const carriedIntake: JobIntake | null = hasReusableIntake
    ? cleanIntake({
        v: 1,
        source: 'manual',
        receivedAt: now.toISOString(),
        contact,
        ...(location ? { location } : {}),
        services: [],
        ...(vehicle ? { vehicle } : {}),
        ...(vehicles ? { vehicles } : {}),
        ...(fields ? { fields } : {}),
        partsPolicy: 'unknown',
        extra,
        warnings: [],
      })
    : null;

  return {
    ...emptyJobBlob(),
    title,
    description,
    mode,
    ledger_type: ledgerType,
    client_name: clientName,
    client_address: clientAddress,
    client_email: clientEmail,
    client_phone: clientPhone,
    intake: carriedIntake,
    job_rate: Number(source.job_rate) || 0,
    invoice_notes: null,
    invoice_tag: cleanTag,
    invoice_seq: nextInvoice.nextSeq,
    invoice_number: nextInvoice.invoiceNumber,
    google_sync_expenses: source.google_sync_expenses ? 1 : 0,
  };
}

async function resolveOrgForNewJob(
  requestedOrgId: string | null,
  jobMode: 'budget' | 'expense',
  jobId: string,
  jobKey: Uint8Array,
  autoAdopt: boolean,
): Promise<{ orgId: string | null; memberKeys: Array<{ user_id: string; encrypted_key: string }> }> {
  let orgId: string | null = requestedOrgId;
  let memberKeys: Array<{ user_id: string; encrypted_key: string }> = [];
  try {
    const prefs = await getAccountPreferences();
    if (!orgId && prefs.account_mode === 'organization') {
      const orgs = await listOrgs();
      const activeOrg = (prefs.active_org_id ? orgs.find(o => o.id === prefs.active_org_id && o.status === 'active') : null)
        ?? orgs.find(o => o.status === 'active' && (o.role === 'owner' || o.role === 'admin'));
      if (activeOrg) {
        orgId = activeOrg.id;
        if (jobMode === 'budget' && activeOrg.auto_adopt_jobs && autoAdopt) {
          memberKeys = await buildAutoAdoptMemberKeys(activeOrg.id, jobId, jobKey);
        }
      }
    } else if (orgId && jobMode === 'budget' && autoAdopt) {
      const orgs = await listOrgs();
      const target = orgs.find(o => o.id === orgId && o.status === 'active');
      if (target?.auto_adopt_jobs) {
        memberKeys = await buildAutoAdoptMemberKeys(target.id, jobId, jobKey);
      }
    }
  } catch { /* non-blocking: job creation still succeeds */ }
  return { orgId, memberKeys };
}

/** Re-encrypts declarative `_job_card` records from all addons onto the newly created job. */
async function copyDeclarativeJobCards(sourceJobId: string, targetJobId: string, targetJobKey: Uint8Array): Promise<number> {
  let sourceKey: Uint8Array;
  try { sourceKey = await requireJobKey(sourceJobId); } catch { return 0; }
  let copied = 0;
  try {
    const params = new URLSearchParams({ app_id: '*', scope_type: 'job', scope_id: sourceJobId, record_type: '_job_card' });
    const rows = await api<any[]>('GET', `/api/v2/app-records?${params.toString()}`);
    for (const r of rows || []) {
      try {
        const card = await C.decryptJson<AddonJobCardData>(sourceKey, r.enc, C.aad.appRecord(r.app_id, 'job', sourceJobId, r.id));
        if (!card?.title) continue;
        const newId = await deterministicUuid(`job-card|${r.app_id}|${targetJobId}`);
        const nextCard: AddonJobCardData = { ...card, updatedAt: new Date().toISOString() };
        const enc = await C.encryptJson(targetJobKey, nextCard, C.aad.appRecord(r.app_id, 'job', targetJobId, newId));
        await api('PUT', `/api/v2/app-records/${newId}`, {
          body: { app_id: r.app_id, record_type: '_job_card', scope_type: 'job', scope_id: targetJobId, enc },
        });
        copied++;
      } catch { /* skip unreadable card */ }
    }
  } catch { /* non-blocking */ }
  return copied;
}

export const jobRoutes: Route[] = [
  ['GET', /^\/api\/jobs$/, async ({ query }): Promise<Res> => {
    const search = (query.get('search') || '').trim().toLowerCase();
    let jobs = await listJobs();
    if (search) {
      jobs = jobs.filter(j => [j.title, j.description, j.invoice_number, j.id, j.client_name, j.client_email]
        .some(f => (f || '').toLowerCase().includes(search)));
    }
    return { json: jobs };
  }],

  ['GET', /^\/api\/jobs\/next-invoice-number$/, async ({ query }) => {
    return ok(nextInvoiceForTag(await ownedJobs(), await defaultPrefix(), query.get('tag'), query.get('jobId')));
  }],

  ['POST', /^\/api\/jobs$/, async ({ body }) => {
    const title = clean(body.title, 200);
    if (!title) bad('Title is required');
    const id = uuid();
    const jobKey = C.generateJobKey();
    const owned = await ownedJobs();
    const prefix = await defaultPrefix();
    const cleanTag = body.invoice_tag ? String(body.invoice_tag).replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() : null;

    let invoiceNumber: string, seq: number;
    if (body.invoice_number && String(body.invoice_number).trim()) {
      invoiceNumber = String(body.invoice_number).trim().toUpperCase().slice(0, 40);
      const dup = owned.find(j => (j.invoice_number || '').toUpperCase() === invoiceNumber);
      if (dup) bad(`Invoice number "${invoiceNumber}" is already in use by job "${dup.title}". Please choose a unique invoice number.`);
      seq = parseInvoiceSequence(invoiceNumber) || nextInvoiceForTag(owned, prefix, cleanTag).nextSeq;
    } else {
      const next = nextInvoiceForTag(owned, prefix, cleanTag);
      invoiceNumber = next.invoiceNumber; seq = next.nextSeq;
    }

    const jobMode: 'budget' | 'expense' = body.mode === 'budget' ? 'budget' : 'expense';
    const ledgerType: LedgerType | null = cleanLedgerType(body.ledger_type) ?? (jobMode === 'budget' ? 'client_job' : null);

    const blob: JobBlob = {
      ...emptyJobBlob(), title, description: clean(body.description, 100000), mode: jobMode, ledger_type: ledgerType,
      client_name: clean(body.client_name, 200), client_address: clean(body.client_address, 500), client_email: clean(body.client_email, 254),
      client_phone: clean(body.client_phone, 40), intake: cleanIntake(body.intake),
      job_rate: Number(body.job_rate) || 0, invoice_notes: clean(body.invoice_notes), invoice_tag: cleanTag, invoice_seq: seq, invoice_number: invoiceNumber,
    };

    // If the user is in Organization mode with an active org, attach org_id; if it's a Job (budget mode)
    // and auto_adopt_jobs is enabled, automatically ECDH-wrap jobKey for active org members.
    const requestedOrgId = typeof body.org_id === 'string' ? body.org_id : null;
    const { orgId, memberKeys } = await resolveOrgForNewJob(requestedOrgId, jobMode, id, jobKey, body.auto_adopt !== false);

    const result = await writeJob(id, blob, { start_date: date(body.start_date), end_date: date(body.end_date) }, { create: { jobKey, org_id: orgId, member_keys: memberKeys } });
    rememberJobKey(id, jobKey);
    invalidate('jobs');
    const job = await getJob(id);
    return ok({ ...job, sync_status: (result as any)?.sync_status });
  }],

  ['GET', /^\/api\/jobs\/([^/]+)$/, async ({ m }) => ok(await loadJobOr404(m[1]))],

  ['PATCH', /^\/api\/jobs\/([^/]+)$/, async ({ m, body }) => {
    const job = await loadJobOr404(m[1]);
    if (job.role !== 'owner') throw new Forbidden('Only the creator can update this job');
    if (job.locked) throw new Forbidden('This job is locked');
    const next: JobBlob = { ...blobOf(job) };
    const owned = await ownedJobs();

    if (body.title !== undefined) { next.title = clean(body.title, 200) || bad('Title cannot be empty'); }
    if (body.description !== undefined) next.description = clean(body.description, 100000);
    if (body.mode !== undefined) next.mode = body.mode === 'budget' ? 'budget' : 'expense';
    if (body.ledger_type !== undefined) next.ledger_type = cleanLedgerType(body.ledger_type);
    if (body.client_name !== undefined) next.client_name = clean(body.client_name, 200);
    if (body.client_address !== undefined) next.client_address = clean(body.client_address, 500);
    if (body.client_email !== undefined) next.client_email = clean(body.client_email, 254);
    if (body.client_phone !== undefined) next.client_phone = clean(body.client_phone, 40);
    if (body.intake !== undefined) next.intake = cleanIntake(body.intake);
    if (body.job_rate !== undefined) next.job_rate = Number(body.job_rate) || 0;
    if (body.invoice_notes !== undefined) next.invoice_notes = clean(body.invoice_notes);
    if (body.google_sync_expenses !== undefined) next.google_sync_expenses = body.google_sync_expenses ? 1 : 0;

    const oldTag = (job.invoice_tag || '').toUpperCase() || null;
    if (body.invoice_tag !== undefined) {
      next.invoice_tag = body.invoice_tag ? String(body.invoice_tag).replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() : null;
    }
    const tagChanged = body.invoice_tag !== undefined && (next.invoice_tag || null) !== oldTag;
    const prefix = await defaultPrefix();

    if (body.invoice_number !== undefined && body.invoice_number !== null && String(body.invoice_number).trim() !== '') {
      const candidate = String(body.invoice_number).trim().toUpperCase().slice(0, 40);
      const dup = owned.find(j => j.id !== job.id && (j.invoice_number || '').toUpperCase() === candidate);
      if (dup) bad(`Invoice number "${candidate}" is already in use by job "${dup.title}". Please choose a unique invoice number.`);
      next.invoice_number = candidate;
      next.invoice_seq = parseInvoiceSequence(candidate) || next.invoice_seq;
    } else if (tagChanged || !next.invoice_number) {
      const info = nextInvoiceForTag(owned, prefix, next.invoice_tag, job.id);
      next.invoice_seq = info.nextSeq; next.invoice_number = info.invoiceNumber;
    }

    const dates = {
      start_date: body.start_date !== undefined ? date(body.start_date) : job.start_date,
      end_date: body.end_date !== undefined ? date(body.end_date) : job.end_date,
    };
    const result = await writeJob(job.id, next, dates);
    invalidate('jobs');
    return ok({ ...(await getJob(job.id)), sync_status: (result as any)?.sync_status });
  }],

  ['PATCH', /^\/api\/jobs\/([^/]+)\/archive$/, async ({ m, body }) => {
    await api('PATCH', `/api/v2/jobs/${m[1]}/archive`, { body: { is_archived: !!body.is_archived } });
    invalidate('jobs');
    return ok();
  }],

  ['POST', /^\/api\/jobs\/([^/]+)\/reopen$/, async ({ m, body }) => {
    const source = await loadJobOr404(m[1]);
    if (source.role !== 'owner') throw new Forbidden('Only the creator can open this job as a new job');
    if (source.locked) throw new Forbidden('This job is locked');

    const newId = uuid();
    const jobKey = C.generateJobKey();
    const owned = await ownedJobs();
    const prefix = await defaultPrefix();
    const cleanTag = source.invoice_tag ? String(source.invoice_tag).replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() : null;
    const nextInv = nextInvoiceForTag(owned, prefix, cleanTag);

    const blob = buildReopenedJobBlob(source, nextInv, {
      title: body?.title,
      description: body?.description !== undefined ? body.description : undefined,
      start_date: body?.start_date,
      end_date: body?.end_date,
    });

    const requestedOrgId = typeof body?.org_id === 'string' ? body.org_id : (source.org_id ?? null);
    const { orgId, memberKeys } = await resolveOrgForNewJob(requestedOrgId, blob.mode, newId, jobKey, body?.auto_adopt !== false);

    const result = await writeJob(
      newId,
      blob,
      { start_date: date(body?.start_date), end_date: date(body?.end_date) },
      { create: { jobKey, org_id: orgId, member_keys: memberKeys } },
    );
    rememberJobKey(newId, jobKey);
    invalidate('jobs');

    const copiedAddonCards = await copyDeclarativeJobCards(source.id, newId, jobKey);

    let linkedCustomer = false;
    try {
      const linked = await getJobCustomer(source.id);
      if (linked?.customer?.id) {
        await linkJobToCustomer(newId, linked.customer.id, linked.linkedSubjectIds);
        linkedCustomer = true;
      }
    } catch { /* non-blocking: CRM customer link is optional */ }

    const created = await getJob(newId);
    return ok({
      ...created,
      reopened_from: source.id,
      copied_addon_cards: copiedAddonCards,
      linked_customer: linkedCustomer,
      sync_status: (result as any)?.sync_status,
    });
  }],

  ['DELETE', /^\/api\/jobs\/([^/]+)$/, async ({ m }) => { await api('DELETE', `/api/v2/jobs/${m[1]}`); invalidate(''); return ok(); }],
  ['DELETE', /^\/api\/jobs\/([^/]+)\/leave$/, async ({ m }) => { await api('DELETE', `/api/v2/jobs/${m[1]}/leave`); invalidate(''); return ok(); }],

  // The UI still asks for "the wrapped job key" (to decrypt receipts). Keys are managed by the E2EE layer now; return the
  // current job key sealed under this user's master key, which is the format the pages already know how to open.
  ['GET', /^\/api\/jobs\/([^/]+)\/keys$/, async ({ m }) => {
    const key = await getJobKey(m[1]);
    return ok({ key: key ? await C.wrapJobKeyForSelf(getSession().keys.mk, key) : null });
  }],
  ['POST', /^\/api\/jobs\/([^/]+)\/keys$/, async () => ok()],
  ['POST', /^\/api\/jobs\/keys\/batch$/, async () => ok()],

  // ── Members & invites ──────────────────────────────────────────────────────
  ['GET', /^\/api\/jobs\/([^/]+)\/members$/, async ({ m }) => {
    const rows = await api<any[]>('GET', `/api/v2/jobs/${m[1]}/members`);
    const job = await getJob(m[1]);
    return ok(rows.map(r => ({
      id: r.user_id, username: r.username, email: r.email, status: r.status, public_key: r.public_key, has_key: !!r.has_key,
      pending: r.status === 'pending' || !r.has_key,
    })).filter(r => r.id !== job?.created_by));
  }],
  ['DELETE', /^\/api\/jobs\/([^/]+)\/members\/([^/]+)$/, async ({ m }) => { await api('DELETE', `/api/v2/jobs/${m[1]}/members/${m[2]}`); return ok(); }],

  ['POST', /^\/api\/jobs\/([^/]+)\/invites$/, async ({ m }) => ok(await api('POST', `/api/v2/jobs/${m[1]}/invites`))],

  // Joining: the body carries an invite token (never a bare job id).
  ['POST', /^\/api\/jobs\/join$/, async ({ body }) => {
    const token = String(body.token || body.jobId || '').trim();
    if (!token) bad('Invite code required');
    const r = await api<{ job_id: string; status: string }>('POST', '/api/v2/invites/redeem', { body: { token } });
    await ensureJobKeys(true);
    invalidate('');
    const job = await getJob(r.job_id);
    return ok(job ?? { id: r.job_id, title: 'Waiting for the owner to approve your invite', pending: true, status: r.status });
  }],

  // ── Export / import (done locally on decrypted data) ───────────────────────
  ['GET', /^\/api\/jobs\/([^/]+)\/export$/, async ({ m }) => {
    const job = await loadJobOr404(m[1]);
    const expenses = await listExpenses(job.id);
    return ok({
      job_title: job.title, job_description: job.description, job_mode: job.mode, export_date: new Date().toISOString(),
      expenses: expenses.map(e => ({ id: e.id, amount: e.amount, description: e.description, entry_type: e.entry_type, date: e.date, created_at: e.created_at, tags: e.tags.map(t => t.name) })),
    });
  }],

  ['POST', /^\/api\/jobs\/([^/]+)\/import$/, async ({ m, body }) => {
    const items = body.expenses;
    if (!Array.isArray(items) || items.length > 5000) bad('Invalid import format. Expected an array of up to 5000 expenses.');
    await requireJobKey(m[1]);
    const tagLib: any[] = (await getBlob<any>('tags', { tags: [] })).tags || [];
    const byName = new Map(tagLib.map((t: any) => [String(t.name).toLowerCase(), { id: t.id, name: t.name, color: t.color }]));
    const rows: Array<{ id: string; enc: string }> = [];
    for (const it of items) {
      const id = uuid();
      const tags = (Array.isArray(it.tags) ? it.tags : []).map((n: any) => byName.get(String(n).toLowerCase())).filter(Boolean);
      rows.push({ id, enc: await encExpense(m[1], id, toExpenseBlob({
        amount: Number(it.amount) || 0, description: clean(it.description, 1000) || 'Imported Entry',
        entry_type: it.entry_type === 'income' ? 'income' : 'expense', date: date(it.date), tags: tags as any,
      })) });
    }
    for (let i = 0; i < rows.length; i += 400) await api('POST', `/api/v2/jobs/${m[1]}/expenses/bulk`, { body: { items: rows.slice(i, i + 400) } });
    invalidate('expenses');
    return ok({ success: true, count: rows.length });
  }],
];
