import type { AddonSummary, GeAddonSdk } from './types';

/**
 * Builds the `allow` attribute for the sandboxed iframe based strictly on declared manifest permissions.
 */
export function iframeAllowAttr(permissions: readonly string[]): string {
  const perms = new Set(permissions);
  const features: string[] = [];
  if (perms.has('jobs:attachments') || perms.has('ai:vision') || perms.has('camera')) {
    features.push('camera');
  }
  if (perms.has('geolocation') || perms.has('tax:provide_mileage')) {
    features.push('geolocation');
  }
  features.push('clipboard-write');
  return features.join('; ');
}

/**
 * Returns the dedicated HTTP-served sandbox host URL for `<iframe src=... sandbox="allow-scripts ...">`.
 * Serving via `/addons/__sandbox__` (instead of `srcdoc`) gives the iframe its own strict HTTP
 * `Content-Security-Policy` header (`script-src 'sha256-...' blob:; connect-src 'none'; frame-ancestors 'self'`)
 * without inheriting the parent page's `script-src` or weakening GlassExpense's CSP.
 */
export function buildSandboxIframeUrl(addon: AddonSummary): string {
  const rawBg = (addon.pwa?.backgroundColor || '#121317').trim();
  const bg = /^#[0-9a-fA-F]{3,8}$/.test(rawBg) ? rawBg : '#121317';
  return `/addons/__sandbox__?bg=${encodeURIComponent(bg)}`;
}

/**
 * Legacy helper retained for compatibility/testing. Production mounts use `buildSandboxIframeUrl`.
 */
export function buildSandboxSrcDoc(addon: AddonSummary, hostOrigin: string): string {
  const bg = (addon.pwa?.backgroundColor || '#121317').replace(/[^#a-zA-Z0-9(),.\s-]/g, '');
  const safeOrigin = hostOrigin.replace(/["'<>]/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src blob: data: ${safeOrigin}; font-src data:; connect-src 'none';" />
  <style>
    html, body, #root { margin: 0; padding: 0; width: 100%; min-height: 100%; background: ${bg}; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module">
    const pending = new Map();
    let seq = 0;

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
          ocrTextLocal: async (file, opts) => rpc('ai.ocrTextLocal', [await packBlob(file), opts ?? null]),
          ocrLocalDetailed: async (file, opts) => rpc('ai.ocrLocalDetailed', [await packBlob(file), opts ?? null]),
          scanBarcodes: async (file) => rpc('ai.scanBarcodes', [await packBlob(file)]),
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
      if (msg.type === 'ge:rpc-res') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(msg.error || 'Addon RPC error'));
        return;
      }
      if (msg.type === 'ge:safe-area' && msg.insets) {
        const root = document.documentElement.style;
        root.setProperty('--ge-safe-top', (msg.insets.top || 0) + 'px');
        root.setProperty('--ge-safe-bottom', (msg.insets.bottom || 0) + 'px');
        root.setProperty('--ge-safe-left', (msg.insets.left || 0) + 'px');
        root.setProperty('--ge-safe-right', (msg.insets.right || 0) + 'px');
        return;
      }
      if (msg.type === 'ge:bootstrap') {
        if (msg.safeArea) {
          const root = document.documentElement.style;
          root.setProperty('--ge-safe-top', (msg.safeArea.top || 0) + 'px');
          root.setProperty('--ge-safe-bottom', (msg.safeArea.bottom || 0) + 'px');
          root.setProperty('--ge-safe-left', (msg.safeArea.left || 0) + 'px');
          root.setProperty('--ge-safe-right', (msg.safeArea.right || 0) + 'px');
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
          const rootEl = document.getElementById('root');
          if (rootEl) {
            rootEl.innerHTML = '<div style="padding:24px;font-family:system-ui;color:#f87171;">Failed to start sandboxed addon: ' + String(err?.message || err).replace(/</g, '&lt;') + '</div>';
          }
          window.parent.postMessage({ type: 'ge:mount-error', error: String(err?.message || err) }, '*');
        }
      }
    });

    window.parent.postMessage({ type: 'ge:sandbox-ready' }, '*');
  </script>
</body>
</html>`;
}

function unpackBlob(packed: any): File | Blob | null {
  if (!packed || !packed.__geBlob || !(packed.buffer instanceof ArrayBuffer)) return null;
  const blob = new Blob([packed.buffer], { type: packed.type || 'application/octet-stream' });
  try {
    return new File([blob], packed.name || 'file.bin', { type: blob.type });
  } catch {
    return blob;
  }
}

const dataUrlCache = new Map<string, string>();

async function toCachedDataUrl(url: string): Promise<string | null> {
  if (dataUrlCache.has(url)) return dataUrlCache.get(url)!;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
    if (dataUrl) dataUrlCache.set(url, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

/**
 * Attaches the host-side RPC listener for a mounted sandboxed addon iframe.
 * Returns a cleanup function.
 */
export function attachSandboxHostBridge(params: {
  iframe: HTMLIFrameElement;
  addon: AddonSummary;
  sdk: GeAddonSdk;
  bundleCode: string;
  subpath: string;
  onNavigate: (href: string) => void;
  onMounted?: () => void;
  onError?: (err: string) => void;
}): () => void {
  const { iframe, addon, sdk, bundleCode, subpath, onNavigate, onMounted, onError } = params;

  const dispatch = async (method: string, args: any[]): Promise<{ result: any; transfer?: Transferable[] }> => {
    switch (method) {
      case 'jobs.list': return { result: await sdk.jobs.list() };
      case 'jobs.get': return { result: await sdk.jobs.get(args[0]) };
      case 'jobs.updateIntake': return { result: await sdk.jobs.updateIntake(args[0], args[1]) };
      case 'jobs.appendEstimateItems': return { result: await sdk.jobs.appendEstimateItems(args[0], args[1]) };
      case 'jobs.getInvoiceSummary': return { result: await sdk.jobs.getInvoiceSummary(args[0]) };
      case 'jobs.recordPayment': return { result: await sdk.jobs.recordPayment(args[0], args[1]) };
      case 'jobs.setAddonCard': return { result: await sdk.jobs.setAddonCard(args[0], args[1]) };
      case 'attachments.list': return { result: await sdk.attachments.list(args[0], args[1]) };
      case 'attachments.upload': {
        const file = unpackBlob(args[1]);
        if (!file) throw new Error('Invalid attachment file');
        return { result: await sdk.attachments.upload(args[0], file, args[2]) };
      }
      case 'attachments.downloadBlob': {
        const blobUrl = await sdk.attachments.downloadBlobUrl(args[0], args[1]);
        try {
          const resp = await fetch(blobUrl);
          const buf = await resp.arrayBuffer();
          return {
            result: { __geBlob: true, buffer: buf, type: args[1]?.mime || 'image/jpeg' },
            transfer: [buf],
          };
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      }
      case 'attachments.remove': return { result: await sdk.attachments.remove(args[0], args[1]) };
      case 'records.list': return { result: await sdk.records.list(args[0], args[1], args[2]) };
      case 'records.put': return { result: await sdk.records.put(args[0]) };
      case 'records.remove': return { result: await sdk.records.remove(args[0]) };
      case 'expenses.create': {
        const input = { ...(args[1] || {}) };
        if (input.receiptFile) input.receiptFile = unpackBlob(input.receiptFile);
        return { result: await sdk.expenses.create(args[0], input) };
      }
      case 'orgs.list': return { result: await sdk.orgs.list() };
      case 'orgs.listMembers': return { result: await sdk.orgs.listMembers(args[0]) };
      case 'orgs.listAssignments': return { result: await sdk.orgs.listAssignments(args[0], args[1]) };
      case 'customers.list': return { result: await sdk.customers.list(args[0]) };
      case 'customers.get': return { result: await sdk.customers.get(args[0]) };
      case 'customers.getForJob': return { result: await sdk.customers.getForJob(args[0]) };
      case 'customers.upsert': return { result: await sdk.customers.upsert(args[0]) };
      case 'customers.listSubjects': return { result: await sdk.customers.listSubjects(args[0], args[1]) };
      case 'customers.upsertSubject': return { result: await sdk.customers.upsertSubject(args[0], args[1]) };
      case 'customers.linkJob': return { result: await sdk.customers.linkJob(args[0], args[1], args[2]) };
      case 'customers.listJobHistory': return { result: await sdk.customers.listJobHistory(args[0], args[1]) };
      case 'ai.getSettings': return { result: await sdk.ai.getSettings() };
      case 'ai.vision': {
        const input = args[0] || {};
        const img = unpackBlob(input.image);
        if (!img) throw new Error('Valid image is required for AI Vision');
        return { result: await sdk.ai.vision({ image: img, prompt: String(input.prompt || ''), json: input.json }) };
      }
      case 'ai.ocrTextLocal': {
        const file = unpackBlob(args[0]);
        if (!file) throw new Error('Valid image is required for local OCR');
        const opts = args[1] && typeof args[1] === 'object' ? args[1] : undefined;
        return { result: await sdk.ai.ocrTextLocal(file, opts) };
      }
      case 'ai.ocrLocalDetailed': {
        const file = unpackBlob(args[0]);
        if (!file) throw new Error('Valid image is required for local OCR');
        const opts = args[1] && typeof args[1] === 'object' ? args[1] : undefined;
        if (sdk.ai.ocrLocalDetailed) return { result: await sdk.ai.ocrLocalDetailed(file, opts) };
        const text = await sdk.ai.ocrTextLocal(file, opts);
        return { result: { text, engine: 'tesseract', durationMs: 0, barcodes: [] } };
      }
      case 'ai.scanBarcodes': {
        const file = unpackBlob(args[0]);
        if (!file) throw new Error('Valid image is required for barcode scanning');
        return { result: sdk.ai.scanBarcodes ? await sdk.ai.scanBarcodes(file) : [] };
      }
      case 'tax.setContribution': return { result: await sdk.tax.setContribution(args[0], args[1]) };
      case 'location.getCurrentPosition': return { result: await sdk.location.getCurrentPosition(args[0]) };
      case 'proxyFetch': return { result: await sdk.proxyFetch(args[0], args[1], args[2]) };
      case 'getProxyEnv': return { result: await sdk.getProxyEnv() };
      case 'addonFetch': return { result: await sdk.addonFetch(args[0], args[1]) };
      default:
        throw new Error(`Unknown addon RPC method: ${method}`);
    }
  };

  const onMessage = async (event: MessageEvent) => {
    if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ge:sandbox-ready') {
      const icons = (addon.pwa?.icons || []).map(i => (typeof i === 'string' ? { src: i, sizes: '' } : i));
      const preferredIcon = icons.find(i => i.sizes?.includes('192') || /\.png$/i.test(i.src)) || icons[0];
      const iconRel = preferredIcon?.src ? preferredIcon.src.replace(/^\/+/, '') : '';
      const assetBase = addon.scope === 'user' && addon.installToken
        ? `/addons/u/${encodeURIComponent(addon.installToken)}`
        : `/addons/${encodeURIComponent(addon.id)}`;
      const fallbackHostIcon = `${window.location.origin}${sdk.host.iconUrl}`;
      const fallbackAddonIcon = iconRel ? `${window.location.origin}${assetBase}/${iconRel}` : undefined;
      // Inline host icon as a data: URL on the same-origin host so opaque-origin iframes
      // never fail on stale PWA Service Worker cache headers or CORP policies.
      const hostIconUrl = (await toCachedDataUrl(sdk.host.iconUrl)) || fallbackHostIcon;
      const addonIconUrl = fallbackAddonIcon
        ? ((await toCachedDataUrl(`${assetBase}/${iconRel}`)) || fallbackAddonIcon)
        : undefined;
      const readSafeArea = () => {
        try {
          const probe = document.createElement('div');
          probe.style.cssText = 'position:fixed;inset:0;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);visibility:hidden;pointer-events:none;';
          document.body.appendChild(probe);
          const cs = getComputedStyle(probe);
          const insets = {
            top: parseFloat(cs.paddingTop) || 0,
            right: parseFloat(cs.paddingRight) || 0,
            bottom: parseFloat(cs.paddingBottom) || 0,
            left: parseFloat(cs.paddingLeft) || 0,
          };
          probe.remove();
          return insets;
        } catch {
          return { top: 0, right: 0, bottom: 0, left: 0 };
        }
      };
      iframe.contentWindow.postMessage({
        type: 'ge:bootstrap',
        code: bundleCode,
        addon,
        subpath,
        safeArea: readSafeArea(),
        sdkMeta: {
          addonId: sdk.addonId,
          user: sdk.user,
          host: {
            ...sdk.host,
            iconUrl: hostIconUrl,
            ...(addonIconUrl ? { addonIconUrl } : {}),
          },
        },
      }, '*');
      return;
    }

    if (msg.type === 'ge:mounted') {
      onMounted?.();
      return;
    }
    if (msg.type === 'ge:mount-error') {
      onError?.(String(msg.error || 'Failed to mount addon'));
      return;
    }

    if (msg.type === 'ge:navigate') {
      const href = typeof msg.href === 'string' ? msg.href : '';
      if (href.startsWith('/') && !href.startsWith('//')) {
        onNavigate(href);
      }
      return;
    }

    if (msg.type === 'ge:rpc') {
      const { id, method, args } = msg;
      try {
        const { result, transfer } = await dispatch(String(method || ''), Array.isArray(args) ? args : []);
        iframe.contentWindow?.postMessage({ type: 'ge:rpc-res', id, ok: true, result }, '*', transfer || []);
      } catch (err: any) {
        iframe.contentWindow?.postMessage({ type: 'ge:rpc-res', id, ok: false, error: err?.message || 'RPC call failed' }, '*');
      }
    }
  };

  const pingSandbox = () => {
    try {
      iframe.contentWindow?.postMessage({ type: 'ge:ping' }, '*');
    } catch { /* ignore */ }
  };

  const pushSafeArea = () => {
    try {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;inset:0;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);visibility:hidden;pointer-events:none;';
      document.body.appendChild(probe);
      const cs = getComputedStyle(probe);
      const insets = {
        top: parseFloat(cs.paddingTop) || 0,
        right: parseFloat(cs.paddingRight) || 0,
        bottom: parseFloat(cs.paddingBottom) || 0,
        left: parseFloat(cs.paddingLeft) || 0,
      };
      probe.remove();
      iframe.contentWindow?.postMessage({ type: 'ge:safe-area', insets }, '*');
    } catch { /* ignore */ }
  };

  window.addEventListener('message', onMessage);
  window.addEventListener('resize', pushSafeArea);
  window.addEventListener('orientationchange', pushSafeArea);
  iframe.addEventListener('load', pingSandbox);
  pingSandbox();
  return () => {
    window.removeEventListener('message', onMessage);
    window.removeEventListener('resize', pushSafeArea);
    window.removeEventListener('orientationchange', pushSafeArea);
    iframe.removeEventListener('load', pingSandbox);
  };
}
