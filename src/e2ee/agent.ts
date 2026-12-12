import * as C from './crypto';
import { api, getSession, heldJobKeys } from './session';
import { loadInvoicingSettings } from './handlers/invoicing';

/**
 * Agent access for API keys (opt-in, see server/agent-keys.ts). The server can only use the job keys this browser hands over for a
 * key the user explicitly enabled. Keys that cover "all jobs" are topped up here whenever new jobs appear.
 */
export interface AgentBundleBody {
  calendar_key: string;
  inbox: string;
  jobs: Record<string, string>;
  research?: Record<string, unknown>;
  crm_key?: string;
  crm_index_key?: string;
  portal_config?: Record<string, unknown>;
}

export async function buildAgentBundle(
  apiKeyId: string,
  jobIds: string[] | null,
  research?: Record<string, unknown>,
  opts: { includeCrm?: boolean; includePortalConfig?: boolean } = {},
): Promise<AgentBundleBody> {
  const s = getSession();
  const held = heldJobKeys();
  const ids = jobIds ?? [...held.keys()];
  const jobs: Record<string, string> = {};
  for (const id of ids) {
    const k = held.get(id);
    if (!k) throw new Error('You do not hold the key for one of the selected jobs yet.');
    jobs[id] = C.toB64(k);
  }
  const crmPart: Partial<AgentBundleBody> = {};
  if (opts.includeCrm || opts.includePortalConfig) {
    const { crmKey, crmIndexKey } = await C.deriveCrmKeys(s.keys.masterKey);
    crmPart.crm_key = C.toB64(crmKey);
    crmPart.crm_index_key = C.toB64(crmIndexKey);
  }
  if (opts.includePortalConfig) {
    try {
      const invSettings = await loadInvoicingSettings();
      crmPart.portal_config = {
        business_name: invSettings.shop.name || s.username,
        shop: {
          name: invSettings.shop.name,
          address: invSettings.shop.address,
          phone: invSettings.shop.phone,
          email: invSettings.shop.email,
          licenseNumber: invSettings.shop.licenseNumber,
          ...(invSettings.shop.logo ? { logo: invSettings.shop.logo } : {}),
        },
        detail_sets: invSettings.detailSets
          .filter(ds => ds.portalVisible !== false)
          .map(ds => ({
            id: ds.id,
            name: ds.name,
            title: ds.title,
            match: ds.match,
            subjectKind: ds.subjectKind || 'custom',
            portalVisible: ds.portalVisible !== false,
            ...(ds.labelTemplate ? { labelTemplate: ds.labelTemplate } : {}),
            fields: ds.fields,
          })),
        payment_labels: Object.fromEntries(Object.entries(invSettings.payments).map(([k, v]) => [k, v.label])),
      };
    } catch { /* non-blocking */ }
  }
  return {
    calendar_key: C.toB64(s.keys.calendarKey),
    inbox: C.toB64(await C.agentInboxKey(s.keys.masterKey, apiKeyId)),
    jobs,
    ...(research ? { research } : {}),
    ...crmPart,
  };
}

let lastFingerprint = '';
let running = false;

/** Adds keys of newly created/joined jobs to every "all jobs" agent key. Cheap no-op when nothing changed. */
export async function syncAgentBundles(): Promise<void> {
  if (running) return;
  const fingerprint = [...heldJobKeys().keys()].sort().join(',');
  if (fingerprint === lastFingerprint) return;
  running = true;
  try {
    const keys = await api<Array<{
      id: string;
      agent_access: string | null;
      agent_all_jobs: boolean | null;
      agent_customers?: string | null;
      agent_portal_level?: string | null;
    }>>('GET', '/api/keys');
    for (const k of keys.filter(x => x.agent_access && x.agent_all_jobs)) {
      const includeCrm = Boolean((k.agent_customers && k.agent_customers !== 'none') || (k.agent_portal_level && k.agent_portal_level !== 'none'));
      const includePortalConfig = Boolean(k.agent_portal_level && k.agent_portal_level !== 'none');
      await api('PUT', `/api/keys/${k.id}/agent-bundle`, { body: await buildAgentBundle(k.id, null, undefined, { includeCrm, includePortalConfig }) });
    }
    lastFingerprint = fingerprint;
  } catch { /* retried on the next key load */ } finally { running = false; }
}
