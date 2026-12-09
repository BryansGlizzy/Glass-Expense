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
  AddonJobCardData, AddonProxyEnv, AppRecordScope, AppRecordView, EstimateLineInput, GeAddonSdk,
  JobAttachmentMeta, JobAttachmentView, TaxContribution,
} from './types';

// Expose GE's React runtime for legacy sandbox=1 addons.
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

/** Pure permission assertion helper (also exported for unit tests). */
export function assertAddonPermission(
  addonId: string,
  granted: ReadonlySet<string> | null,
  required: string | readonly string[],
): void {
  if (!granted) return; // null = unrestricted internal/legacy call
  const allowed = Array.isArray(required) ? required : [required];
  if (!allowed.some(p => granted.has(p))) {
    throw new Error(`Addon "${addonId}" is missing required permission: ${allowed.join(' or ')}`);
  }
}

async function blobToResizedJpegBase64(file: File | Blob, maxDim = 1400): Promise<{ base64: string; mimeType: string }> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { base64: btoa(bin), mimeType: file.type || 'image/jpeg' };
  }
  const imgUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = imgUrl;
    });
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    return { base64: dataUrl.split(',')[1] || '', mimeType: 'image/jpeg' };
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}

export interface CreateAddonSdkOptions {
  /** Permissions declared in the addon's manifest. Enforced on every SDK call when provided. */
  permissions?: readonly string[];
  /** 2 = sandboxed (never leaks raw ai_api_key); 1 = legacy. */
  sandbox?: 1 | 2;
}

export function createAddonSdk(addonId: string, opts: CreateAddonSdkOptions = {}): GeAddonSdk {
  const session = getSession();
  const perms = opts.permissions ? new Set(opts.permissions) : null;
  const isSandboxed = opts.sandbox === 2;
  const need = (p: string | readonly string[]) => assertAddonPermission(addonId, perms, p);

  return {
    addonId,
    user: { id: session.userId, username: session.username },
    host: { name: 'GlassExpense', homeUrl: '/dashboard', iconUrl: '/icon-192.png' },

    jobs: {
      list: async () => {
        need('jobs:read');
        return (await listJobs()).map(hydrateJob);
      },
      get: async (jobId: string) => {
        need('jobs:read');
        const j = await getJob(jobId);
        return j ? hydrateJob(j) : null;
      },

      async updateIntake(jobId, patch) {
        need('jobs:write_intake');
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
        need('invoices:draft');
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

      async setAddonCard(jobId: string, card: AddonJobCardData | null) {
        need(['jobs:write_intake', 'app_records:read_write']);
        const id = await deterministicUuid(`job-card|${addonId}|${jobId}`);
        if (!card) {
          await api('DELETE', `/api/v2/app-records/${id}`).catch(() => {});
          return;
        }
        const key = await requireJobKey(jobId);
        const safeCard: AddonJobCardData = {
          title: String(card.title || '').slice(0, 80),
          ...(card.subtitle ? { subtitle: String(card.subtitle).slice(0, 160) } : {}),
          badges: Array.isArray(card.badges)
            ? card.badges.slice(0, 8).map(b => ({ label: String(b.label || '').slice(0, 32), value: String(b.value || '').slice(0, 64) }))
            : [],
          ...(card.actionLabel ? { actionLabel: String(card.actionLabel).slice(0, 40) } : {}),
          updatedAt: new Date().toISOString(),
        };
        const enc = await C.encryptJson(key, safeCard, C.aad.appRecord(addonId, 'job', jobId, id));
        await api('PUT', `/api/v2/app-records/${id}`, {
          body: { app_id: addonId, record_type: '_job_card', scope_type: 'job', scope_id: jobId, enc },
        });
      },
    },

    attachments: {
      async list(jobId, optsArg = {}) {
        need('jobs:attachments');
        const key = await requireJobKey(jobId);
        const qs = optsArg.appOnly ? `?app_id=${encodeURIComponent(addonId)}` : '';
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

      async upload(jobId, file, optsArg = {}) {
        need('jobs:attachments');
        const key = await requireJobKey(jobId);
        const id = uuid();
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        const aes = await C.cachedAesKey(key);
        const sealed = await C.seal(aes, rawBytes);
        const mime = (file as File).type || 'image/jpeg';
        const meta: JobAttachmentMeta = {
          caption: optsArg.caption,
          filename: optsArg.filename || (file as File).name || 'photo.jpg',
          taken_at: new Date().toISOString(),
          ...(optsArg.extra ? { extra: optsArg.extra } : {}),
        };
        const form = new FormData();
        form.append('id', id);
        form.append('app_id', addonId);
        form.append('category', optsArg.category || 'general');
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
        need('jobs:attachments');
        const key = await requireJobKey(jobId);
        const filename = attachment.file_url.split('/').pop() || '';
        const res = await api<Response>('GET', `/api/v2/attachments/${encodeURIComponent(filename)}`, { raw: true });
        const sealed = new Uint8Array(await res.arrayBuffer());
        const plain = await C.open(await C.cachedAesKey(key), sealed);
        return URL.createObjectURL(new Blob([plain], { type: attachment.mime || 'image/jpeg' }));
      },

      async remove(jobId, attachmentId) {
        need('jobs:attachments');
        await api('DELETE', `/api/v2/jobs/${jobId}/attachments/${attachmentId}`);
      },
    },

    records: {
      async list<T = any>(scopeType: AppRecordScope, scopeId: string, recordType?: string): Promise<AppRecordView<T>[]> {
        need('app_records:read_write');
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
        need('app_records:read_write');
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
        need('app_records:read_write');
        await api('DELETE', `/api/v2/app-records/${id}`);
      },
    },

    expenses: {
      async create(jobId, input) {
        need('expenses:write');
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
      list: () => { need(['orgs:read', 'jobs:read']); return listOrgs(); },
      listMembers: (orgId: string) => { need(['orgs:read', 'jobs:read']); return listOrgMembers(orgId); },
      listAssignments: (orgId: string, jobId?: string) => { need(['orgs:read', 'jobs:read']); return listOrgAssignments(orgId, jobId); },
    },

    ai: {
      async getSettings() {
        need('ai:vision');
        const s = await getBlob<any>('ai_settings', null);
        if (!s) return null;
        const configured = Boolean((s.ai_api_key || s.api_key) && (s.ai_base_url || s.base_url));
        // Security: Sandboxed addons (v2) NEVER receive the user's raw api_key — they call sdk.ai.vision() instead.
        if (isSandboxed) {
          return {
            configured,
            model: s.ai_model || s.model || 'gpt-4o-mini',
            use_on_device_ai: Boolean(s.use_on_device_ai),
          };
        }
        return {
          configured,
          api_key: s.ai_api_key || s.api_key || '',
          base_url: s.ai_base_url || s.base_url || 'https://api.openai.com/v1',
          model: s.ai_model || s.model || 'gpt-4o-mini',
          use_on_device_ai: Boolean(s.use_on_device_ai),
        };
      },

      async vision({ image, prompt, json = true }) {
        need('ai:vision');
        const s = await getBlob<any>('ai_settings', null);
        const apiKey = s?.ai_api_key || s?.api_key || '';
        const baseUrl = s?.ai_base_url || s?.base_url || 'https://api.openai.com/v1';
        const model = s?.ai_model || s?.model || 'gpt-4o-mini';
        if (s?.use_on_device_ai) {
          throw new Error('User selected on-device Tesseract OCR; use sdk.ai.ocrTextLocal instead.');
        }
        if (!apiKey || !baseUrl) {
          throw new Error('AI Vision is not configured in GlassExpense Settings → AI & OCR');
        }
        const { base64, mimeType } = await blobToResizedJpegBase64(image);
        return api<{ content: string }>('POST', '/api/ai/vision', {
          body: {
            profile: { base_url: baseUrl, model, api_key: apiKey, timeout_s: 30 },
            imageBase64: base64,
            mimeType,
            prompt,
            json,
          },
        });
      },

      async ocrTextLocal(file: File | Blob) {
        need('ai:vision');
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

    tax: {
      async setContribution(taxYear: number, data: TaxContribution) {
        need('tax:provide_mileage');
        const year = Math.floor(Number(taxYear));
        if (!Number.isFinite(year) || year < 2000 || year > 2100) throw new Error('Invalid tax year');
        const id = await deterministicUuid(`tax-contribution|${addonId}|${session.userId}|${year}`);
        const payload = {
          taxYear: year,
          businessMiles: typeof data.businessMiles === 'number' && Number.isFinite(data.businessMiles) ? Math.max(0, data.businessMiles) : 0,
          vehicles: Array.isArray(data.vehicles) ? data.vehicles.slice(0, 50) : [],
          updatedAt: new Date().toISOString(),
        };
        const enc = await C.encryptJson(session.keys.udk, payload, C.aad.appRecord(addonId, 'user', session.userId, id));
        await api('PUT', `/api/v2/app-records/${id}`, {
          body: { app_id: addonId, record_type: '_tax_contribution', scope_type: 'user', scope_id: session.userId, enc },
        });
      },
    },

    location: {
      /**
       * Runs Geolocation in the top-level host origin so iOS Safari / WebKit site permissions
       * granted to GlassExpense work seamlessly inside opaque-origin sandboxed addon iframes.
       */
      getCurrentPosition: async (opts = {}) => {
        need(['geolocation', 'tax:provide_mileage']);
        if (typeof navigator === 'undefined' || !navigator.geolocation) {
          throw new Error('Location services are not supported in this browser.');
        }
        return new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(
            (pos) => resolve({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
              accuracy: pos.coords.accuracy,
            }),
            (err) => {
              if (err.code === err.PERMISSION_DENIED) {
                reject(new Error('Location permission denied. Enable location access for this site in your browser settings.'));
              } else if (err.code === err.POSITION_UNAVAILABLE) {
                reject(new Error('Could not determine your current location.'));
              } else if (err.code === err.TIMEOUT) {
                reject(new Error('Location request timed out. Try again or type the address manually.'));
              } else {
                reject(new Error(err.message || 'Location lookup failed.'));
              }
            },
            {
              enableHighAccuracy: Boolean(opts?.enableHighAccuracy),
              timeout: Math.min(30_000, Math.max(2_000, Number(opts?.timeout) || 12_000)),
              maximumAge: Math.max(0, Number(opts?.maximumAge) ?? 60_000),
            },
          );
        });
      },
    },

    async proxyFetch<T = any>(
      proxyName: string,
      subpath = '',
      init: {
        method?: 'GET' | 'POST';
        query?: Record<string, string | number | boolean | undefined>;
        body?: any;
        overrideBaseUrl?: string;
      } = {}
    ): Promise<T> {
      const cleanName = encodeURIComponent(proxyName);
      const cleanSub = subpath ? `/${subpath.replace(/^\/+/, '')}` : '';
      const qs = new URLSearchParams();
      if (init.query) {
        for (const [k, v] of Object.entries(init.query)) {
          if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
        }
      }
      const qStr = qs.toString() ? `?${qs.toString()}` : '';
      const headers: Record<string, string> = { Authorization: `Bearer ${getSession().token}` };
      if (init.overrideBaseUrl?.trim()) headers['x-ge-proxy-base'] = init.overrideBaseUrl.trim();
      if (init.body !== undefined) headers['Content-Type'] = 'application/json';
      const resp = await fetch(`/api/addons/${encodeURIComponent(addonId)}/proxy/${cleanName}${cleanSub}${qStr}`, {
        method: init.method || 'GET',
        headers,
        ...(init.body !== undefined ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) } : {}),
      });
      const text = await resp.text();
      let parsed: any = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      if (!resp.ok) throw new Error(parsed?.error || `Proxy request failed (${resp.status})`);
      return parsed as T;
    },

    async getProxyEnv(): Promise<AddonProxyEnv> {
      return api<AddonProxyEnv>('GET', '/api/v2/addons/proxy-env');
    },

    async addonFetch<T = any>(subpath: string, init: { method?: string; body?: any } = {}): Promise<T> {
      const clean = subpath.replace(/^\/+/, '');
      return api<T>(init.method || 'GET', `/api/addons/${addonId}/${clean}`, init.body !== undefined ? { body: init.body } : {});
    },
  };
}

/** Reads declarative `_job_card` summaries written by sandboxed addons (zero addon JS execution on Job page). */
export async function loadDeclarativeJobCards(jobId: string): Promise<Array<{ addonId: string; card: AddonJobCardData }>> {
  let key: Uint8Array;
  try { key = await requireJobKey(jobId); } catch { return []; }
  try {
    const params = new URLSearchParams({ app_id: '*', scope_type: 'job', scope_id: jobId, record_type: '_job_card' });
    const rows = await api<any[]>('GET', `/api/v2/app-records?${params.toString()}`);
    const out: Array<{ addonId: string; card: AddonJobCardData }> = [];
    for (const r of rows || []) {
      try {
        const card = await C.decryptJson<AddonJobCardData>(key, r.enc, C.aad.appRecord(r.app_id, 'job', jobId, r.id));
        if (card?.title) out.push({ addonId: r.app_id, card });
      } catch { /* skip */ }
    }
    return out;
  } catch {
    return [];
  }
}

/** Reads declarative `_tax_contribution` records stored by sandboxed addons for `taxYear` (zero addon JS execution). */
export async function loadDeclarativeTaxContributions(taxYear: number): Promise<TaxContribution> {
  const s = getSession();
  let businessMiles = 0;
  const vehicles: NonNullable<TaxContribution['vehicles']> = [];
  try {
    const params = new URLSearchParams({ app_id: '*', scope_type: 'user', scope_id: s.userId, record_type: '_tax_contribution' });
    const rows = await api<any[]>('GET', `/api/v2/app-records?${params.toString()}`);
    for (const r of rows || []) {
      try {
        const d = await C.decryptJson<TaxContribution & { taxYear?: number }>(s.keys.udk, r.enc, C.aad.appRecord(r.app_id, 'user', s.userId, r.id));
        if (d?.taxYear !== taxYear) continue;
        if (typeof d.businessMiles === 'number' && Number.isFinite(d.businessMiles)) businessMiles += d.businessMiles;
        if (Array.isArray(d.vehicles)) vehicles.push(...d.vehicles);
      } catch { /* skip */ }
    }
  } catch { /* ignore */ }
  return { businessMiles, vehicles };
}
