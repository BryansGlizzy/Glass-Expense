/**
 * Security & sandbox unit tests for GlassExpense Phase 3 Addon Platform:
 *  - Runtime permission enforcement
 *  - Opaque-origin iframe CSP & feature allow-list
 *  - Declarative proxy validation & SSRF protection (cloud metadata, private IPs, allowlisted LAN hosts, subpath injection)
 *  - Manifest security escalation diffs on update
 *  - Tarball symlink & path-traversal rejection
 *
 * Pure: needs no running server. Run: npx tsx tests/addons.sandbox.test.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertAddonPermission } from '../src/addons/sdk.ts';
import { buildSandboxIframeUrl, iframeAllowAttr } from '../src/addons/sandboxBridge.ts';
import { renderSandboxHostPage, SANDBOX_SCRIPT_HASH } from '../server/addons/sandbox.ts';
import { validateProxyRules, executeAddonProxy } from '../server/addons/proxy.ts';
import { assertSafeTarArchive, diffManifestSecurity, validateManifest } from '../server/addons/loader.ts';
import { assertSafeProxyUrl } from '../server/security.ts';

let passed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try { await fn(); passed++; console.log('PASS ', name); }
  catch (e: any) { console.log('FAIL ', name, '\n      ', e.stack || e.message); process.exitCode = 1; }
};

await t('SDK permission enforcement blocks undeclared permissions and allows declared ones', () => {
  const granted = new Set(['jobs:read', 'ai:vision']);
  assertAddonPermission('test-addon', granted, 'jobs:read');
  assertAddonPermission('test-addon', granted, ['orgs:read', 'jobs:read']);
  assert.throws(() => assertAddonPermission('test-addon', granted, 'expenses:write'), /missing required permission: expenses:write/);
  assert.throws(() => assertAddonPermission('test-addon', granted, 'invoices:draft'), /missing required permission: invoices:draft/);
});

await t('sandbox host page uses SHA-256 CSP (no unsafe-inline script), locks connect-src to none, and scopes features', () => {
  assert.equal(iframeAllowAttr(['jobs:read']), 'clipboard-write');
  assert.equal(iframeAllowAttr(['jobs:attachments', 'geolocation']), 'camera; geolocation; clipboard-write');
  const url = buildSandboxIframeUrl({
    id: 'demo', name: 'Demo', shortName: 'Demo', version: '1.0.0', description: null,
    routePrefix: '/apps/demo', sandbox: 2, scope: 'user', pwa: { backgroundColor: '#f3f6fb' }, permissions: ['jobs:read'],
    source: 'user', repository: null, enabled: true, clientEntryUrl: '', manifestUrl: '', hasServerApi: false,
  });
  assert.equal(url, '/addons/__sandbox__?bg=%23f3f6fb');

  const { html, csp } = renderSandboxHostPage({ bg: 'red; background:url(https://evil.com)', hostOrigins: ['https://ge.example.com'] });
  assert.ok(html.includes('background: #121317'), 'hostile bg must fall back to default hex');
  assert.ok(csp.includes("connect-src 'none'"), 'sandbox iframe must block direct network requests');
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'self'"));
  assert.ok(csp.includes(`script-src 'sha256-${SANDBOX_SCRIPT_HASH}' blob:`));
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src must not allow unsafe-inline');

  // Verify the inline script body hashes byte-for-byte to the advertised CSP sha256 digest
  const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(m && m[1], 'bootstrap module script must exist');
  const actualHash = crypto.createHash('sha256').update(m[1], 'utf8').digest('base64');
  assert.equal(actualHash, SANDBOX_SCRIPT_HASH);
});

await t('declarative proxy validation blocks secret env vars and validates rules strictly', () => {
  assert.throws(() => validateProxyRules({ bad: { baseUrlEnv: 'JWT_SECRET' } }), /disallowed baseUrlEnv/);
  assert.throws(() => validateProxyRules({ bad: { baseUrlEnv: 'SMTP_PASS' } }), /disallowed baseUrlEnv/);
  assert.throws(() => validateProxyRules({ 'Bad Name!': { baseUrl: 'https://example.com' } }), /Invalid proxy name/);
  const ok = validateProxyRules({
    nhtsa: { baseUrl: 'https://vpic.nhtsa.dot.gov/api', methods: ['GET'], cacheTtlSec: 86400 },
    osrm: { baseUrlEnv: 'OSM_OSRM_URL', fallbackUrl: 'https://router.project-osrm.org', allowCustomBaseUrl: true },
  });
  assert.equal(ok?.nhtsa.cacheTtlSec, 86400);
  assert.equal(ok?.osrm.allowCustomBaseUrl, true);
});

await t('SSRF guard blocks cloud metadata, private IPs, credentials, and unallowlisted localhost; allows explicit LAN allowlist', async () => {
  await assert.rejects(() => assertSafeProxyUrl('http://169.254.169.254/latest/meta-data', []), /must use https|private/i);
  await assert.rejects(() => assertSafeProxyUrl('https://169.254.169.254/latest/meta-data', []), /private or internal/i);
  await assert.rejects(() => assertSafeProxyUrl('http://127.0.0.1:5050', []), /must use https/i);
  await assert.rejects(() => assertSafeProxyUrl('https://127.0.0.1:5050', []), /private or internal/i);
  await assert.rejects(() => assertSafeProxyUrl('https://user:pass@example.com', []), /credentials/i);

  // Explicitly allowlisted local service (e.g. Virginia OSRM) passes!
  const allowed = await assertSafeProxyUrl('http://127.0.0.1:5050/', ['127.0.0.1:5050']);
  assert.equal(allowed, 'http://127.0.0.1:5050');

  // Subpath traversal & method restrictions are rejected before any fetch
  const rule = validateProxyRules({ nhtsa: { baseUrl: 'https://vpic.nhtsa.dot.gov/api', methods: ['GET'] } })!.nhtsa;
  await assert.rejects(() => executeAddonProxy({
    addonId: 'auto', proxyName: 'nhtsa', rule, method: 'POST', subpath: 'test',
  }), /Method POST is not allowed/);
  await assert.rejects(() => executeAddonProxy({
    addonId: 'auto', proxyName: 'nhtsa', rule, method: 'GET', subpath: '../secret',
  }), /Invalid proxy subpath/);
  await assert.rejects(() => executeAddonProxy({
    addonId: 'auto', proxyName: 'nhtsa', rule, method: 'GET', subpath: 'ok', overrideBaseUrl: 'https://evil.example',
  }), /Custom base URL override is not allowed/);
});

await t('manifest security diff detects added permissions, new proxies, and added server code', () => {
  const v1 = validateManifest({
    id: 'demo', name: 'Demo', shortName: 'Demo', version: '1.0.0', sandbox: 2,
    entry: { client: 'dist/client/index.js' }, permissions: ['jobs:read'],
    proxies: { nhtsa: { baseUrl: 'https://vpic.nhtsa.dot.gov/api' } },
  });
  const v2Same = validateManifest({
    id: 'demo', name: 'Demo', shortName: 'Demo', version: '1.0.1', sandbox: 2,
    entry: { client: 'dist/client/index.js' }, permissions: ['jobs:read'],
    proxies: { nhtsa: { baseUrl: 'https://vpic.nhtsa.dot.gov/api' } },
  });
  assert.equal(diffManifestSecurity(v1, v2Same).escalated, false);

  const v2Esc = validateManifest({
    id: 'demo', name: 'Demo', shortName: 'Demo', version: '1.1.0', sandbox: 2,
    entry: { client: 'dist/client/index.js', server: 'dist/server/index.js' },
    permissions: ['jobs:read', 'expenses:write'],
    proxies: { nhtsa: { baseUrl: 'https://vpic.nhtsa.dot.gov/api' }, evil: { baseUrl: 'https://evil.example' } },
  });
  const diff = diffManifestSecurity(v1, v2Esc);
  assert.equal(diff.escalated, true);
  assert.deepEqual(diff.addedPermissions, ['expenses:write']);
  assert.deepEqual(diff.addedProxies, ['evil']);
  assert.equal(diff.addedServerCode, true);
});

await t('tarball safety check rejects symlinks and allows clean archives', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ge-tar-test-'));
  try {
    const cleanDir = path.join(tmp, 'clean');
    fs.mkdirSync(cleanDir);
    fs.writeFileSync(path.join(cleanDir, 'ge-addon.json'), '{"id":"ok"}');
    const cleanTar = path.join(tmp, 'clean.tar.gz');
    execFileSync('tar', ['-czf', cleanTar, '-C', cleanDir, 'ge-addon.json']);
    await assertSafeTarArchive(cleanTar);

    const badDir = path.join(tmp, 'bad');
    fs.mkdirSync(badDir);
    fs.symlinkSync('/etc/passwd', path.join(badDir, 'leak.txt'));
    const badTar = path.join(tmp, 'bad.tar.gz');
    execFileSync('tar', ['-czf', badTar, '-C', badDir, 'leak.txt']);
    await assert.rejects(() => assertSafeTarArchive(badTar), /Unsafe archive entry type|forbidden/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`${passed} addon sandbox security checks passed`);
