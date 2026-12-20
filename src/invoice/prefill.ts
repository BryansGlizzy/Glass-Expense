import { addPartItem, createEmptyInvoice, createId, todayIso } from './model';
import { displayPhone, vehiclesOfIntake, type IntakeVehicle, type IntakeWarning, type JobIntake } from './intake';
import { DEFAULT_DETAILS_TITLE, FIELD_PRESETS, detailSetFor, effectiveRates, quoteVariable, type DetailSet, type InvoicingSettings } from './settings';
import type { DetailField, DocType, FeeLine, Invoice, InvoiceVehicle } from './types';

/**
 * Builds a new document from a job, its intake and the user's settings (docs/DOCUMENTATION.md §13.7). Pure.
 *
 * The first non-empty source wins. The website is the source of truth for rates (D3): a posted `quote` beats Settings, and every
 * resulting value stays editable per invoice. Fees come from the user's own fee list (those marked "add to every new document"); a fee
 * whose `quoteKey` matches a variable the website posted takes that amount. Detail fields come from the user's own field list, each
 * filled from the intake by its `key`. Nothing here is built in (D4). The result records WHERE values came from
 * (`provenance`) and a snapshot of what was filled, so "Refresh from job" can update only fields the user has not edited.
 */

export interface JobLike {
  id: string;
  title?: string;
  client_name?: string | null;
  client_email?: string | null;
  client_phone?: string | null;
  client_address?: string | null;
  invoice_number?: string | null;
  invoice_tag?: string | null;
  invoice_notes?: string | null;
  job_rate?: number | null;
}

export type Provenance = 'job' | 'intake' | 'website' | 'settings' | 'default';
export interface PrefillResult { invoice: Invoice; provenance: Record<string, Provenance>; warnings: IntakeWarning[] }

const addDays = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
};
const first = <T,>(...candidates: Array<[T | null | undefined | '', Provenance]>): [T | '', Provenance] => {
  for (const [v, p] of candidates) if (v !== null && v !== undefined && v !== '') return [v as T, p];
  return ['', 'default'];
};

/** Vehicle values a mechanic's website or GE-Automotive posts as `vehicle{...}` / `vehicles[0]`: they fill detail fields with the same keys. */
const vehicleValue = (intake: JobIntake | null, key: string): string => {
  if (!intake) return '';
  const primary = Array.isArray(intake.vehicles) && intake.vehicles.length > 0 ? intake.vehicles[0] : null;
  const v = intake.vehicle;
  const map: Record<string, unknown> = {
    year: primary?.year ?? v?.year,
    make: primary?.make || v?.make,
    model: primary?.model || v?.model,
    engine: primary?.engine || v?.engine,
    vin: primary?.vin || v?.vin,
    license_plate: primary?.licensePlate,
    licensePlate: primary?.licensePlate,
    mileage: primary?.mileage,
  };
  const x = map[key];
  return x === undefined || x === null ? '' : String(x);
};

/** True when the intake carries any automotive vehicle data (e.g. scanned/entered in GE-Automotive or posted by a booking form). */
const hasIntakeVehicleData = (intake: JobIntake | null): boolean => {
  if (!intake) return false;
  if (Array.isArray(intake.vehicles) && intake.vehicles.some(v => !!(v.year || v.make || v.model || v.vin || v.licensePlate || v.mileage || v.engine))) return true;
  const v = intake.vehicle;
  if (v && !!(v.year || v.make || v.model || v.vin || v.engine)) return true;
  const f = intake.fields;
  if (f && !!(f.vin || f.license_plate || f.mileage)) return true;
  return false;
};

/** The value for one detail field: the intake's `fields[key]`, a matching vehicle value, an unlabelled "Label: value" from the text, then the field's default. */
export function fieldValue(intake: JobIntake | null, def: { key: string; label: string; default: string }): { value: string; source: Provenance } {
  const fromFields = intake?.fields?.[def.key];
  if (fromFields) return { value: fromFields, source: 'intake' };
  const fromVehicle = vehicleValue(intake, def.key);
  if (fromVehicle) return { value: fromVehicle, source: 'intake' };
  if (intake) for (const [k, v] of Object.entries(intake.extra)) if (v && (k.toLowerCase() === def.label.toLowerCase() || k.toLowerCase() === def.key)) return { value: v, source: 'intake' };
  return { value: def.default, source: def.default ? 'settings' : 'default' };
}

function intakeVehicleToInvoiceVehicle(v: IntakeVehicle, detailSet: DetailSet | null): InvoiceVehicle {
  const year = v.year !== undefined && v.year !== null ? String(v.year) : '';
  const make = v.make || '';
  const model = v.model || '';
  const vin = v.vin || '';
  const licensePlate = v.licensePlate || '';
  const mileage = v.mileage || '';
  const engine = v.engine || '';
  const byKey: Record<string, string> = { year, make, model, vin, license_plate: licensePlate, mileage, engine };
  const details: DetailField[] | undefined = detailSet && detailSet.fields.length > 0
    ? detailSet.fields.map(def => ({ key: def.key, label: def.label, type: def.type, value: byKey[def.key] || def.default || '' }))
    : undefined;
  return {
    id: v.id || createId('veh'),
    year,
    make,
    model,
    vin,
    licensePlate,
    mileage,
    engine,
    serviceAdvisor: '',
    ...(details ? { details } : {}),
  };
}

export function buildNewInvoice(opts: {
  job: JobLike | null; intake?: JobIntake | null; settings: InvoicingSettings; docType?: DocType; now?: Date;
}): PrefillResult {
  const { job, settings, now = new Date() } = opts;
  const intake = opts.intake ?? null;
  const docType: DocType = opts.docType ?? 'estimate';
  const today = todayIso(now);
  const prov: Record<string, Provenance> = {};
  const take = <T,>(path: string, ...c: Array<[T | null | undefined | '', Provenance]>): T | '' => { const [v, p] = first<T>(...c); prov[path] = p; return v; };

  const rates = effectiveRates(settings);
  const quote = intake?.quote;
  const websiteQuote = settings.rates.followWebsite ? settings.rates.websiteQuote : null;
  const hourly = take<number>('rates.hourly', [quote?.hourlyRate, 'website'], [job?.job_rate && job.job_rate > 0 ? job.job_rate : null, 'job'], [rates.hourlyRate > 0 ? rates.hourlyRate : null, rates.fromWebsite ? 'website' : 'settings']);
  const taxRate = take<number>('settings.taxRate', [quote?.variables?.tax_rate, 'website'], [settings.tax.rate > 0 ? settings.tax.rate : null, 'settings']);

  // Fees: the user's own list. A fee follows a website variable when it names one (this job's quote first, then the latest quote seen).
  const fees: FeeLine[] = settings.fees.filter(t => t.auto).map(t => {
    const jobValue = t.quoteKey ? quoteVariable(quote, t.quoteKey) : undefined;
    const siteValue = t.quoteKey ? quoteVariable(websiteQuote, t.quoteKey) : undefined;
    const value = jobValue ?? siteValue ?? t.value;
    prov[`fees.${t.id}`] = jobValue !== undefined || siteValue !== undefined ? 'website' : 'settings';
    return { id: createId('fee'), label: t.label, kind: t.kind, value, cap: t.cap, taxable: t.taxable };
  });

  // Detail fields: the preset linked to this job's number (AUTO-A00001 → the set that lists AUTO), each field filled by its key.
  // When no custom detail set matches yet the job carries automotive vehicle data (e.g. synced from GE-Automotive), fall back to the
  // automotive preset so VIN, license plate, mileage, year/make/model and engine carry over to the invoice automatically.
  const detailSet = detailSetFor(settings.detailSets, [job?.invoice_number, job?.invoice_tag]);
  const fallbackAuto = !detailSet && hasIntakeVehicleData(intake) ? FIELD_PRESETS.automotive : null;
  const effectiveFieldDefs = detailSet?.fields ?? fallbackAuto?.fields ?? [];
  const fields: DetailField[] = effectiveFieldDefs.map(def => {
    const v = fieldValue(intake, def); prov[`details.${def.key}`] = v.source;
    return { key: def.key, label: def.label, type: def.type, value: v.value };
  });

  const ownPartsClause = intake?.partsPolicy === 'own-parts' ? settings.terms.ownPartsClause : '';
  const baseTerms = docType === 'estimate' ? settings.terms.estimateTerms : settings.terms.invoiceTerms;
  const terms = [baseTerms, ownPartsClause].filter(Boolean).join('\n\n');

  const intakeVehicles = vehiclesOfIntake(intake);
  const primaryVeh = intakeVehicles[0];
  const dueDays = docType === 'estimate' ? settings.defaults.estimateValidDays : settings.defaults.dueDays;
  const invoice = createEmptyInvoice({
    meta: {
      invoiceNumber: String(take('meta.invoiceNumber', [job?.invoice_number, 'job'])), date: today, dueDate: dueDays > 0 ? addDays(today, dueDays) : '',
      status: docType === 'estimate' ? 'Estimate' : 'Draft', docType, layout: settings.defaults.layout2 ? 2 : 1,
    },
    shop: { name: settings.shop.name, address: settings.shop.address, phone: settings.shop.phone, email: settings.shop.email, licenseNumber: settings.shop.licenseNumber },
    customer: {
      name: String(take('customer.name', [intake?.contact.name, 'intake'], [job?.client_name, 'job'])),
      phone: String(take('customer.phone', [intake?.contact.phone ? displayPhone(intake.contact.phone) : '', 'intake'], [job?.client_phone, 'job'])),
      email: String(take('customer.email', [intake?.contact.email, 'intake'], [job?.client_email, 'job'])),
      address: String(take('customer.address', [job?.client_address, 'job'], [intake?.location?.raw, 'intake'])),
    },
    ...(primaryVeh ? {
      vehicle: {
        year: primaryVeh.year !== undefined && primaryVeh.year !== null ? String(primaryVeh.year) : '',
        make: primaryVeh.make || '',
        model: primaryVeh.model || '',
        vin: primaryVeh.vin || intake?.fields?.vin || '',
        licensePlate: primaryVeh.licensePlate || intake?.fields?.license_plate || '',
        mileage: primaryVeh.mileage || intake?.fields?.mileage || '',
        engine: primaryVeh.engine || '',
        serviceAdvisor: '',
      },
    } : {}),
    settings: {
      taxRate: Number(taxRate) || 0, taxLabor: settings.tax.taxLabor, discountType: settings.defaults.discountType, discountValue: settings.defaults.discountValue,
      shopSuppliesRate: 0, shopSuppliesCap: 0, hazardousWasteFee: 0, travelFee: 0, miscFee: 0,
    },
    notes: {
      customerNotes: String(take('notes.customerNotes', [job?.invoice_notes, 'job'], [intake?.symptoms, 'intake'], [settings.terms.customerNotes, 'settings'])),
      termsAndConditions: take('notes.termsAndConditions', [terms, 'settings']) as string,
    },
  }, now);
  invoice.fees = fees;                                    // dynamic fees mode
  invoice.details = { title: detailSet?.title ?? fallbackAuto?.title ?? DEFAULT_DETAILS_TITLE, fields, ...(detailSet ? { setId: detailSet.id } : {}) };

  if (intakeVehicles.length > 1) {
    invoice.vehicles = intakeVehicles.map(v => intakeVehicleToInvoiceVehicle(v, detailSet));
    invoice.meta.pagePerVehicle = true;
  }

  // What was filled, so a later refresh only touches fields the user has not changed since.
  invoice.ge = { prefill: { at: now.toISOString(), hourlyRate: Number(hourly) || 0, rateSource: prov['rates.hourly'], snapshot: prefillSnapshot(invoice), jobId: job?.id ?? null } };
  return { invoice, provenance: prov, warnings: intake?.warnings ?? [] };
}

const PATHS = [
  'meta.invoiceNumber',
  'customer.name', 'customer.phone', 'customer.email', 'customer.address',
  'vehicle.year', 'vehicle.make', 'vehicle.model', 'vehicle.vin', 'vehicle.licensePlate', 'vehicle.mileage', 'vehicle.engine',
  'settings.taxRate', 'notes.customerNotes', 'notes.termsAndConditions',
] as const;

const getPath = (inv: Invoice, path: string): unknown => {
  if (path.startsWith('details.')) return inv.details?.fields.find(f => f.key === path.slice(8))?.value;
  return path.split('.').reduce<any>((o, k) => (o ? o[k] : undefined), inv);
};
const setPath = (inv: Invoice, path: string, value: unknown): Invoice => {
  if (path.startsWith('details.')) return inv.details ? { ...inv, details: { ...inv.details, fields: inv.details.fields.map(f => (f.key === path.slice(8) ? { ...f, value: String(value ?? '') } : f)) } } : inv;
  const [a, b] = path.split('.') as [keyof Invoice, string];
  return { ...inv, [a]: { ...(inv[a] as object), [b]: value } } as Invoice;
};
const pathsOf = (inv: Invoice): string[] => [...PATHS, ...(inv.details?.fields ?? []).map(f => `details.${f.key}`)];

export const prefillSnapshot = (inv: Invoice): Record<string, unknown> => Object.fromEntries(pathsOf(inv).map(p => [p, getPath(inv, p)]));

/**
 * "Refresh from job": takes `fresh` (a new prefill) and applies a value only where the user has NOT edited it since the last
 * prefill (current value still equals the stored snapshot). Never overwrites edits. Returns the new invoice and what changed.
 */
export function refreshFromJob(current: Invoice, fresh: Invoice): { invoice: Invoice; changed: string[] } {
  const snap = ((current.ge?.prefill as any)?.snapshot ?? {}) as Record<string, unknown>;
  let out = current; const changed: string[] = [];

  // If the existing document had no detail fields at all yet (e.g. created before vehicle info was scanned/saved in GE-Automotive),
  // adopt the freshly populated detail fields cleanly.
  if ((!out.details || out.details.fields.length === 0) && fresh.details && fresh.details.fields.some(f => f.value.trim() !== '')) {
    out = { ...out, details: { ...fresh.details, fields: fresh.details.fields.map(f => ({ ...f })) } };
    for (const f of fresh.details.fields) {
      if (f.value.trim() !== '') changed.push(`details.${f.key}`);
    }
  }

  for (const p of pathsOf(fresh)) {
    if (changed.includes(p)) continue;
    if (p.startsWith('details.') && !out.details?.fields.some(f => f.key === p.slice(8))) continue;
    const mine = getPath(out, p), was = snap[p], now = getPath(fresh, p);
    const isUneditedBlank = was === undefined && (mine === '' || mine === 0 || mine === undefined);
    if ((mine === was || isUneditedBlank) && mine !== now) { out = setPath(out, p, now); changed.push(p); }
  }
  // Merge any additional vehicles or newly scanned blank vehicle fields (VIN, plate, mileage, etc.) without overwriting user edits.
  if (Array.isArray(fresh.vehicles) && fresh.vehicles.length > 1) {
    const existing = Array.isArray(out.vehicles) ? out.vehicles : [];
    const byId = new Map(existing.map(v => [v.id, v]));
    let vehChanged = false;
    const merged: InvoiceVehicle[] = fresh.vehicles.map(fv => {
      const cur = byId.get(fv.id);
      if (!cur) { vehChanged = true; return fv; }
      const nextVeh: InvoiceVehicle = { ...cur };
      for (const k of ['year', 'make', 'model', 'vin', 'licensePlate', 'mileage', 'engine'] as const) {
        if (!nextVeh[k] && fv[k]) { nextVeh[k] = fv[k]; vehChanged = true; }
      }
      if (Array.isArray(fv.details) && fv.details.length > 0) {
        if (!Array.isArray(nextVeh.details) || nextVeh.details.length === 0) {
          nextVeh.details = fv.details.map(d => ({ ...d }));
          vehChanged = true;
        } else {
          const fvByKey = new Map(fv.details.map(d => [d.key, d.value]));
          let detChanged = false;
          const nextDetails = nextVeh.details.map(d => {
            const incoming = fvByKey.get(d.key);
            if (!d.value && incoming) { detChanged = true; return { ...d, value: incoming }; }
            return d;
          });
          if (detChanged) { nextVeh.details = nextDetails; vehChanged = true; }
        }
      }
      return nextVeh;
    });
    for (const cur of existing) {
      if (!fresh.vehicles.some(fv => fv.id === cur.id)) merged.push(cur);
    }
    if (vehChanged || existing.length === 0) {
      out = { ...out, vehicles: merged, meta: { ...out.meta, pagePerVehicle: out.meta.pagePerVehicle ?? true } };
      changed.push('vehicles');
    }
  }
  // Only refreshed fields get a new baseline; a field the user edited keeps its old one, so it is still recognised as edited next time.
  if (changed.length) out = { ...out, ge: { ...(out.ge || {}), prefill: { ...((out.ge?.prefill as object) || {}), snapshot: { ...snap, ...Object.fromEntries(changed.map(p => [p, getPath(out, p)])) } } } };
  return { invoice: out, changed };
}

export interface BillableExpense { id: string; amount: number; description: string | null; entry_type: string }

/** Part lines from a job's expenses with a markup %, never adding the same expense twice (ids kept in `ge.fromExpense`). */
export function partsFromExpenses(invoice: Invoice, expenses: BillableExpense[], markupPercent: number): Invoice {
  const used = new Set<string>(Array.isArray(invoice.ge?.fromExpense) ? (invoice.ge!.fromExpense as string[]) : []);
  const factor = 1 + Math.max(0, Math.min(1000, Number(markupPercent) || 0)) / 100;
  let out = invoice;
  for (const e of expenses) {
    if (e.entry_type === 'income' || used.has(e.id) || !(e.amount > 0)) continue;
    out = addPartItem(out, { description: e.description || 'Expense', quantity: 1, unitPrice: Math.round(e.amount * factor * 100) / 100 });
    used.add(e.id);
  }
  return { ...out, ge: { ...(out.ge || {}), fromExpense: [...used] } };
}
