import db from './db.js';
import { ValidationError } from './security.js';
import { isUuid, getJobAccess } from './middleware.js';
import { serverCryptoAvailable, wrapForServer, unwrapForServer } from './server-crypto.js';
import { resolvePortalCapabilities, type CustomerKeyPermission, type PortalCapability, type PortalLevel } from '../src/crm/types.ts';

/**
 * Opt-in "agent access" for an API key.
 *
 * By default an API key can only read calendar data (see GET /api/calendar/schedule). When the user explicitly enables agent
 * access while creating a key, their browser hands the server a *bundle*: the keys of the jobs the key may use, the user's
 * calendar key and a per-key "inbox" key. The server seals the bundle under SERVER_WRAP_KEY and uses it ONLY to serve
 * /api/agent/v1/* for that key. Revoking the key (or removing agent access) deletes the bundle.
 *
 * Trade-off: while a key has agent access, whoever can read the database AND SERVER_WRAP_KEY (or the key itself) can read
 * the covered jobs. Nothing else is exposed: no master key, no tax data, no AI provider key, no other jobs.
 */
export type InvoicePermission = 'none' | 'read' | 'draft' | 'finalize';
/**
 * `invoices` (default 'none'): what the key may do with invoices/estimates on the jobs it covers. `draft` and `finalize` need write access.
 * `research`: run AI research on jobs THIS key posts (needs write access and an endpoint in the bundle). Both are opt-in.
 */
export interface AgentScope {
  access: 'read' | 'write';
  all_jobs: boolean;
  invoices?: InvoicePermission;
  research?: boolean;
  /** CRM API access for /api/agent/v1/customers/* ('none' | 'read' | 'write'). */
  customers?: CustomerKeyPermission;
  /** Customer Portal preset tier ('none' | 'level1' | 'level2' | 'custom'). */
  portal_level?: PortalLevel;
  /** Resolved granular portal capabilities granted to this key. */
  portal_capabilities?: PortalCapability[];
  /** When true, guest bookings auto-create Customer + Subject records even without an opt-in checkbox (default false = opt-in). */
  auto_save_customers?: boolean;
}
/** Endpoint the in-process research worker may use for jobs this key creates. Sealed with the bundle, deleted with the key. */
export interface ResearchConfig { base_url: string; model: string; api_key?: string; timeout_s: number; heading: string; prompt: string; sink?: { url: string; token?: string } }
export interface PortalBundleConfig {
  business_name?: string;
  shop?: { name: string; address: string; phone: string; email: string; licenseNumber: string; logo?: string };
  detail_sets?: Array<{ id: string; name: string; title: string; match: string; subjectKind?: string; portalVisible?: boolean; labelTemplate?: string; fields: Array<{ key: string; label: string; type: string; default: string }> }>;
  payment_labels?: Record<string, string>;
}
export interface AgentBundle {
  v: 1;
  calendar_key: string;
  inbox: string;
  jobs: Record<string, string>;
  research?: ResearchConfig;
  /** Delegated 32-byte CRM data key (only present when owner opted into customers or portal access). */
  crm_key?: string;
  /** Delegated 32-byte CRM blind-index HMAC key (only present when owner opted into customers or portal access). */
  crm_index_key?: string;
  /** Safe business/schema snapshot for /api/portal/v1/config and Level 2 receipt PDF rendering. */
  portal_config?: PortalBundleConfig;
}

const MAX_JOBS = 2000;
const bundleAad = (keyId: string) => `agent-key|${keyId}`;

const key32 = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(v) || Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').length !== 32) {
    throw new ValidationError(`${field} must be a 32-byte base64 key`);
  }
  return Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('base64');
};

export function parseScope(raw: unknown): AgentScope {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const access = r.access;
  if (access !== 'read' && access !== 'write') throw new ValidationError('agent.access must be "read" or "write"');
  const invoices = r.invoices ?? 'none';
  if (!['none', 'read', 'draft', 'finalize'].includes(invoices)) throw new ValidationError('agent.invoices must be "none", "read", "draft" or "finalize"');
  if ((invoices === 'draft' || invoices === 'finalize') && access !== 'write') throw new ValidationError('Drafting or finalizing invoices needs read+write agent access');
  const research = Boolean(r.research);
  if (research && access !== 'write') throw new ValidationError('Research on posted jobs needs read+write agent access');

  const customers: CustomerKeyPermission = r.customers ?? 'none';
  if (!['none', 'read', 'write'].includes(customers)) throw new ValidationError('agent.customers must be "none", "read" or "write"');
  if (customers === 'write' && access !== 'write') throw new ValidationError('Writing customers needs read+write agent access');

  const portalLevel: PortalLevel = r.portal_level ?? 'none';
  if (!['none', 'level1', 'level2', 'custom'].includes(portalLevel)) {
    throw new ValidationError('agent.portal_level must be "none", "level1", "level2" or "custom"');
  }
  const portalCapabilities = resolvePortalCapabilities(portalLevel, Array.isArray(r.portal_capabilities) ? r.portal_capabilities : undefined);
  if (portalCapabilities.includes('portal:bookings') && access !== 'write') {
    throw new ValidationError('Portal booking access requires read+write agent access');
  }
  const autoSaveCustomers = Boolean(r.auto_save_customers);

  return {
    access,
    all_jobs: Boolean(r.all_jobs),
    invoices,
    research,
    ...(customers !== 'none' ? { customers } : {}),
    ...(portalLevel !== 'none' ? { portal_level: portalLevel, portal_capabilities: portalCapabilities } : {}),
    ...(autoSaveCustomers ? { auto_save_customers: true } : {}),
  };
}

const text = (v: unknown, field: string, max: number, required = false): string => {
  if (typeof v !== 'string' || (required && !v.trim()) || v.length > max) throw new ValidationError(`${field} must be ${required ? 'a non-empty ' : ''}string of at most ${max} characters`);
  return v;
};

export function parseResearchConfig(raw: any): ResearchConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('research must be an object');
  const timeout = Number(raw.timeout_s);
  const sink = raw.sink && typeof raw.sink === 'object' ? { url: text(raw.sink.url, 'research.sink.url', 500, true), ...(raw.sink.token ? { token: text(raw.sink.token, 'research.sink.token', 500) } : {}) } : undefined;
  return {
    base_url: text(raw.base_url, 'research.base_url', 500, true), model: text(raw.model, 'research.model', 100, true), ...(raw.api_key ? { api_key: text(raw.api_key, 'research.api_key', 500) } : {}),
    timeout_s: Number.isFinite(timeout) ? Math.min(900, Math.max(10, timeout)) : 600, heading: text(raw.heading ?? '', 'research.heading', 200), prompt: text(raw.prompt ?? '', 'research.prompt', 6000), ...(sink ? { sink } : {}),
  };
}

/** Validates a bundle uploaded by the owner's browser; drops keys for jobs the user cannot actually access. */
export function parseBundle(raw: any, userId: string, requireCrypto = true): AgentBundle {
  if (requireCrypto && !serverCryptoAvailable()) throw new ValidationError('Agent access is not configured on this server (SERVER_WRAP_KEY).');
  const jobsIn = raw?.jobs && typeof raw.jobs === 'object' && !Array.isArray(raw.jobs) ? raw.jobs : {};
  const ids = Object.keys(jobsIn);
  if (ids.length > MAX_JOBS) throw new ValidationError(`At most ${MAX_JOBS} jobs per key`);
  const jobs: Record<string, string> = {};
  for (const id of ids) {
    if (!isUuid(id)) throw new ValidationError('Job ids must be UUIDs');
    if (!getJobAccess(id, userId)) continue;
    jobs[id] = key32(jobsIn[id], `jobs.${id}`);
  }
  const research = parseResearchConfig(raw?.research);
  const crm_key = raw?.crm_key !== undefined ? key32(raw.crm_key, 'crm_key') : undefined;
  const crm_index_key = raw?.crm_index_key !== undefined ? key32(raw.crm_index_key, 'crm_index_key') : undefined;
  if ((crm_key && !crm_index_key) || (!crm_key && crm_index_key)) {
    throw new ValidationError('crm_key and crm_index_key must be provided together');
  }
  const portal_config = raw?.portal_config && typeof raw.portal_config === 'object' && !Array.isArray(raw.portal_config)
    ? (raw.portal_config as PortalBundleConfig)
    : undefined;
  return {
    v: 1,
    calendar_key: key32(raw?.calendar_key, 'calendar_key'),
    inbox: key32(raw?.inbox, 'inbox'),
    jobs,
    ...(research ? { research } : {}),
    ...(crm_key && crm_index_key ? { crm_key, crm_index_key } : {}),
    ...(portal_config ? { portal_config } : {}),
  };
}

export const sealBundle = (keyId: string, b: AgentBundle): string => wrapForServer(Buffer.from(JSON.stringify(b), 'utf8'), bundleAad(keyId));

export function openBundle(keyId: string, sealed: string): AgentBundle {
  return JSON.parse(unwrapForServer(sealed, bundleAad(keyId)).toString('utf8')) as AgentBundle;
}

/** Adds job keys to an existing bundle (union; the server never removes access on its own except for jobs that no longer exist). */
export function mergeBundle(keyId: string, userId: string, incoming: AgentBundle): void {
  const row = db.prepare('SELECT agent_bundle FROM api_keys WHERE id = ? AND user_id = ?').get(keyId, userId) as any;
  if (!row?.agent_bundle) throw new ValidationError('Agent access is not enabled for this key');
  const current = openBundle(keyId, row.agent_bundle);
  const jobs = { ...current.jobs, ...incoming.jobs };
  for (const id of Object.keys(jobs)) if (!getJobAccess(id, userId)) delete jobs[id];
  const merged: AgentBundle = {
    ...current,
    jobs,
    ...(incoming.research ? { research: incoming.research } : {}),
    ...(incoming.crm_key && incoming.crm_index_key ? { crm_key: incoming.crm_key, crm_index_key: incoming.crm_index_key } : {}),
    ...(incoming.portal_config ? { portal_config: incoming.portal_config } : {}),
  };
  db.prepare('UPDATE api_keys SET agent_bundle = ? WHERE id = ?').run(sealBundle(keyId, merged), keyId);
}
