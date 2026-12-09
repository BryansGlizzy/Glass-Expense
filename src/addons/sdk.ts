import React from 'react';
import * as C from '../e2ee/crypto';
import { api, getSession, requireJobKey, invalidate } from '../e2ee/session';
import { listJobs, getJob, writeJob, getBlob, uuid, deterministicUuid, type JobBlob, type JobView } from '../e2ee/store';
import { listOrgs, listOrgMembers, listOrgAssignments, getOrgKey } from '../e2ee/orgs';
import { loadInvoicingSettings } from '../e2ee/handlers/invoicing';
import { invoicesApi } from '../invoice/client';
import { buildNewInvoice, refreshFromJob } from '../invoice/prefill';
import { displayPhone, resolveJobIntake, type JobIntake } from '../invoice/intake';
import type {
  AppRecordScope, AppRecordView, EstimateLineInput, GeAddonSdk, JobAttachmentMeta, JobAttachmentView,
} from './types';

// Expose GE's React runtime so prebuilt runtime addons never bundle a duplicate copy of React.
if (typeof window !== 'undefined') {
  (window as any).__GE_ADDON_RUNTIME__ = { React };
}

const jobBlobOf = (j: JobView): JobBlob => ({
  title: j.title,
  description: j.description,
  mode: j.mode,
  ledger_type: j.ledger_type ?? null,
  client_name: j.client_name,
  client_address: j.client_address,
  client_email: j.client_email,
  client_phone: j.client_phone ?? null,
  intake: j.intake ?? null,
  job_rate: j.job_rate,
  invoice_notes: j.invoice_notes,
  invoice_tag: j.invoice_tag,
  invoice_seq: j.invoice_seq,
  invoice_number: j.invoice_number,
  google_sync_expenses: j.google_sync_expenses,
});

async function keyForScope(scopeType: AppRecordScope, scopeId: string): Promise<Uint8Array | CryptoKey> {
  const s = getSession();
  if (scopeType === 'user') {
    if (scopeId !== s.userId) throw new Error('Cannot access another user scope');
    return s.keys.udk;
  }
  if (scopeType === 'job') return requireJobKey(scopeId);
  const orgKey = await getOrgKey(scopeId);
  if (!orgKey) throw new Error('Organization key not available');
  return orgKey;
}

/** Hydrates an unlocked JobView with intake fields parsed from `description` when `intake` or `client_*` is missing/partial. */
function hydrateJob(j: JobView): JobView {
  if (j.locked) return j;
  const intake = resolveJobIntake(j);
  const hasIntakeData = !!(
    j.intake || intake.contact.name || intake.contact.email || intake.contact.phone ||
    intake.location?.raw || intake.vehicle || intake.services.length || intake.symptoms ||
    (intake.fields && Object.keys(intake.fields).length > 0)
  );
  return {
    ...j,
    client_name: j.client_name || intake.contact.name || null,
    client_email: j.client_email || intake.contact.email || null,
    client_phone: j.client_phone || (intake.contact.phone ? displayPhone(intake.contact.phone) : null),
    client_address: j.client_address || intake.location?.raw || null,
    intake: hasIntakeData ? intake : j.intake,
  };
}

export function createAddonSdk(addonId: string): GeAddonSdk {
  const session = getSession();

  return {
    addonId,
    user: { id: session.userId, username: session.username },
    host: { name: 'GlassExpense', homeUrl: '/dashboard', iconUrl: '/icon-192.png' },

    jobs: {
      list: async () => (await listJobs()).map(hydrateJob),
      get: async (jobId: string) => {
        const j = await getJob(jobId);
        return j ? hydrateJob(j) : null;
      },

      async updateIntake(jobId, patch) {
        const job = await getJob(jobId);
        if (!job || job.locked) throw new Error('Job not found or locked');
        const existingIntake: JobIntake = resolveJobIntake(job);
        const nextIntake: JobIntake = {
          ...existingIntake,
          v: 1,
          vehicle: { ...(existingIntake.vehicle ?? {}), ...(patch.vehicle ?? {}) },
          fields: { ...(existingIntake.fields ?? {}), ...(patch.fields ?? {}) },
        };
        const nextBlob: JobBlob = {
          ...jobBlobOf(job),
          client_name: job.client_name || nextIntake.contact.name || null,
          client_email: job.client_email || nextIntake.contact.email || null,
          client_phone: job.client_phone || nextIntake.contact.phone || null,
          client_address: job.client_address || nextIntake.location?.raw || null,
          intake: nextIntake,
        };
        await writeJob(jobId, nextBlob, { start_date: job.start_date, end_date: job.end_date });
        invalidate('jobs');
        const updated = await getJob(jobId);
        return updated ? hydrateJob(updated) : null;
      },

      async appendEstimateItems(jobId: string, items: EstimateLineInput[]) {
        if (!items.length) throw new Error('At least one line item is required');
        const [all, job, settings] = await Promise.all([invoicesApi.list(), getJob(jobId), loadInvoicingSettings()]);
        const intake = job ? resolveJobIntake(job) : null;
        const draft = all.find(r => r.job_id === jobId && r.invoice.meta?.docType === 'estimate');
        const addedLabor = items
          .filter(it => it.kind === 'labor')
          .map(it => ({
            id: uuid(),
            description: it.description.slice(0, 300),
            technician: session.username,
            hours: Number(it.quantity) || 1,
            rate: Math.round((Number(it.unitPrice) || 0) * 100) / 100,
          }));
        const addedParts = items
          .filter(it => it.kind !== 'labor')
          .map(it => ({
            id: uuid(),
            partNumber: '',
            description: it.description.slice(0, 300),
            quantity: Number(it.quantity) || 1,
            unitPrice: Math.round((Number(it.unitPrice) || 0) * 100) / 100,
          }));

        if (draft) {
          let baseInv = draft.invoice;
          if (job) {
            const fresh = buildNewInvoice({ job, intake, settings, docType: 'estimate' }).invoice;
            baseInv = refreshFromJob(baseInv, fresh).invoice;
          }
          const updated = {
            ...baseInv,
            laborItems: [...(baseInv.laborItems || []), ...addedLabor],
            partItems: [...(baseInv.partItems || []), ...addedParts],
          };
          await invoicesApi.update(draft.id, updated, draft.rev);
          return { invoiceId: draft.id };
        }

        const built = buildNewInvoice({ job, intake, settings, docType: 'estimate' }).invoice;
        const inv = {
          ...built,
          laborItems: [...built.laborItems, ...addedLabor],
          partItems: [...built.partItems, ...addedParts],
        };
        const estId = await deterministicUuid(`estimate|${jobId}`);
        const created = await invoicesApi.create(jobId, inv, estId);
        return { invoiceId: created.id };
      },
    },

    attachments: {
      async list(jobId, opts = {}) {
        const key = await requireJobKey(jobId);
        const qs = opts.appOnly ? `?app_id=${encodeURIComponent(addonId)}` : '';
        const rows = await api<any[]>('GET', `/api/v2/jobs/${jobId}/attachments${qs}`);
        const out: JobAttachmentView[] = [];
        for (const r of rows) {
          let mime = 'application/octet-stream';
          let meta: JobAttachmentMeta = {};
          if (r.mime_enc) {
            try { mime = await C.decryptJson<string>(key, r.mime_enc, C.aad.attachmentMime(jobId, r.id)); } catch { /* default */ }
          }
          if (r.meta_enc) {
            try { meta = await C.decryptJson<JobAttachmentMeta>(key, r.meta_enc, C.aad.attachmentMeta(jobId, r.id)); } catch { /* default */ }
          }
          out.push({
            id: r.id,
            job_id: r.job_id,
            user_id: r.user_id,
            user_name: r.user_name,
            app_id: r.app_id,
            category: r.category,
            file_url: r.file_url,
            mime,
            meta,
            created_at: r.created_at,
          });
        }
        return out;
      },

      async upload(jobId, file, opts = {}) {
        const key = await requireJobKey(jobId);
        const id = uuid();
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        const aes = await C.cachedAesKey(key);
        const sealed = await C.seal(aes, rawBytes);
        const mime = (file as File).type || 'image/jpeg';
        const meta: JobAttachmentMeta = {
          caption: opts.caption,
          filename: opts.filename || (file as File).name || 'photo.jpg',
          taken_at: new Date().toISOString(),
          ...(opts.extra ? { extra: opts.extra } : {}),
        };
        const form = new FormData();
        form.append('id', id);
        form.append('app_id', addonId);
        form.append('category', opts.category || 'general');
        form.append('mime_enc', await C.encryptJson(key, mime, C.aad.attachmentMime(jobId, id)));
        form.append('meta_enc', await C.encryptJson(key, meta, C.aad.attachmentMeta(jobId, id)));
        form.append('file', new Blob([sealed], { type: 'application/octet-stream' }), 'attachment.bin');

        const created = await api<any>('POST', `/api/v2/jobs/${jobId}/attachments`, { form });
        return {
          id: created.id,
          job_id: created.job_id,
          user_id: created.user_id,
          user_name: created.user_name,
          app_id: created.app_id,
          category: created.category,
          file_url: created.file_url,
          mime,
          meta,
          created_at: created.created_at,
        };
      },

      async downloadBlobUrl(jobId, attachment) {
        const key = await requireJobKey(jobId);
        const filename = attachment.file_url.split('/').pop() || '';
        const res = await api<Response>('GET', `/api/v2/attachments/${encodeURIComponent(filename)}`, { raw: true });
        const sealed = new Uint8Array(await res.arrayBuffer());
        const plain = await C.open(await C.cachedAesKey(key), sealed);
        return URL.createObjectURL(new Blob([plain], { type: attachment.mime || 'image/jpeg' }));
      },

      async remove(jobId, attachmentId) {
        await api('DELETE', `/api/v2/jobs/${jobId}/attachments/${attachmentId}`);
      },
    },

    records: {
      async list<T = any>(scopeType: AppRecordScope, scopeId: string, recordType?: string): Promise<AppRecordView<T>[]> {
        const key = await keyForScope(scopeType, scopeId);
        const params = new URLSearchParams({ app_id: addonId, scope_type: scopeType, scope_id: scopeId });
        if (recordType) params.set('record_type', recordType);
        const rows = await api<any[]>('GET', `/api/v2/app-records?${params.toString()}`);
        const out: AppRecordView<T>[] = [];
        for (const r of rows) {
          try {
            const data = await C.decryptJson<T>(key, r.enc, C.aad.appRecord(addonId, scopeType, scopeId, r.id));
            out.push({
              id: r.id,
              app_id: r.app_id,
              record_type: r.record_type,
              scope_type: r.scope_type,
              scope_id: r.scope_id,
              user_id: r.user_id,
              data,
              created_at: r.created_at,
              updated_at: r.updated_at,
            });
          } catch { /* skip records unreadable with current key */ }
        }
        return out;
      },

      async put<T = any>({ id: rawId, scopeType, scopeId, recordType, data }) {
        const id = rawId || uuid();
        const key = await keyForScope(scopeType, scopeId);
        const enc = await C.encryptJson(key, data, C.aad.appRecord(addonId, scopeType, scopeId, id));
        const saved = await api<any>('PUT', `/api/v2/app-records/${id}`, {
          body: { app_id: addonId, record_type: recordType, scope_type: scopeType, scope_id: scopeId, enc },
        });
        return {
          id: saved.id,
          app_id: saved.app_id,
          record_type: saved.record_type,
          scope_type: saved.scope_type,
          scope_id: saved.scope_id,
          user_id: saved.user_id,
          data,
          created_at: saved.created_at,
          updated_at: saved.updated_at,
        };
      },

      async remove(id: string) {
        await api('DELETE', `/api/v2/app-records/${id}`);
      },
    },

    expenses: {
      async create(jobId, input) {
        const form = new FormData();
        form.append('amount', String(input.amount));
        form.append('description', input.description);
        form.append('entry_type', input.entry_type || 'expense');
        if (input.date) form.append('date', input.date);
        if (input.tagIds?.length) form.append('tags', JSON.stringify(input.tagIds));
        if (input.receiptFile) {
          const key = await requireJobKey(jobId);
          const raw = new Uint8Array(await input.receiptFile.arrayBuffer());
          const sealed = await C.seal(await C.cachedAesKey(key), raw);
          form.append('receipt', new Blob([sealed], { type: 'application/octet-stream' }), 'receipt.bin');
          form.append('is_encrypted', 'true');
        }
        const res = await fetch(`/api/jobs/${jobId}/expenses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${getSession().token}` },
          body: form,
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || 'Failed to create expense');
        return res.json();
      },
    },

    orgs: {
      list: () => listOrgs(),
      listMembers: (orgId: string) => listOrgMembers(orgId),
      listAssignments: (orgId: string, jobId?: string) => listOrgAssignments(orgId, jobId),
    },

    ai: {
      async getSettings() {
        const s = await getBlob<any>('ai_settings', null);
        if (!s) return null;
        return {
          api_key: s.ai_api_key || s.api_key || '',
          base_url: s.ai_base_url || s.base_url || 'https://api.openai.com/v1',
          model: s.ai_model || s.model || 'gpt-4o-mini',
          use_on_device_ai: Boolean(s.use_on_device_ai),
        };
      },
      async ocrTextLocal(file: File | Blob) {
        const { getOcrPipeline } = await import('../utils/ocr');
        const worker = await getOcrPipeline();
        if (!worker) throw new Error('Failed to initialize local Tesseract OCR worker.');
        const url = URL.createObjectURL(file);
        try {
          const res = await worker.recognize(url);
          return res?.data?.text || '';
        } finally {
          URL.revokeObjectURL(url);
        }
      },
    },

    async addonFetch<T = any>(subpath: string, init: { method?: string; body?: any } = {}): Promise<T> {
      const clean = subpath.replace(/^\/+/, '');
      return api<T>(init.method || 'GET', `/api/addons/${addonId}/${clean}`, init.body !== undefined ? { body: init.body } : {});
    },
  };
}
