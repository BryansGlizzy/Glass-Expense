import crypto from 'crypto';

/**
 * Bootstrap script executed inside the opaque-origin `<iframe sandbox="allow-scripts ...">`
 * served from `GET /addons/__sandbox__`.
 *
 * Served as a dedicated HTTP document (not `srcdoc`) so it receives its own strict HTTP
 * `Content-Security-Policy` header instead of inheriting the parent app's `script-src`,
 * while keeping the parent app's CSP completely strict (zero `'unsafe-inline'` on either!).
 */
export const SANDBOX_BOOTSTRAP_JS = `
const pending = new Map();
let seq = 0;
let bootstrapped = false;

async function packBlob(file) {
  if (!file) return null;
  const buf = await file.arrayBuffer();
  return {
    __geBlob: true,
    buffer: buf,
    type: file.type || 'application/octet-stream',
    name: file.name || 'file.bin',
  };
}

function collectTransferables(val, list = []) {
  if (!val || typeof val !== 'object') return list;
  if (val instanceof ArrayBuffer) { list.push(val); return list; }
  if (Array.isArray(val)) { for (const x of val) collectTransferables(x, list); return list; }
  for (const v of Object.values(val)) collectTransferables(v, list);
  return list;
}

function rpc(method, args = []) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    const transfer = collectTransferables(args);
    window.parent.postMessage({ type: 'ge:rpc', id, method, args }, '*', transfer);
  });
}

// Intercept relative host links (e.g. Back to GlassExpense "/dashboard") and ask host to navigate cleanly.
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a) return;
  const href = a.getAttribute('href') || '';
  if (href.startsWith('/')) {
    e.preventDefault();
    window.parent.postMessage({ type: 'ge:navigate', href }, '*');
  }
});

function createRpcSdk(meta) {
  return {
    addonId: meta.addonId,
    user: meta.user,
    host: meta.host,
    jobs: {
      list: () => rpc('jobs.list'),
      get: (jobId) => rpc('jobs.get', [jobId]),
      updateIntake: (jobId, patch) => rpc('jobs.updateIntake', [jobId, patch]),
      appendEstimateItems: (jobId, items) => rpc('jobs.appendEstimateItems', [jobId, items]),
      getInvoiceSummary: (jobId) => rpc('jobs.getInvoiceSummary', [jobId]),
      recordPayment: (jobId, input) => rpc('jobs.recordPayment', [jobId, input]),
      setAddonCard: (jobId, card) => rpc('jobs.setAddonCard', [jobId, card]),
    },
    attachments: {
      list: (jobId, opts) => rpc('attachments.list', [jobId, opts]),
      upload: async (jobId, file, opts) => rpc('attachments.upload', [jobId, await packBlob(file), opts]),
      downloadBlobUrl: async (jobId, attachment) => {
        const packed = await rpc('attachments.downloadBlob', [jobId, attachment]);
        return URL.createObjectURL(new Blob([packed.buffer], { type: packed.type || 'image/jpeg' }));
      },
      remove: (jobId, attachmentId) => rpc('attachments.remove', [jobId, attachmentId]),
    },
    records: {
      list: (scopeType, scopeId, recordType) => rpc('records.list', [scopeType, scopeId, recordType]),
      put: (params) => rpc('records.put', [params]),
      remove: (id) => rpc('records.remove', [id]),
    },
    expenses: {
      create: async (jobId, input) => {
        const packed = input?.receiptFile ? await packBlob(input.receiptFile) : null;
        return rpc('expenses.create', [jobId, { ...input, receiptFile: packed }]);
      },
    },
    orgs: {
      list: () => rpc('orgs.list'),
      listMembers: (orgId) => rpc('orgs.listMembers', [orgId]),
      listAssignments: (orgId, jobId) => rpc('orgs.listAssignments', [orgId, jobId]),
    },
    customers: {
      list: (opts) => rpc('customers.list', [opts]),
      get: (customerId) => rpc('customers.get', [customerId]),
      getForJob: (jobId) => rpc('customers.getForJob', [jobId]),
      upsert: (input) => rpc('customers.upsert', [input]),
      listSubjects: (customerId, opts) => rpc('customers.listSubjects', [customerId, opts]),
      upsertSubject: (customerId, input) => rpc('customers.upsertSubject', [customerId, input]),
      linkJob: (jobId, customerId, subjectIds) => rpc('customers.linkJob', [jobId, customerId, subjectIds]),
      listJobHistory: (customerId, opts) => rpc('customers.listJobHistory', [customerId, opts]),
    },
    ai: {
      getSettings: () => rpc('ai.getSettings'),
      vision: async (input) => rpc('ai.vision', [{ ...input, image: await packBlob(input.image) }]),
      ocrTextLocal: async (file) => rpc('ai.ocrTextLocal', [await packBlob(file)]),
    },
    tax: {
      setContribution: (taxYear, data) => rpc('tax.setContribution', [taxYear, data]),
    },
    location: {
      getCurrentPosition: (opts) => rpc('location.getCurrentPosition', [opts]),
    },
    proxyFetch: (proxyName, subpath, init) => rpc('proxyFetch', [proxyName, subpath, init]),
    getProxyEnv: () => rpc('getProxyEnv'),
    addonFetch: (subpath, init) => rpc('addonFetch', [subpath, init]),
  };
}

window.addEventListener('message', async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ge:ping') {
    if (!bootstrapped) window.parent.postMessage({ type: 'ge:sandbox-ready' }, '*');
    return;
  }
  if (msg.type === 'ge:rpc-res') {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'Addon RPC error'));
    return;
  }
  if (msg.type === 'ge:safe-area' && msg.insets) {
    const r = document.documentElement.style;
    r.setProperty('--ge-safe-top', (msg.insets.top || 0) + 'px');
    r.setProperty('--ge-safe-bottom', (msg.insets.bottom || 0) + 'px');
    r.setProperty('--ge-safe-left', (msg.insets.left || 0) + 'px');
    r.setProperty('--ge-safe-right', (msg.insets.right || 0) + 'px');
    return;
  }
  if (msg.type === 'ge:bootstrap') {
    if (bootstrapped) return;
    bootstrapped = true;
    if (msg.safeArea) {
      const r = document.documentElement.style;
      r.setProperty('--ge-safe-top', (msg.safeArea.top || 0) + 'px');
      r.setProperty('--ge-safe-bottom', (msg.safeArea.bottom || 0) + 'px');
      r.setProperty('--ge-safe-left', (msg.safeArea.left || 0) + 'px');
      r.setProperty('--ge-safe-right', (msg.safeArea.right || 0) + 'px');
    }
    try {
      const sdk = createRpcSdk(msg.sdkMeta);
      const blob = new Blob([msg.code], { type: 'text/javascript' });
      const url = URL.createObjectURL(blob);
      const mod = await import(url);
      URL.revokeObjectURL(url);
      const resolved = mod?.default?.mount || mod?.default?.App ? mod.default : mod;
      const rootEl = document.getElementById('root');
      if (typeof resolved?.mount === 'function') {
        resolved.mount(rootEl, { sdk, addon: msg.addon, subpath: msg.subpath });
      } else {
        throw new Error('Sandboxed v2 addon must export mount(container, { sdk, addon, subpath })');
      }
      window.parent.postMessage({ type: 'ge:mounted' }, '*');
    } catch (err) {
      bootstrapped = false;
      const rootEl = document.getElementById('root');
      if (rootEl) {
        rootEl.innerHTML = '<div style="padding:24px;font-family:system-ui;color:#f87171;">Failed to start sandboxed addon: ' + String(err?.message || err).replace(/</g, '&lt;') + '</div>';
      }
      window.parent.postMessage({ type: 'ge:mount-error', error: String(err?.message || err) }, '*');
    }
  }
});

window.parent.postMessage({ type: 'ge:sandbox-ready' }, '*');
`.trim();

export const SANDBOX_SCRIPT_HASH = crypto
  .createHash('sha256')
  .update(SANDBOX_BOOTSTRAP_JS, 'utf8')
  .digest('base64');

const SAFE_BG_RE = /^#[0-9a-fA-F]{3,8}$/;

export function renderSandboxHostPage(opts: { bg?: string; hostOrigins?: string[] } = {}): {
  html: string;
  csp: string;
} {
  const bg = typeof opts.bg === 'string' && SAFE_BG_RE.test(opts.bg.trim()) ? opts.bg.trim() : '#121317';
  const imgOrigins = Array.from(new Set((opts.hostOrigins || []).map(o => o.trim()).filter(o => /^https?:\/\/[^;\s"'<>]+$/.test(o))));
  const imgSrc = ['blob:', 'data:', ...imgOrigins].join(' ');

  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${SANDBOX_SCRIPT_HASH}' blob:`,
    "style-src 'unsafe-inline'",
    `img-src ${imgSrc}`,
    'font-src data:',
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover" />
  <style>html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; min-height: 100%; background: ${bg}; } @media (hover: none) and (pointer: coarse) { input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea { font-size: 16px !important; } }</style>
</head>
<body>
  <div id="root"></div>
  <script type="module">${SANDBOX_BOOTSTRAP_JS}</script>
</body>
</html>`;

  return { html, csp };
}
