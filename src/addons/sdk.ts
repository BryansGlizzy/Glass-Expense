import React from 'react';
import * as C from '../e2ee/crypto';
import { api, getSession, requireJobKey, invalidate } from '../e2ee/session';
import { listJobs, getJob, writeJob, getBlob, uuid, deterministicUuid, type JobBlob, type JobView } from '../e2ee/store';
import { listOrgs, listOrgMembers, listOrgAssignments, getOrgKey } from '../e2ee/orgs';
import {
  getCustomer as e2eeGetCustomer, getJobCustomer as e2eeGetJobCustomer,
  linkJobToCustomer as e2eeLinkJobToCustomer, listCustomerJobHistory as e2eeListCustomerJobHistory,
  listCustomers as e2eeListCustomers, listCustomerSubjects as e2eeListCustomerSubjects,
  upsertCustomer as e2eeUpsertCustomer, upsertCustomerSubject as e2eeUpsertCustomerSubject,
} from '../e2ee/customers';
import { loadInvoicingSettings } from '../e2ee/handlers/invoicing';
import { addIncomeEntry, invoicesApi } from '../invoice/client';
import { buildNewInvoice, refreshFromJob } from '../invoice/prefill';
import { displayPhone, resolveJobIntake, type IntakeVehicle, type JobIntake } from '../invoice/intake';
import { createId, todayIso } from '../invoice/model';
import { formatCurrency, roundCurrency } from '../invoice/format';
import { calculateTotals } from '../invoice/totals';
import { recordPayment as applyInvoicePayment, summarizePayments } from '../invoice/salestax';
import { geOf, withGe } from '../invoice/ge';
import { PAYMENT_METHOD_KEYS, type InvoicingSettings } from '../invoice/settings';
import type { FeeLine, Invoice } from '../invoice/types';
import type {
  AddonJobCardData, AddonProxyEnv, AppRecordScope, AppRecordView, EstimateLineInput, GeAddonSdk,
  JobAttachmentMeta, JobAttachmentView, JobInvoiceSummary, RecordJobPaymentInput, TaxContribution,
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

/**
 * Pure helper (exported for unit tests) that routes addon estimate items into the right invoice buckets:
 *  - `kind === 'labor'` -> `laborItems`
 *  - `kind === 'fee'` -> `fees` (Fees, Tax & Totals dynamic fee lines; migrates legacy fixed fees if needed)
 *  - `materials` / `custom` / default -> `partItems`
 */
export function applyEstimateItemsToInvoice(
  baseInv: Invoice,
  items: readonly EstimateLineInput[],
  technician: string,
): Invoice {
  const addedLabor = items
    .filter(it => it.kind === 'labor')
    .map(it => ({
      id: uuid(),
      description: String(it.description || '').slice(0, 300),
      technician,
      hours: Number(it.quantity) || 1,
      rate: roundCurrency(Number(it.unitPrice) || 0),
      ...(it.vehicleId ? { vehicleId: String(it.vehicleId).slice(0, 64) } : {}),
    }));

  const addedParts = items
    .filter(it => it.kind !== 'labor' && it.kind !== 'fee')
    .map(it => ({
      id: uuid(),
      partNumber: '',
      description: String(it.description || '').slice(0, 300),
      quantity: Number(it.quantity) || 1,
      unitPrice: roundCurrency(Number(it.unitPrice) || 0),
      ...(it.vehicleId ? { vehicleId: String(it.vehicleId).slice(0, 64) } : {}),
    }));

  const feeInputs = items.filter(it => it.kind === 'fee');
  let nextFees: FeeLine[] | undefined = Array.isArray(baseInv.fees) ? [...baseInv.fees] : undefined;
  let nextSettings = baseInv.settings;

  if (feeInputs.length > 0) {
    // If this is an older legacy fixed-fee invoice, migrate any non-zero fixed fees into dynamic `fees`
    // so the appended fee appears cleanly under "Fees, Tax & Totals" without losing existing fees.
    if (!nextFees) {
      nextFees = [];
      const st = baseInv.settings;
      if (st.shopSuppliesRate > 0) {
        nextFees.push({ id: createId('fee'), label: 'Shop Supplies Fee', kind: 'percentOfLabor', value: st.shopSuppliesRate, cap: st.shopSuppliesCap || 0, taxable: false });
      }
      if (st.hazardousWasteFee > 0) {
        nextFees.push({ id: createId('fee'), label: 'Hazardous Waste Fee', kind: 'flat', value: st.hazardousWasteFee, cap: 0, taxable: false });
      }
      if (st.travelFee > 0) {
        nextFees.push({ id: createId('fee'), label: 'Travel Fee', kind: 'flat', value: st.travelFee, cap: 0, taxable: false });
      }
      if (st.miscFee > 0) {
        nextFees.push({ id: createId('fee'), label: 'Misc. Fee', kind: 'flat', value: st.miscFee, cap: 0, taxable: false });
      }
      nextSettings = { ...st, shopSuppliesRate: 0, shopSuppliesCap: 0, hazardousWasteFee: 0, travelFee: 0, miscFee: 0 };
    }

    for (const it of feeInputs) {
      const label = String(it.description || 'Fee').trim().slice(0, 60) || 'Fee';
      const amount = roundCurrency((Number(it.quantity) || 1) * (Number(it.unitPrice) || 0));
      const taxable = Boolean(it.taxable);
      const existingIdx = nextFees.findIndex(f => f.label.trim().toLowerCase() === label.toLowerCase());
      if (existingIdx >= 0) {
        // If an auto-added fee with the same label exists at $0, populate it; otherwise avoid duplicating an identical fee.
        if (nextFees[existingIdx].value === 0 && amount > 0) {
          nextFees[existingIdx] = { ...nextFees[existingIdx], kind: 'flat', value: amount, taxable };
        }
      } else {
        nextFees.push({
          id: createId('fee'),
          label,
          kind: 'flat',
          value: amount,
          cap: 0,
          taxable,
        });
      }
    }
  }

  return {
    ...baseInv,
    settings: nextSettings,
    laborItems: [...(baseInv.laborItems || []), ...addedLabor],
    partItems: [...(baseInv.partItems || []), ...addedParts],
    ...(nextFees !== undefined ? { fees: nextFees } : {}),
  };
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

function buildJobInvoiceSummary(
  rec: { id: string; invoice: Invoice } | null | undefined,
  settings: InvoicingSettings,
): JobInvoiceSummary {
  const paymentMethods = PAYMENT_METHOD_KEYS.map(key => ({
    key,
    label: settings.payments[key]?.label || key,
    enabled: Boolean(settings.payments[key]?.enabled),
  }));
  if (!rec) {
    return {
      invoiceId: null,
      docType: null,
      status: null,
      invoiceNumber: '',
      grandTotal: 0,
      paid: 0,
      balance: 0,
      fullyPaid: false,
      payments: [],
      paymentMethods,
    };
  }
  const inv = rec.invoice;
  const totals = calculateTotals(inv);
  const sum = summarizePayments(inv, totals);
  const payments = geOf(inv).payments;
  const isPaid = inv.meta.status === 'Paid' || sum.fullyPaid;
  return {
    invoiceId: rec.id,
    docType: inv.meta.docType,
    status: inv.meta.status,
    invoiceNumber: inv.meta.invoiceNumber || '',
    grandTotal: totals.grandTotal,
    paid: sum.paid,
    balance: sum.balance,
    fullyPaid: isPaid,
    payments,
    paymentMethods,
  };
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
        let nextVehicles: IntakeVehicle[] | undefined = existingIntake.vehicles;
        let nextVehicle = { ...(existingIntake.vehicle ?? {}), ...(patch.vehicle ?? {}) };
        let nextFields = { ...(existingIntake.fields ?? {}), ...(patch.fields ?? {}) };

        if (Array.isArray(patch.vehicles)) {
          const cleanVehicles: IntakeVehicle[] = patch.vehicles.slice(0, 20).map((v, idx) => {
            const id = typeof v?.id === 'string' && /^[\w.:-]{1,64}$/.test(v.id) ? v.id : `veh-${idx + 1}`;
            const yearNum = v?.year !== undefined && v?.year !== '' && Number.isInteger(Number(v.year)) ? Number(v.year) : undefined;
            const yearStr = v?.year !== undefined && v?.year !== null ? String(v.year).trim().slice(0, 10) : '';
            return {
              id,
              ...(yearNum ? { year: yearNum } : yearStr ? { year: yearStr } : {}),
              ...(v?.make ? { make: String(v.make).trim().slice(0, 60) } : {}),
              ...(v?.model ? { model: String(v.model).trim().slice(0, 80) } : {}),
              ...(v?.engine ? { engine: String(v.engine).trim().slice(0, 100) } : {}),
              ...(v?.vin ? { vin: String(v.vin).trim().toUpperCase().slice(0, 17) } : {}),
              ...(v?.licensePlate ? { licensePlate: String(v.licensePlate).trim().toUpperCase().slice(0, 20) } : {}),
              ...(v?.mileage ? { mileage: String(v.mileage).replace(/[^0-9]/g, '').slice(0, 20) } : {}),
              ...(v?.notes ? { notes: String(v.notes).trim().slice(0, 500) } : {}),
            };
          });
          nextVehicles = cleanVehicles.length ? cleanVehicles : undefined;
          // Always mirror primary vehicle (vehicles[0]) into legacy `vehicle` & `fields` for full backward compatibility.
          const primary = cleanVehicles[0];
          if (primary) {
            const yNum = primary.year !== undefined && Number.isInteger(Number(primary.year)) ? Number(primary.year) : undefined;
            nextVehicle = {
              ...(yNum ? { year: yNum } : {}),
              make: primary.make || '',
              model: primary.model || '',
              engine: primary.engine || '',
              vin: primary.vin || '',
            };
            nextFields = {
              ...nextFields,
              license_plate: primary.licensePlate || '',
              mileage: primary.mileage || '',
            };
          }
        }

        const nextIntake: JobIntake = {
          ...existingIntake,
          v: 1,
          vehicle: nextVehicle,
          ...(nextVehicles ? { vehicles: nextVehicles } : {}),
          fields: nextFields,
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

        // Non-destructively sync newly saved vehicle/intake info into any existing editable Estimate or Draft invoice for this job.
        if (updated) {
          try {
            const [allInvoices, invSettings] = await Promise.all([invoicesApi.list(), loadInvoicingSettings()]);
            const editableDrafts = allInvoices.filter(
              r => r.job_id === jobId && r.can_edit && (r.invoice.meta?.docType === 'estimate' || r.invoice.meta?.status === 'Draft'),
            );
            const resolvedIntake = resolveJobIntake(updated);
            for (const draft of editableDrafts) {
              const fresh = buildNewInvoice({ job: updated, intake: resolvedIntake, settings: invSettings, docType: draft.invoice.meta.docType }).invoice;
              const refreshed = refreshFromJob(draft.invoice, fresh);
              if (refreshed.changed.length > 0) {
                await invoicesApi.update(draft.id, refreshed.invoice, draft.rev);
              }
            }
          } catch { /* non-blocking: job intake is already saved */ }
        }

        return updated ? hydrateJob(updated) : null;
      },

      async appendEstimateItems(jobId: string, items: EstimateLineInput[]) {
        need('invoices:draft');
        if (!items.length) throw new Error('At least one line item is required');
        const [all, job, settings] = await Promise.all([invoicesApi.list(), getJob(jobId), loadInvoicingSettings()]);
        const intake = job ? resolveJobIntake(job) : null;
        const draft = all.find(r => r.job_id === jobId && r.invoice.meta?.docType === 'estimate');

        if (draft) {
          let baseInv = draft.invoice;
          if (job) {
            const fresh = buildNewInvoice({ job, intake, settings, docType: 'estimate' }).invoice;
            baseInv = refreshFromJob(baseInv, fresh).invoice;
          }
          const updated = applyEstimateItemsToInvoice(baseInv, items, session.username);
          await invoicesApi.update(draft.id, updated, draft.rev);
          return { invoiceId: draft.id };
        }

        const built = buildNewInvoice({ job, intake, settings, docType: 'estimate' }).invoice;
        const inv = applyEstimateItemsToInvoice(built, items, session.username);
        const estId = await deterministicUuid(`estimate|${jobId}`);
        const created = await invoicesApi.create(jobId, inv, estId);
        return { invoiceId: created.id };
      },

      async getInvoiceSummary(jobId: string): Promise<JobInvoiceSummary> {
        need(['invoices:draft', 'invoices:payment', 'jobs:read']);
        const [all, settings] = await Promise.all([invoicesApi.list(), loadInvoicingSettings()]);
        const forJob = all.filter(r => r.job_id === jobId);
        const rec = forJob.find(r => r.invoice.meta?.docType === 'invoice') || forJob[0] || null;
        return buildJobInvoiceSummary(rec, settings);
      },

      async recordPayment(jobId: string, input: RecordJobPaymentInput): Promise<JobInvoiceSummary> {
        need(['invoices:payment', 'invoices:draft']);
        need('expenses:write');
        const method = String(input?.method || '').trim().slice(0, 20);
        if (!method) throw new Error('Select a payment method.');
        const date = input?.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : todayIso();
        const reference = String(input?.reference || '').trim().slice(0, 200);

        const [all, job, settings] = await Promise.all([invoicesApi.list(), getJob(jobId), loadInvoicingSettings()]);
        const forJob = all.filter(r => r.job_id === jobId);
        let rec = forJob.find(r => r.invoice.meta?.docType === 'invoice') || forJob[0] || null;

        // If no invoice/estimate exists yet for this job, create an Estimate draft (never auto-finalizes).
        if (!rec) {
          const intake = job ? resolveJobIntake(job) : null;
          const built = buildNewInvoice({ job, intake, settings, docType: 'estimate' }).invoice;
          const estId = await deterministicUuid(`estimate|${jobId}`);
          rec = await invoicesApi.create(jobId, built, estId);
        }

        const totals = calculateTotals(rec.invoice);
        const before = summarizePayments(rec.invoice, totals);
        const amount = input?.amount !== undefined && Number(input.amount) > 0
          ? roundCurrency(Number(input.amount))
          : before.balance;
        if (!(amount > 0)) {
          throw new Error(before.fullyPaid ? 'This document is already paid in full.' : 'Enter a payment amount greater than zero.');
        }

        // Record payment directly on the invoice OR estimate without finalizing the estimate.
        const applied = applyInvoicePayment(
          rec.invoice,
          { id: uuid(), method, amount, date, reference },
          { mode: settings.tax.incomeMode, allowEstimate: true },
        );
        const saved = await invoicesApi.update(rec.id, applied.invoice, rec.rev);

        // Deterministic income entry ID ensures retries/sync never double-post.
        const entryId = await deterministicUuid(`invoice-payment|${saved.id}|${applied.payment.id}`);
        const docWord = saved.invoice.meta.docType === 'invoice' ? 'Invoice' : 'Estimate';
        const desc = `${docWord} ${saved.invoice.meta.invoiceNumber || ''} payment (${method})${applied.payment.taxPortion > 0 ? ` — excludes ${formatCurrency(applied.payment.taxPortion)} sales tax` : ''}`.replace(/\s+/g, ' ').trim();
        await addIncomeEntry(jobId, entryId, applied.income, desc, date);

        const withEntry = withGe(saved.invoice, {
          payments: geOf(saved.invoice).payments.map(x => (x.id === applied.payment.id ? { ...x, incomeEntryId: entryId } : x)),
        });
        const finalRec = await invoicesApi.update(saved.id, withEntry, saved.rev);
        return buildJobInvoiceSummary(finalRec, settings);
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
        const vehicleId = typeof optsArg.vehicleId === 'string' && optsArg.vehicleId.trim()
          ? optsArg.vehicleId.trim().slice(0, 64)
          : typeof optsArg.extra?.vehicleId === 'string' && optsArg.extra.vehicleId.trim()
            ? optsArg.extra.vehicleId.trim().slice(0, 64)
            : undefined;
        const vehicleLabel = typeof optsArg.vehicleLabel === 'string' && optsArg.vehicleLabel.trim()
          ? optsArg.vehicleLabel.trim().slice(0, 120)
          : typeof optsArg.extra?.vehicleLabel === 'string' && optsArg.extra.vehicleLabel.trim()
            ? optsArg.extra.vehicleLabel.trim().slice(0, 120)
            : undefined;
        const meta: JobAttachmentMeta = {
          caption: optsArg.caption,
          filename: optsArg.filename || (file as File).name || 'photo.jpg',
          taken_at: new Date().toISOString(),
          ...(vehicleId ? { vehicleId } : {}),
          ...(vehicleLabel ? { vehicleLabel } : {}),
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

    customers: {
      list: (optsArg) => { need('customers:read'); return e2eeListCustomers(optsArg); },
      get: (customerId) => { need(['customers:read', 'jobs:read']); return e2eeGetCustomer(customerId); },
      getForJob: (jobId) => { need(['customers:read', 'jobs:read']); return e2eeGetJobCustomer(jobId); },
      upsert: (input) => { need('customers:write'); return e2eeUpsertCustomer(input); },
      listSubjects: (customerId, optsArg) => { need(['customers:read', 'jobs:read']); return e2eeListCustomerSubjects(customerId, optsArg); },
      upsertSubject: (customerId, input) => { need(['customers:write', 'jobs:write_intake']); return e2eeUpsertCustomerSubject(customerId, input); },
      linkJob: (jobId, customerId, subjectIds) => { need(['customers:write', 'jobs:write_intake']); return e2eeLinkJobToCustomer(jobId, customerId, subjectIds); },
      listJobHistory: (customerId, optsArg) => { need(['customers:read', 'jobs:read']); return e2eeListCustomerJobHistory(customerId, optsArg); },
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

      async ocrTextLocal(file: File | Blob, opts?: { target?: 'vin' | 'plate' | 'odometer' | 'any'; scanBarcodes?: boolean }) {
        need('ai:vision');
        const { runLocalOcr } = await import('../utils/ocr');
        const url = URL.createObjectURL(file);
        try {
          const res = await runLocalOcr(url, 'paddleocr', undefined, {
            target: opts?.target ?? 'any',
            scanBarcodes: opts?.scanBarcodes ?? true,
          });
          return res?.generated_text || '';
        } finally {
          URL.revokeObjectURL(url);
        }
      },

      async ocrLocalDetailed(file: File | Blob, opts?: { target?: 'vin' | 'plate' | 'odometer' | 'any'; scanBarcodes?: boolean }) {
        need('ai:vision');
        const { runLocalOcr } = await import('../utils/ocr');
        const url = URL.createObjectURL(file);
        try {
          const res = await runLocalOcr(url, 'paddleocr', undefined, {
            target: opts?.target ?? 'any',
            scanBarcodes: opts?.scanBarcodes ?? true,
          });
          return {
            text: res.generated_text,
            engine: res.engine,
            durationMs: res.durationMs,
            barcodes: res.barcodes,
            ...(res.barcodeError ? { barcodeError: res.barcodeError } : {}),
            ...(res.paddleError ? { paddleError: res.paddleError } : {}),
            ...(res.tesseractError ? { tesseractError: res.tesseractError } : {}),
          };
        } finally {
          URL.revokeObjectURL(url);
        }
      },

      async scanBarcodes(file: File | Blob) {
        need('ai:vision');
        const { scanBarcodesLocal } = await import('../utils/ocr');
        return scanBarcodesLocal(file);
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
