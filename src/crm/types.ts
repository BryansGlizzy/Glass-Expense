/**
 * GlassExpense Standardized Customer & Saved Variables ("Subject") Data Model.
 *
 * Pure TypeScript, zero DOM: shared across GlassExpense browser UI, server routes,
 * Agent API (/api/agent/v1), Customer Portal API (/api/portal/v1), and Addon SDK.
 */

export const SUBJECT_KINDS = ['vehicle', 'property', 'workplace', 'equipment', 'project', 'custom'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export interface CustomerAddress {
  id: string;
  label: string;
  raw: string;
  street?: string;
  city?: string;
  region?: string;
  postal?: string;
  isDefault?: boolean;
}

export interface CustomerPreferences {
  contactMethod?: 'email' | 'sms' | 'phone';
  timeWindow?: string;
  partsPolicy?: 'own-parts' | 'request-inspection' | 'unknown';
}

export interface CustomerRecord {
  id: string;
  displayName: string;
  email?: string;
  phone?: string;
  company?: string;
  addresses: CustomerAddress[];
  preferences?: CustomerPreferences;
  /** Flexible customer-level variables (e.g. gate_code, billing_net_terms, tax_exempt_id). */
  fields: Record<string, string>;
  tags: string[];
  portalEnabled: boolean;
  /** Business-only notes — ALWAYS stripped from Customer Portal responses. */
  privateNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerSubject {
  id: string;
  customerId: string;
  kind: SubjectKind;
  /** Links to a GlassExpense DetailSet / TradePreset ID (e.g. "automotive", "hvac", "it_services"). */
  schemaKey: string;
  /** Human-friendly label (e.g. "2020 Ford F-150", "Main House", "Downtown Office"). */
  label: string;
  /** Optional reference to an address in CustomerRecord.addresses. */
  addressId?: string;
  /** Trade-specific key/value variables matching DetailSet & TradePreset field keys. */
  fields: Record<string, string>;
  /** Customer-visible notes (e.g. "Parked behind garage; key in lockbox"). */
  notes?: string;
  /** Business-only notes — ALWAYS stripped from Customer Portal responses. */
  privateNotes?: string;
  lastServicedAt?: string;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerView extends CustomerRecord {
  status: 'active' | 'archived' | 'blocked';
  rev: number;
  hasPortalAccount?: boolean;
  subjectCount?: number;
  subjects?: CustomerSubject[];
}

export interface CustomerJobHistoryItem {
  jobId: string;
  title: string;
  startDate: string | null;
  endDate: string | null;
  invoiceNumber: string | null;
  services: string[];
  subjectIds: string[];
  subjectLabels: string[];
  mileage?: string;
  stage?: string;
  invoiceStatus?: string | null;
  grandTotal?: number;
  paid?: number;
  createdAt: string;
}

// ── Composable Portal Capabilities (Level 1 vs Level 2) ──────────────────────
export const PORTAL_CAPABILITIES = [
  'portal:auth',       // Customer signup / login / OTP / session
  'portal:profile',    // Read/update own profile & addresses
  'portal:subjects',   // Read/create/edit/archive own saved Subjects (Vehicles, Houses, Workplaces...)
  'portal:bookings',   // 1-tap booking & view own appointment list
  'portal:job_status', // Level 2: live customer-safe job stage (Scheduled -> En Route -> In Progress -> Completed)
  'portal:documents',  // Level 2: view & download finalized Invoices, Paid Receipts (PDF), shared Estimates
] as const;
export type PortalCapability = (typeof PORTAL_CAPABILITIES)[number];

export const PORTAL_LEVEL_PRESETS: Record<'none' | 'level1' | 'level2', readonly PortalCapability[]> = {
  none: [],
  level1: ['portal:auth', 'portal:profile', 'portal:subjects', 'portal:bookings'],
  level2: ['portal:auth', 'portal:profile', 'portal:subjects', 'portal:bookings', 'portal:job_status', 'portal:documents'],
};

export type PortalLevel = 'none' | 'level1' | 'level2' | 'custom';
export type CustomerKeyPermission = 'none' | 'read' | 'write';

export function resolvePortalCapabilities(
  level?: PortalLevel,
  explicit?: readonly string[],
): PortalCapability[] {
  const allowed = new Set<string>(PORTAL_CAPABILITIES);
  if (Array.isArray(explicit) && explicit.length > 0) {
    const clean = explicit.filter((c): c is PortalCapability => allowed.has(c));
    return Array.from(new Set(clean));
  }
  if (level === 'level1') return [...PORTAL_LEVEL_PRESETS.level1];
  if (level === 'level2') return [...PORTAL_LEVEL_PRESETS.level2];
  return [];
}

// ── Normalization & Sanitization Helpers ─────────────────────────────────────
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const cleanStr = (v: unknown, max: number, multiline = false): string => {
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
  return s.replace(multiline ? CONTROL : /[\u0000-\u001F\u007F]/g, multiline ? '' : ' ').trim().slice(0, max);
};

export function cleanRecordFields(raw: unknown, maxFields = 40): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, maxFields)) {
    const key = k.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    if (!key) continue;
    const val = cleanStr(v, 300);
    if (val) out[key] = val;
  }
  return out;
}

export function formatSubjectLabel(
  kind: SubjectKind,
  fields: Record<string, string>,
  explicitLabel?: string,
  labelTemplate?: string,
): string {
  const manual = cleanStr(explicitLabel, 120);
  if (manual) return manual;
  if (labelTemplate) {
    const rendered = labelTemplate
      .replace(/\{([a-z0-9_]+)\}/gi, (_, k) => fields[k.toLowerCase()] || '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s—–-]+|[\s—–-]+$/g, '')
      .trim();
    if (rendered) return rendered.slice(0, 120);
  }
  if (kind === 'vehicle') {
    const ymm = [fields.year, fields.make, fields.model].filter(Boolean).join(' ').trim();
    if (ymm) return ymm.slice(0, 120);
    if (fields.vin) return `Vehicle (${fields.vin.slice(-6)})`;
    if (fields.license_plate) return `Vehicle (${fields.license_plate})`;
  }
  const fallback = [fields.name, fields.label, fields.property_type, fields.system_type, fields.environment, fields.project_type, fields.street, fields.address]
    .find(Boolean);
  if (fallback) return fallback.slice(0, 120);
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function normalizeCustomerRecord(raw: Partial<CustomerRecord> & { id: string }, nowIso = new Date().toISOString()): CustomerRecord {
  const addresses: CustomerAddress[] = (Array.isArray(raw.addresses) ? raw.addresses : [])
    .slice(0, 15)
    .map((a, idx) => ({
      id: cleanStr(a?.id, 64) || `addr-${idx + 1}`,
      label: cleanStr(a?.label, 40) || (idx === 0 ? 'Primary' : `Address ${idx + 1}`),
      raw: cleanStr(a?.raw, 400),
      ...(cleanStr(a?.street, 200) ? { street: cleanStr(a?.street, 200) } : {}),
      ...(cleanStr(a?.city, 100) ? { city: cleanStr(a?.city, 100) } : {}),
      ...(cleanStr(a?.region, 40) ? { region: cleanStr(a?.region, 40) } : {}),
      ...(cleanStr(a?.postal, 20) ? { postal: cleanStr(a?.postal, 20) } : {}),
      ...(a?.isDefault ? { isDefault: true } : {}),
    }))
    .filter(a => a.raw || a.street);

  const pref = raw.preferences && typeof raw.preferences === 'object' ? raw.preferences : undefined;
  const preferences: CustomerPreferences | undefined = pref
    ? {
        ...(pref.contactMethod && ['email', 'sms', 'phone'].includes(pref.contactMethod) ? { contactMethod: pref.contactMethod } : {}),
        ...(cleanStr(pref.timeWindow, 100) ? { timeWindow: cleanStr(pref.timeWindow, 100) } : {}),
        ...(pref.partsPolicy && ['own-parts', 'request-inspection', 'unknown'].includes(pref.partsPolicy) ? { partsPolicy: pref.partsPolicy } : {}),
      }
    : undefined;

  const tags = Array.from(new Set((Array.isArray(raw.tags) ? raw.tags : []).map(t => cleanStr(t, 40)).filter(Boolean))).slice(0, 20);
  const email = cleanStr(raw.email, 254).toLowerCase() || undefined;
  const phone = cleanStr(raw.phone, 40) || undefined;

  return {
    id: cleanStr(raw.id, 64),
    displayName: cleanStr(raw.displayName, 200) || email || phone || 'Customer',
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(cleanStr(raw.company, 150) ? { company: cleanStr(raw.company, 150) } : {}),
    addresses,
    ...(preferences && Object.keys(preferences).length ? { preferences } : {}),
    fields: cleanRecordFields(raw.fields, 30),
    tags,
    portalEnabled: raw.portalEnabled !== false,
    ...(cleanStr(raw.privateNotes, 5000, true) ? { privateNotes: cleanStr(raw.privateNotes, 5000, true) } : {}),
    createdAt: cleanStr(raw.createdAt, 40) || nowIso,
    updatedAt: nowIso,
  };
}

export function normalizeCustomerSubject(
  raw: Partial<CustomerSubject> & { id: string; customerId: string },
  nowIso = new Date().toISOString(),
  labelTemplate?: string,
): CustomerSubject {
  const kind: SubjectKind = (SUBJECT_KINDS as readonly string[]).includes(String(raw.kind))
    ? (raw.kind as SubjectKind)
    : 'custom';
  const fields = cleanRecordFields(raw.fields, 40);
  const schemaKey = cleanStr(raw.schemaKey, 64).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const label = formatSubjectLabel(kind, fields, raw.label, labelTemplate);

  return {
    id: cleanStr(raw.id, 64),
    customerId: cleanStr(raw.customerId, 64),
    kind,
    schemaKey,
    label,
    ...(cleanStr(raw.addressId, 64) ? { addressId: cleanStr(raw.addressId, 64) } : {}),
    fields,
    ...(cleanStr(raw.notes, 2000, true) ? { notes: cleanStr(raw.notes, 2000, true) } : {}),
    ...(cleanStr(raw.privateNotes, 5000, true) ? { privateNotes: cleanStr(raw.privateNotes, 5000, true) } : {}),
    ...(cleanStr(raw.lastServicedAt, 40) ? { lastServicedAt: cleanStr(raw.lastServicedAt, 40) } : {}),
    ...(raw.archived ? { archived: true } : {}),
    createdAt: cleanStr(raw.createdAt, 40) || nowIso,
    updatedAt: nowIso,
  };
}

/** Strips business-only fields before returning Customer data to the Customer Portal. */
export function toPublicCustomer(c: CustomerRecord): Omit<CustomerRecord, 'privateNotes' | 'tags'> {
  const { privateNotes: _p, tags: _t, ...pub } = c;
  return pub;
}

/** Strips business-only fields before returning Subject data to the Customer Portal. */
export function toPublicSubject(s: CustomerSubject): Omit<CustomerSubject, 'privateNotes'> {
  const { privateNotes: _p, ...pub } = s;
  return pub;
}
