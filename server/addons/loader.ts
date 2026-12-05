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
  repository?: string;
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
  sourceRepo: string | null;
  enabled: boolean;
  manifest: AddonManifest;
  serverRouter?: Router;
}

export interface AddonUpdateStatus {
  id: string;
  repository: string | null;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  canAutoUpdate: boolean;
  releaseUrl: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  publishedAt: string | null;
  error?: string;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const REPO_RE = /^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/;
const loadedAddons = new Map<string, LoadedAddon>();

/** Normalizes `owner/repo`, `github:owner/repo`, or any `https://github.com/owner/repo/...` URL to `owner/repo`. */
export function parseGitHubRepo(input?: string | null): string | null {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim().replace(/^github:/i, '').replace(/\.git$/i, '');
  const ghUrl = /^https?:\/\/github\.com\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)(?:\/.*)?$/i.exec(s);
  if (ghUrl) return `${ghUrl[1]}/${ghUrl[2].replace(/\.git$/i, '')}`;
  const direct = REPO_RE.exec(s);
  if (direct) return `${direct[1]}/${direct[2]}`;
  return null;
}

/** Compares two semver strings (e.g. `v0.1.2` vs `0.1.1`). Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v.trim().replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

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

  const repository = parseGitHubRepo(typeof raw.repository === 'string' ? raw.repository : raw.repository?.url) ?? undefined;

  return {
    id,
    name,
    shortName,
    version,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 300) : undefined,
    ...(repository ? { repository } : {}),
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

  const existingRows = new Map<string, { enabled: number; sourceRepo: string | null }>();
  try {
    for (const row of db.prepare('SELECT id, enabled, source_repo FROM installed_addons').all() as any[]) {
      existingRows.set(row.id, { enabled: row.enabled, sourceRepo: row.source_repo ?? null });
    }
  } catch { /* table not ready */ }

  loadedAddons.clear();

  for (const c of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(c.dir, 'ge-addon.json'), 'utf8'));
      const manifest = validateManifest(raw);
      const prev = existingRows.get(manifest.id);
      const enabled = prev ? Boolean(prev.enabled) : true;
      const sourceRepo = manifest.repository ?? prev?.sourceRepo ?? null;

      db.prepare(`
        INSERT INTO installed_addons (id, name, version, source, source_repo, enabled, manifest_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          version = excluded.version,
          source = excluded.source,
          source_repo = COALESCE(excluded.source_repo, installed_addons.source_repo),
          manifest_json = excluded.manifest_json,
          updated_at = CURRENT_TIMESTAMP
      `).run(manifest.id, manifest.name, manifest.version, c.source, sourceRepo, enabled ? 1 : 0, JSON.stringify(manifest));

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
        sourceRepo,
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

async function fetchLatestGitHubRelease(repo: string): Promise<{
  latestVersion: string;
  releaseUrl: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  publishedAt: string | null;
}> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'GlassExpense-AddonUpdater',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    throw new Error(`GitHub Releases check failed for ${repo} (HTTP ${resp.status})`);
  }
  const rel = await resp.json() as any;
  const tag = String(rel.tag_name || '').trim();
  const latestVersion = tag.replace(/^v/i, '');
  const assets: any[] = Array.isArray(rel.assets) ? rel.assets : [];
  const tarAsset = assets.find(a => typeof a?.name === 'string' && /\.tar\.gz$/i.test(a.name));
  const shaAsset = tarAsset
    ? assets.find(a => a?.name === `${tarAsset.name}.sha256`) ?? assets.find(a => typeof a?.name === 'string' && /\.sha256$/i.test(a.name))
    : null;

  let sha256: string | null = null;
  if (shaAsset?.browser_download_url) {
    try {
      const shaResp = await fetch(shaAsset.browser_download_url, { headers, redirect: 'follow', signal: AbortSignal.timeout(10_000) });
      if (shaResp.ok) {
        const text = (await shaResp.text()).trim();
        const hex = /\b([0-9a-f]{64})\b/i.exec(text);
        if (hex) sha256 = hex[1].toLowerCase();
      }
    } catch { /* optional checksum asset */ }
  }

  return {
    latestVersion,
    releaseUrl: typeof rel.html_url === 'string' ? rel.html_url : null,
    downloadUrl: typeof tarAsset?.browser_download_url === 'string' ? tarAsset.browser_download_url : null,
    sha256,
    publishedAt: typeof rel.published_at === 'string' ? rel.published_at : null,
  };
}

/**
 * Resolves a direct HTTPS `.tar.gz` URL OR a GitHub repo (`owner/repo` / `https://github.com/owner/repo`)
 * and installs the prebuilt addon archive into `DATA_DIR/addons/<id>/`.
 */
export async function installAddonFromArchive(
  sourceUrl: string,
  expectedSha256?: string,
): Promise<LoadedAddon> {
  let trimmed = sourceUrl.trim();
  let shaToVerify = expectedSha256?.trim() || undefined;
  let inferredRepo = parseGitHubRepo(trimmed);

  // If the user passed a GitHub repo shorthand or repo URL (not a direct .tar.gz download), resolve its latest release.
  const isDirectArchive = /^https:\/\/.+\.(tar\.gz|tgz)(\?.*)?$/i.test(trimmed) || trimmed.includes('/releases/download/');
  if (!isDirectArchive && inferredRepo) {
    const latest = await fetchLatestGitHubRelease(inferredRepo);
    if (!latest.downloadUrl) {
      throw new Error(`Latest release v${latest.latestVersion} of ${inferredRepo} has no .tar.gz asset`);
    }
    trimmed = latest.downloadUrl;
    if (!shaToVerify && latest.sha256) shaToVerify = latest.sha256;
  }

  if (!/^https:\/\/[a-zA-Z0-9._-]+(\/.*)?$/.test(trimmed)) {
    throw new Error('Addon install URL must be an HTTPS .tar.gz release URL or a GitHub repo (owner/repo)');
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
    if (shaToVerify) {
      const actual = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      if (actual !== shaToVerify.toLowerCase()) {
        throw new Error(`SHA-256 mismatch (expected ${shaToVerify}, got ${actual})`);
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

    const repoToSave = manifest.repository ?? inferredRepo ?? null;
    if (repoToSave) {
      db.prepare(`
        INSERT INTO installed_addons (id, name, version, source, source_repo, enabled, manifest_json, updated_at)
        VALUES (?, ?, ?, 'runtime', ?, 1, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET source_repo = excluded.source_repo, updated_at = CURRENT_TIMESTAMP
      `).run(manifest.id, manifest.name, manifest.version, repoToSave, JSON.stringify(manifest));
    }

    await discoverAddons();
    const installed = loadedAddons.get(manifest.id);
    if (!installed) throw new Error('Addon installed but failed to load');
    return installed;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function checkAddonUpdates(): Promise<AddonUpdateStatus[]> {
  const results: AddonUpdateStatus[] = [];
  for (const addon of loadedAddons.values()) {
    const repo = addon.sourceRepo ?? addon.manifest.repository ?? null;
    if (!repo) {
      results.push({
        id: addon.id,
        repository: null,
        currentVersion: addon.manifest.version,
        latestVersion: null,
        hasUpdate: false,
        canAutoUpdate: false,
        releaseUrl: null,
        downloadUrl: null,
        sha256: null,
        publishedAt: null,
      });
      continue;
    }
    try {
      const latest = await fetchLatestGitHubRelease(repo);
      const hasUpdate = Boolean(latest.latestVersion) && compareSemver(latest.latestVersion, addon.manifest.version) > 0;
      results.push({
        id: addon.id,
        repository: repo,
        currentVersion: addon.manifest.version,
        latestVersion: latest.latestVersion,
        hasUpdate,
        canAutoUpdate: addon.source === 'runtime' && Boolean(latest.downloadUrl),
        releaseUrl: latest.releaseUrl,
        downloadUrl: latest.downloadUrl,
        sha256: latest.sha256,
        publishedAt: latest.publishedAt,
      });
    } catch (err: any) {
      results.push({
        id: addon.id,
        repository: repo,
        currentVersion: addon.manifest.version,
        latestVersion: null,
        hasUpdate: false,
        canAutoUpdate: false,
        releaseUrl: null,
        downloadUrl: null,
        sha256: null,
        publishedAt: null,
        error: err?.message || 'Update check failed',
      });
    }
  }
  return results;
}

export async function updateRuntimeAddonFromRelease(id: string): Promise<LoadedAddon> {
  const addon = loadedAddons.get(id);
  if (!addon) throw new Error('Addon not found');
  if (addon.source !== 'runtime') {
    throw new Error(`"${addon.manifest.name}" is mounted from ${addon.source} disk; update it with git pull && npm run build instead.`);
  }
  const repo = addon.sourceRepo ?? addon.manifest.repository;
  if (!repo) {
    throw new Error(`"${addon.manifest.name}" has no GitHub repository recorded. Reinstall once from its GitHub release URL or add "repository" to ge-addon.json.`);
  }
  const latest = await fetchLatestGitHubRelease(repo);
  if (!latest.downloadUrl) {
    throw new Error(`Latest release v${latest.latestVersion} of ${repo} does not include a .tar.gz asset.`);
  }
  return installAddonFromArchive(latest.downloadUrl, latest.sha256 ?? undefined);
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
