import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { pathToFileURL } from 'url';
import express, { type Express, type Router } from 'express';
import db from '../db.js';
import { ADDONS_DIR, LOCAL_ADDON_PATHS, ROOT_DIR } from '../config.js';
import { authenticateToken, requireSession } from '../middleware.js';

const execFileAsync = promisify(execFile);

export interface AddonPwaConfig {
  themeColor?: string;
  backgroundColor?: string;
  description?: string;
  icons?: Array<string | { src: string; sizes?: string; type?: string; purpose?: string }>;
}

export interface AddonManifest {
  id: string;
  name: string;
  shortName: string;
  version: string;
  description?: string;
  minGeVersion?: string;
  routePrefix: string;
  pwa?: AddonPwaConfig;
  entry: {
    client: string;
    server?: string;
  };
  permissions: string[];
}

export interface LoadedAddon {
  id: string;
  dir: string;
  source: 'runtime' | 'repo' | 'local';
  enabled: boolean;
  manifest: AddonManifest;
  serverRouter?: Router;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const loadedAddons = new Map<string, LoadedAddon>();

export function validateManifest(raw: any): AddonManifest {
  if (!raw || typeof raw !== 'object') throw new Error('ge-addon.json must be a JSON object');
  const id = String(raw.id || '').trim();
  if (!ID_RE.test(id)) throw new Error(`Invalid addon id "${id}" (use lowercase letters, digits, - or _)`);
  const name = String(raw.name || '').trim().slice(0, 80);
  if (!name) throw new Error('Addon manifest requires "name"');
  const shortName = String(raw.shortName || name).trim().slice(0, 32);
  const version = String(raw.version || '0.1.0').trim().slice(0, 32);
  const routePrefix = String(raw.routePrefix || `/apps/${id}`).trim();
  if (!routePrefix.startsWith('/apps/')) throw new Error('routePrefix must start with /apps/');
  if (!raw.entry || typeof raw.entry.client !== 'string' || !raw.entry.client.trim()) {
    throw new Error('Addon manifest requires "entry.client"');
  }
  const clientEntry = raw.entry.client.replace(/^\/+/, '');
  if (clientEntry.includes('..')) throw new Error('entry.client must not contain ".."');
  const serverEntry = typeof raw.entry.server === 'string' && raw.entry.server.trim()
    ? raw.entry.server.replace(/^\/+/, '')
    : undefined;
  if (serverEntry && serverEntry.includes('..')) throw new Error('entry.server must not contain ".."');
  const permissions = Array.isArray(raw.permissions)
    ? raw.permissions.filter((p: any) => typeof p === 'string').slice(0, 50)
    : [];

  return {
    id,
    name,
    shortName,
    version,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 300) : undefined,
    minGeVersion: typeof raw.minGeVersion === 'string' ? raw.minGeVersion.slice(0, 32) : undefined,
    routePrefix,
    pwa: raw.pwa && typeof raw.pwa === 'object' ? raw.pwa : undefined,
    entry: { client: clientEntry, ...(serverEntry ? { server: serverEntry } : {}) },
    permissions,
  };
}

function scanDirectoryForAddons(baseDir: string, source: 'runtime' | 'repo'): Array<{ dir: string; source: 'runtime' | 'repo' }> {
  if (!fs.existsSync(baseDir)) return [];
  const out: Array<{ dir: string; source: 'runtime' | 'repo' }> = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(baseDir, entry.name);
    if (fs.existsSync(path.join(dir, 'ge-addon.json'))) {
      out.push({ dir, source });
    }
  }
  return out;
}

export async function discoverAddons(): Promise<LoadedAddon[]> {
  const candidates: Array<{ dir: string; source: 'runtime' | 'repo' | 'local' }> = [
    ...scanDirectoryForAddons(ADDONS_DIR, 'runtime'),
    ...scanDirectoryForAddons(path.join(ROOT_DIR, 'addons'), 'repo'),
    ...LOCAL_ADDON_PATHS
      .filter(dir => fs.existsSync(path.join(dir, 'ge-addon.json')))
      .map(dir => ({ dir, source: 'local' as const })),
  ];

  const existingStates = new Map<string, number>();
  try {
    for (const row of db.prepare('SELECT id, enabled FROM installed_addons').all() as any[]) {
      existingStates.set(row.id, row.enabled);
    }
  } catch { /* table not ready */ }

  loadedAddons.clear();

  for (const c of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(c.dir, 'ge-addon.json'), 'utf8'));
      const manifest = validateManifest(raw);
      const enabled = existingStates.has(manifest.id) ? Boolean(existingStates.get(manifest.id)) : true;

      db.prepare(`
        INSERT INTO installed_addons (id, name, version, source, enabled, manifest_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          version = excluded.version,
          source = excluded.source,
          manifest_json = excluded.manifest_json,
          updated_at = CURRENT_TIMESTAMP
      `).run(manifest.id, manifest.name, manifest.version, c.source, enabled ? 1 : 0, JSON.stringify(manifest));

      let serverRouter: Router | undefined;
      if (enabled && manifest.entry.server) {
        const serverEntryAbs = path.resolve(c.dir, manifest.entry.server);
        if (serverEntryAbs.startsWith(path.resolve(c.dir) + path.sep) && fs.existsSync(serverEntryAbs)) {
          try {
            const mod = await import(`${pathToFileURL(serverEntryAbs).href}?v=${Date.now()}`);
            const factory = mod.default || mod.createAddonRouter || mod.registerAddonRouter;
            if (typeof factory === 'function') {
              const r = express.Router();
              await factory(r, { db, addonId: manifest.id, addonDir: c.dir });
              serverRouter = r;
            }
          } catch (err) {
            console.error(`[addons] Failed to load server entry for "${manifest.id}":`, err);
          }
        }
      }

      loadedAddons.set(manifest.id, {
        id: manifest.id,
        dir: c.dir,
        source: c.source,
        enabled,
        manifest,
        serverRouter,
      });
    } catch (err) {
      console.error(`[addons] Skipping invalid addon in ${c.dir}:`, err);
    }
  }

  return Array.from(loadedAddons.values());
}

export const getLoadedAddons = (): LoadedAddon[] => Array.from(loadedAddons.values());
export const getLoadedAddon = (id: string): LoadedAddon | undefined => loadedAddons.get(id);

export function setAddonEnabled(id: string, enabled: boolean): boolean {
  const addon = loadedAddons.get(id);
  if (!addon) return false;
  db.prepare('UPDATE installed_addons SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(enabled ? 1 : 0, id);
  addon.enabled = enabled;
  return true;
}

/**
 * Mounts a single dynamic dispatcher at `/api/addons/:addonId` so newly installed or enabled runtime
 * addons immediately work without restarting Express.
 */
export function mountAddonServerDispatcher(app: Express) {
  app.use('/api/addons/:addonId', authenticateToken, requireSession, (req: any, res, next) => {
    const addon = loadedAddons.get(req.params.addonId);
    if (!addon || !addon.enabled || !addon.serverRouter) {
      return res.status(404).json({ error: 'Addon API not available' });
    }
    return addon.serverRouter(req, res, next);
  });
}

/**
 * Resolves a shorthand `github:owner/repo@tag` or direct HTTPS `.tar.gz` URL and installs
 * the prebuilt addon archive into `DATA_DIR/addons/<id>/`.
 */
export async function installAddonFromArchive(
  sourceUrl: string,
  expectedSha256?: string,
): Promise<LoadedAddon> {
  const trimmed = sourceUrl.trim();
  if (!/^https:\/\/[a-zA-Z0-9._-]+(\/.*)?$/.test(trimmed)) {
    throw new Error('Addon install URL must be an HTTPS URL to a .tar.gz release archive');
  }

  const tmpDir = fs.mkdtempSync(path.join(ADDONS_DIR, '.tmp-install-'));
  const archivePath = path.join(tmpDir, 'addon.tar.gz');
  const extractDir = path.join(tmpDir, 'extracted');
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const resp = await fetch(trimmed, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!resp.ok) throw new Error(`Failed to download addon archive (HTTP ${resp.status})`);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0 || buf.length > 50 * 1024 * 1024) {
      throw new Error('Addon archive is empty or exceeds 50 MB limit');
    }
    if (expectedSha256) {
      const actual = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      if (actual !== expectedSha256.trim().toLowerCase()) {
        throw new Error(`SHA-256 mismatch (expected ${expectedSha256}, got ${actual})`);
      }
    }
    fs.writeFileSync(archivePath, buf);

    // Check archive entries for path traversal before extracting
    const { stdout: listing } = await execFileAsync('tar', ['-tzf', archivePath]);
    for (const line of listing.split('\n')) {
      const entry = line.trim();
      if (!entry) continue;
      if (entry.startsWith('/') || entry.split('/').includes('..')) {
        throw new Error(`Unsafe path in archive: ${entry}`);
      }
    }

    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);

    // Support both flat archives (ge-addon.json at root) and single-folder GitHub release tarballs
    let addonRoot = extractDir;
    if (!fs.existsSync(path.join(addonRoot, 'ge-addon.json'))) {
      const children = fs.readdirSync(extractDir, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
      if (children.length === 1 && fs.existsSync(path.join(extractDir, children[0].name, 'ge-addon.json'))) {
        addonRoot = path.join(extractDir, children[0].name);
      } else {
        throw new Error('Archive does not contain a ge-addon.json manifest');
      }
    }

    const manifest = validateManifest(JSON.parse(fs.readFileSync(path.join(addonRoot, 'ge-addon.json'), 'utf8')));
    const destDir = path.join(ADDONS_DIR, manifest.id);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(addonRoot, destDir, { recursive: true });

    await discoverAddons();
    const installed = loadedAddons.get(manifest.id);
    if (!installed) throw new Error('Addon installed but failed to load');
    return installed;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function uninstallRuntimeAddon(id: string): Promise<boolean> {
  const addon = loadedAddons.get(id);
  if (!addon || addon.source !== 'runtime') return false;
  fs.rmSync(addon.dir, { recursive: true, force: true });
  db.prepare('DELETE FROM installed_addons WHERE id = ?').run(id);
  await discoverAddons();
  return true;
}

const escapeHtmlAttr = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Rewrites `index.html` `<head>` metadata for `/apps/:addonId` requests so mobile browsers
 * (especially iOS Safari, which ignores JS-mutated manifest/icon tags) install the addon
 * as its own standalone Home Screen PWA instead of GlassExpense.
 */
export function rewriteHtmlForAddon(html: string, reqPath: string): string {
  const match = /^\/apps\/([a-z0-9][a-z0-9_-]{0,31})(?:\/.*)?$/i.exec(reqPath);
  if (!match || reqPath.endsWith('/manifest.webmanifest')) return html;

  const addon = getLoadedAddon(match[1]);
  if (!addon || !addon.enabled) return html;

  const m = addon.manifest;
  const resolveIcon = (raw: string) =>
    raw.startsWith('/') ? raw : `/addons/${addon.id}/${raw.replace(/^\/+/, '')}`;

  const parsedIcons = (m.pwa?.icons ?? []).map((ic) => {
    if (typeof ic === 'string') {
      const src = resolveIcon(ic);
      return { src, sizes: src.includes('512') ? '512x512' : '192x192', type: src.endsWith('.svg') ? 'image/svg+xml' : 'image/png' };
    }
    const src = resolveIcon(ic.src);
    return { src, sizes: ic.sizes || '192x192', type: ic.type || (src.endsWith('.svg') ? 'image/svg+xml' : 'image/png') };
  });

  // iOS Safari requires PNG for apple-touch-icon (it ignores SVGs for Home Screen tiles).
  const seenApple = new Set<string>();
  const pngIcons = parsedIcons.filter(ic => {
    if (!(ic.type === 'image/png' || /\.png($|\?)/i.test(ic.src))) return false;
    const key = `${ic.src}|${ic.sizes}`;
    if (seenApple.has(key)) return false;
    seenApple.add(key);
    return true;
  });
  const appleIcons = pngIcons.length
    ? pngIcons
    : [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }];
  const favicon = parsedIcons[0] ?? { src: '/icon-192.png', sizes: '192x192', type: 'image/png' };

  const title = escapeHtmlAttr(m.name);
  const shortName = escapeHtmlAttr(m.shortName || m.name);
  const description = escapeHtmlAttr(m.pwa?.description || m.description || `${m.name} for GlassExpense`);
  const themeColor = escapeHtmlAttr(m.pwa?.themeColor || '#121317');
  const manifestHref = `/apps/${addon.id}/manifest.webmanifest`;

  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(/<meta\s+name=["']description["'][^>]*>/i, `<meta name="description" content="${description}" />`)
    .replace(/<meta\s+name=["']theme-color["'][^>]*>/i, `<meta name="theme-color" content="${themeColor}" />`)
    .replace(/<meta\s+name=["']apple-mobile-web-app-title["'][^>]*>/i, `<meta name="apple-mobile-web-app-title" content="${shortName}" />`);

  // Strip ALL manifest, favicon, and apple-touch-icon links (vite-plugin-pwa injects a second manifest link in dist/index.html)
  const headTags = [
    `<link rel="manifest" href="${manifestHref}" />`,
    `<link rel="icon" type="${escapeHtmlAttr(favicon.type)}" sizes="${escapeHtmlAttr(favicon.sizes)}" href="${escapeHtmlAttr(favicon.src)}" />`,
    ...appleIcons.map(ic => `<link rel="apple-touch-icon" sizes="${escapeHtmlAttr(ic.sizes)}" href="${escapeHtmlAttr(ic.src)}" />`),
  ].join('\n    ');

  out = out
    .replace(/\s*<link\s+rel=["'](?:manifest|icon|apple-touch-icon)["'][^>]*>/gi, '')
    .replace(/<\/head>/i, `\n    ${headTags}\n  </head>`);

  return out;
}
