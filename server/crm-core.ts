import crypto from 'crypto';
import db from './db.js';
import {
  blindIndexHashServer, decryptEnvelopeServer, deriveCustomerKeyServer, encryptEnvelopeServer, sealRawServer,
} from './server-crypto.js';
import { normalizeEmail, normalizePhone, parseAddress, type IntakeVehicle, type JobIntake } from '../src/invoice/intake.ts';
import {
  normalizeCustomerRecord, normalizeCustomerSubject,
  type CustomerRecord, type CustomerSubject, type CustomerView, type SubjectKind,
} from '../src/crm/types.ts';

/**
 * Shared server-side CRM engine for delegated API keys (Agent API `/api/agent/v1/customers/*`
 * and Customer Portal API `/api/portal/v1/*`).
 *
 * Uses the exact same HKDF per-customer key derivation and HMAC-SHA256 blind indexing as the browser
 * (`src/e2ee/crypto.ts`), so records written by a website/portal open seamlessly in the owner's browser
 * and vice versa.
 */

export function findCustomerRowByContact(
  ownerId: string,
  crmIndexKey: Buffer,
  contact: { email?: string; phone?: string },
): { id: string; owner_id: string; status: string; enc: string; rev: number; created_at: string; updated_at: string } | null {
  const normEmail = normalizeEmail(contact.email);
  if (normEmail) {
    const eh = blindIndexHashServer(crmIndexKey, normEmail);
    const byEmail = db.prepare("SELECT * FROM customers WHERE owner_id = ? AND email_hash = ? AND status != 'archived' LIMIT 1").get(ownerId, eh) as any;
    if (byEmail) return byEmail;
  }
  const normPhone = normalizePhone(contact.phone);
  if (normPhone) {
    const ph = blindIndexHashServer(crmIndexKey, normPhone);
    const byPhone = db.prepare("SELECT * FROM customers WHERE owner_id = ? AND phone_hash = ? AND status != 'archived' LIMIT 1").get(ownerId, ph) as any;
    if (byPhone) return byPhone;
  }
  return null;
}

export function decryptCustomerRow(ownerId: string, crmKey: Buffer, row: any, includeSubjects = false): CustomerView | null {
  if (!row?.enc) return null;
  try {
    const cKey = deriveCustomerKeyServer(crmKey, row.id);
    const data = decryptEnvelopeServer<CustomerRecord>(cKey, row.enc, `customer|${ownerId}|${row.id}`);
    const acct = db.prepare('SELECT 1 FROM customer_accounts WHERE customer_id = ?').get(row.id);
    const subjects = includeSubjects ? listSubjectsServer(ownerId, crmKey, row.id, { includeArchived: false }) : undefined;
    const subjectCount = subjects
      ? subjects.length
      : Number((db.prepare('SELECT COUNT(*) AS c FROM customer_subjects WHERE customer_id = ? AND is_archived = 0').get(row.id) as any)?.c || 0);
    return {
      ...normalizeCustomerRecord({ ...data, id: row.id }),
      status: row.status || 'active',
      rev: Number(row.rev) || 1,
      hasPortalAccount: Boolean(acct),
      subjectCount,
      ...(subjects ? { subjects } : {}),
    };
  } catch {
    return null;
  }
}

export function getCustomerServer(ownerId: string, crmKey: Buffer, customerId: string, includeSubjects = true): CustomerView | null {
  const row = db.prepare('SELECT * FROM customers WHERE id = ? AND owner_id = ?').get(customerId, ownerId) as any;
  if (!row) return null;
  return decryptCustomerRow(ownerId, crmKey, row, includeSubjects);
}

export function listCustomersServer(
  ownerId: string,
  crmKey: Buffer,
  crmIndexKey: Buffer,
  opts: { email?: string; phone?: string; search?: string; includeArchived?: boolean; limit?: number } = {},
): CustomerView[] {
  if (opts.email || opts.phone) {
    const hit = findCustomerRowByContact(ownerId, crmIndexKey, { email: opts.email, phone: opts.phone });
    if (!hit) return [];
    const view = decryptCustomerRow(ownerId, crmKey, hit, true);
    return view ? [view] : [];
  }
  const rows = db.prepare(`
    SELECT * FROM customers
    WHERE owner_id = ? ${opts.includeArchived ? '' : "AND status != 'archived'"}
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(ownerId, Math.min(500, Math.max(1, opts.limit ?? 200))) as any[];

  const q = (opts.search || '').trim().toLowerCase();
  const out: CustomerView[] = [];
  for (const r of rows) {
    const view = decryptCustomerRow(ownerId, crmKey, r, true);
    if (!view) continue;
    const matchText = [
      view.displayName,
      view.email,
      view.phone,
      view.company,
      ...view.tags,
      ...(view.subjects || []).flatMap(s => [s.label, ...Object.values(s.fields)]),
    ];
    if (!q || matchText.some(v => String(v || '').toLowerCase().includes(q))) {
      out.push(view);
    }
  }
  return out;
}

export function upsertCustomerServer(
  ownerId: string,
  crmKey: Buffer,
  crmIndexKey: Buffer,
  input: Partial<CustomerRecord> & { id?: string; status?: 'active' | 'archived' | 'blocked'; orgId?: string | null },
): CustomerView {
  const existingRow = input.id
    ? (db.prepare('SELECT * FROM customers WHERE id = ? AND owner_id = ?').get(input.id, ownerId) as any)
    : null;
  const id = existingRow ? existingRow.id : (input.id || crypto.randomUUID());
  const existing = existingRow ? decryptCustomerRow(ownerId, crmKey, existingRow, false) : null;

  const merged = normalizeCustomerRecord({
    ...(existing ?? {}),
    ...input,
    addresses: input.addresses ?? existing?.addresses ?? [],
    fields: { ...(existing?.fields ?? {}), ...(input.fields ?? {}) },
    tags: input.tags ?? existing?.tags ?? [],
    id,
    createdAt: existing?.createdAt ?? input.createdAt,
  });

  const normEmail = normalizeEmail(merged.email);
  const normPhone = normalizePhone(merged.phone);
  if (normEmail) merged.email = normEmail;
  if (normPhone) merged.phone = normPhone;

  const cKey = deriveCustomerKeyServer(crmKey, id);
  const enc = encryptEnvelopeServer(cKey, merged, `customer|${ownerId}|${id}`);
  const emailHash = normEmail ? blindIndexHashServer(crmIndexKey, normEmail) : null;
  const phoneHash = normPhone ? blindIndexHashServer(crmIndexKey, normPhone) : null;
  const status = input.status || existingRow?.status || 'active';

  if (existingRow) {
    db.prepare(`
      UPDATE customers
      SET enc = ?, email_hash = ?, phone_hash = ?, status = ?, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(enc, emailHash, phoneHash, status, id);
  } else {
    db.prepare(`
      INSERT INTO customers (id, owner_id, org_id, email_hash, phone_hash, status, enc, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `).run(id, ownerId, input.orgId ?? null, emailHash, phoneHash, status, enc);
  }
  return getCustomerServer(ownerId, crmKey, id, true)!;
}

export function listSubjectsServer(
  ownerId: string,
  crmKey: Buffer,
  customerId: string,
  opts: { kind?: SubjectKind; includeArchived?: boolean } = {},
): CustomerSubject[] {
  const rows = db.prepare(`
    SELECT * FROM customer_subjects
    WHERE customer_id = ? AND owner_id = ? ${opts.includeArchived ? '' : 'AND is_archived = 0'}
    ORDER BY created_at ASC
  `).all(customerId, ownerId) as any[];
  const cKey = deriveCustomerKeyServer(crmKey, customerId);
  const out: CustomerSubject[] = [];
  for (const r of rows) {
    try {
      const sd = decryptEnvelopeServer<CustomerSubject>(cKey, r.enc, `subject|${customerId}|${r.id}`);
      const norm = normalizeCustomerSubject({ ...sd, id: r.id, customerId, archived: Boolean(r.is_archived) });
      if (!opts.kind || norm.kind === opts.kind) out.push(norm);
    } catch { /* skip */ }
  }
  return out;
}

export function upsertSubjectServer(
  ownerId: string,
  crmKey: Buffer,
  customerId: string,
  input: Partial<CustomerSubject> & { id?: string; labelTemplate?: string },
): CustomerSubject {
  const existingRow = input.id
    ? (db.prepare('SELECT * FROM customer_subjects WHERE id = ? AND customer_id = ? AND owner_id = ?').get(input.id, customerId, ownerId) as any)
    : null;
  const subjectId = existingRow ? existingRow.id : (input.id || crypto.randomUUID());
  const cKey = deriveCustomerKeyServer(crmKey, customerId);
  let existing: CustomerSubject | null = null;
  if (existingRow?.enc) {
    try { existing = decryptEnvelopeServer<CustomerSubject>(cKey, existingRow.enc, `subject|${customerId}|${subjectId}`); } catch { /* ignore */ }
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
  const enc = encryptEnvelopeServer(cKey, merged, `subject|${customerId}|${subjectId}`);
  const isArchived = merged.archived ? 1 : 0;

  if (existingRow) {
    db.prepare(`
      UPDATE customer_subjects
      SET kind = ?, schema_key = ?, is_archived = ?, enc = ?, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(merged.kind, merged.schemaKey, isArchived, enc, subjectId);
  } else {
    db.prepare(`
      INSERT INTO customer_subjects (id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `).run(subjectId, customerId, ownerId, merged.kind, merged.schemaKey, isArchived, enc);
  }
  return merged;
}

export function linkJobToCustomerServer(
  jobId: string,
  jobKey: Buffer,
  crmKey: Buffer,
  customerId: string,
  subjectIds: string[] = [],
): void {
  const cKey = deriveCustomerKeyServer(crmKey, customerId);
  const wrapped = sealRawServer(jobKey, cKey, `job-customer|${jobId}|${customerId}`);
  db.transaction(() => {
    db.prepare('UPDATE jobs SET customer_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(customerId, jobId);
    db.prepare('DELETE FROM job_subjects WHERE job_id = ?').run(jobId);
    const ins = db.prepare('INSERT OR IGNORE INTO job_subjects (job_id, subject_id, position) VALUES (?, ?, ?)');
    subjectIds.forEach((sid, idx) => {
      const ok = db.prepare('SELECT 1 FROM customer_subjects WHERE id = ? AND customer_id = ?').get(sid, customerId);
      if (ok) ins.run(jobId, sid, idx);
    });
    db.prepare(`
      INSERT INTO job_customer_access (job_id, customer_id, wrapped_customer_key)
      VALUES (?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET customer_id = excluded.customer_id, wrapped_customer_key = excluded.wrapped_customer_key
    `).run(jobId, customerId, wrapped);
  })();
}

/** Converts a CustomerSubject (e.g. a Vehicle) into an IntakeVehicle entry for multi-vehicle jobs & invoicing. */
export function subjectToIntakeVehicle(s: CustomerSubject): IntakeVehicle {
  return {
    id: s.id,
    year: s.fields.year || undefined,
    make: s.fields.make || undefined,
    model: s.fields.model || undefined,
    engine: s.fields.engine || undefined,
    vin: s.fields.vin || undefined,
    licensePlate: s.fields.license_plate || undefined,
    mileage: s.fields.mileage || undefined,
    raw: s.label,
    notes: s.notes,
  };
}

/**
 * Matches or (when `shouldSave` is true) upserts a Customer + Subject(s) from a guest booking intake.
 * Security rule: NEVER returns saved Customer/Subject records to unauthenticated callers — only links
 * `customerId` and `subjectIds` server-side!
 */
export function resolveCustomerForBookingServer(opts: {
  ownerId: string;
  crmKey: Buffer;
  crmIndexKey: Buffer;
  intake: JobIntake | null;
  explicitCustomerId?: string;
  explicitSubjectIds?: string[];
  rawName?: string | null;
  rawEmail?: string | null;
  rawPhone?: string | null;
  rawAddress?: string | null;
  shouldSave: boolean;
  subjectKind?: SubjectKind;
  schemaKey?: string;
}): { customerId: string | null; subjectIds: string[] } {
  const { ownerId, crmKey, crmIndexKey, intake, shouldSave } = opts;

  // 1. Explicit customer_id (verified to belong to ownerId)
  if (opts.explicitCustomerId) {
    const existing = getCustomerServer(ownerId, crmKey, opts.explicitCustomerId, false);
    if (!existing) return { customerId: null, subjectIds: [] };
    const validSubj = (opts.explicitSubjectIds || []).filter(sid =>
      Boolean(db.prepare('SELECT 1 FROM customer_subjects WHERE id = ? AND customer_id = ?').get(sid, existing.id)),
    );
    return { customerId: existing.id, subjectIds: validSubj };
  }

  const email = intake?.contact.email || normalizeEmail(opts.rawEmail);
  const phone = intake?.contact.phone || normalizePhone(opts.rawPhone);
  const name = intake?.contact.name || opts.rawName || '';
  const addressRaw = intake?.location?.raw || opts.rawAddress || '';

  // 2. Always check blind index first so returning guests link to their existing record without duplicates!
  const matchedRow = findCustomerRowByContact(ownerId, crmIndexKey, { email, phone });
  let customer: CustomerView | null = matchedRow ? decryptCustomerRow(ownerId, crmKey, matchedRow, true) : null;

  if (!customer && !shouldSave) {
    // Opt-in default: do NOT create a brand-new Customer record unless save_customer is true!
    return { customerId: null, subjectIds: [] };
  }

  if (!customer) {
    if (!email && !phone && !name) return { customerId: null, subjectIds: [] };
    const parsedAddr = addressRaw ? parseAddress(addressRaw) : null;
    customer = upsertCustomerServer(ownerId, crmKey, crmIndexKey, {
      displayName: name || email || phone || 'Customer',
      email,
      phone,
      addresses: parsedAddr
        ? [{ id: 'addr-1', label: 'Primary', raw: parsedAddr.raw, street: parsedAddr.street, city: parsedAddr.city, region: parsedAddr.region, postal: parsedAddr.postal, isDefault: true }]
        : [],
      preferences: {
        ...(intake?.preferred?.window ? { timeWindow: intake.preferred.window } : {}),
        ...(intake?.partsPolicy && intake.partsPolicy !== 'unknown' ? { partsPolicy: intake.partsPolicy } : {}),
      },
    });
  }

  const linkedSubjectIds: string[] = [];
  if (shouldSave && customer) {
    const existingSubjects = listSubjectsServer(ownerId, crmKey, customer.id);
    // Extract subject fields from intake.vehicle or intake.fields
    const fields: Record<string, string> = {};
    if (intake?.vehicle) {
      if (intake.vehicle.year) fields.year = String(intake.vehicle.year);
      if (intake.vehicle.make) fields.make = intake.vehicle.make;
      if (intake.vehicle.model) fields.model = intake.vehicle.model;
      if (intake.vehicle.engine) fields.engine = intake.vehicle.engine;
      if (intake.vehicle.vin) fields.vin = intake.vehicle.vin;
    }
    for (const [k, v] of Object.entries(intake?.fields || {})) {
      if (v) fields[k] = v;
    }
    if (Object.keys(fields).length > 0) {
      const kind: SubjectKind = opts.subjectKind || (intake?.vehicle ? 'vehicle' : 'custom');
      const schemaKey = opts.schemaKey || (kind === 'vehicle' ? 'automotive' : '');
      // Avoid creating an exact duplicate subject (match by VIN or identical year+make+model or identical fields)
      const duplicate = existingSubjects.find(s => {
        if (fields.vin && s.fields.vin && s.fields.vin.toUpperCase() === fields.vin.toUpperCase()) return true;
        if (kind === 'vehicle' && fields.year && fields.make && fields.model) {
          return s.fields.year === fields.year && s.fields.make?.toLowerCase() === fields.make.toLowerCase() && s.fields.model?.toLowerCase() === fields.model.toLowerCase();
        }
        return false;
      });
      if (duplicate) {
        const enriched = upsertSubjectServer(ownerId, crmKey, customer.id, {
          id: duplicate.id,
          fields: { ...duplicate.fields, ...fields },
        });
        linkedSubjectIds.push(enriched.id);
      } else {
        const created = upsertSubjectServer(ownerId, crmKey, customer.id, { kind, schemaKey, fields });
        linkedSubjectIds.push(created.id);
      }
    }
  }

  return { customerId: customer?.id ?? null, subjectIds: linkedSubjectIds };
}
