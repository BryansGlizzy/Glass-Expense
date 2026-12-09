import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { pathToFileURL } from 'url';
import express, { type Express, type Router } from 'express';
import db from '../db.js';
import { ADDON_ALLOW_SERVER_CODE, ADDONS_DIR, LOCAL_ADDON_PATHS, ROOT_DIR, USER_ADDONS_DIR } from '../config.js';
import { authenticateToken, requireSession } from '../middleware.js';
import { validateProxyRules, type AddonProxyRule } from './proxy.js';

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
  /** 2 = strict opaque-origin iframe sandbox (required for all per-user installs); 1 = legacy admin-only module. */
  sandbox: 1 | 2;
  pwa?: AddonPwaConfig;
  entry: {
    client: string;
    server?: string;
  };
  /** Declarative outbound HTTP proxies enforced through GlassExpense's SSRF guard (replaces server/index.js). */
  proxies?: Record<string, AddonProxyRule>;
  permissions: string[];
}

export interface LoadedAddon {
  id: string;
  dir: string;
  source: 'runtime' | 'repo' | 'local' | 'user';
  scope: 'global' | 'user';
  ownerUserId?: string;
  installToken?: string | null;
  sourceRepo: string | null;
  enabled: boolean;
  manifest: AddonManifest;
  serverRouter?: Router;
  serverCodeBlocked?: boolean;
}

export interface AddonUpdateStatus {
  id: string;
  scope: 'global' | 'user';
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

export interface ManifestSecurityDiff {
  addedPermissions: string[];
  addedProxies: string[];
  addedServerCode: boolean;
  escalated: boolean;
}

export interface InspectedAddonArchive {
  manifest: AddonManifest;
  downloadUrl: string;
  sha256: string;
  inferredRepo: string | null;
  hasServerCode: boolean;
  securityDiff: ManifestSecurityDiff | null;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const REPO_RE = /^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/;
const TOKEN_RE = /^[a-f0-9]{24,64}$/i;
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

/** Computes privilege escalations between an existing manifest and a candidate update manifest. */
export function diffManifestSecurity(prev: AddonManifest | null | undefined, next: AddonManifest): ManifestSecurityDiff {
  const prevPerms = new Set(prev?.permissions ?? []);
  const addedPermissions = next.permissions.filter(p => !prevPerms.has(p));

  const prevProxies = prev?.proxies ?? {};
  const addedProxies: string[] = [];
  for (const [k, rule] of Object.entries(next.proxies ?? {})) {
    const old = prevProxies[k];
    if (!old || old.baseUrl !== rule.baseUrl || old.fallbackUrl !== rule.fallbackUrl || old.baseUrlEnv !== rule.baseUrlEnv) {
      addedProxies.push(k);
    }
  }
  const addedServerCode = Boolean(next.entry.server) && !prev?.entry?.server;
  const escalated = addedPermissions.length > 0 || addedProxies.length > 0 || addedServerCode;
  return { addedPermissions, addedProxies, addedServerCode, escalated };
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
  const proxies = validateProxyRules(raw.proxies);
  const sandbox: 1 | 2 = raw.sandbox === 2 || (!serverEntry && raw.sandbox !== 1 && Boolean(proxies)) ? 2 : 1;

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
    sandbox,
    pwa: raw.pwa && typeof raw.pwa === 'object' ? raw.pwa : undefined,
    entry: { client: clientEntry, ...(serverEntry ? { server: serverEntry } : {}) },
    ...(proxies ? { proxies } : {}),
    permissions,
  };
}

/**
 * Inspects a `.tar.gz` archive with `tar -tvzf` and rejects path traversal, absolute paths,
 * symlinks (`l`), hardlinks (`h`), device nodes (`c`/`b`), and FIFOs (`p`).
 */
export async function assertSafeTarArchive(archivePath: string): Promise<void> {
  const { stdout } = await execFileAsync('tar', ['-tvzf', archivePath]);
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new Error(`Unsafe archive entry type "${typeChar}" (symlinks/links/special files are forbidden): ${line}`);
    }
    if (line.includes(' -> ') || line.includes(' link to ')) {
      throw new Error(`Links inside addon archives are forbidden: ${line}`);
    }
    // Extract path field (after the 5th/6th whitespace column depending on BSD vs GNU tar)
    const parts = line.split(/\s+/);
    const entryPath = parts.slice(5).join(' ').replace(/^\.\//, '');
    // Also check raw `-tzf` exact paths below for spaces/edge cases
    if (entryPath.startsWith('/') || entryPath.split('/').includes('..')) {
      throw new Error(`Unsafe path in archive: ${entryPath}`);
    }
  }
  const { stdout: listing } = await execFileAsync('tar', ['-tzf', archivePath]);
  for (const line of listing.split('\n')) {
    const entry = line.trim();
    if (!entry) continue;
    if (entry.startsWith('/') || entry.split('/').includes('..')) {
      throw new Error(`Unsafe path in archive: ${entry}`);
    }
  }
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
      let serverCodeBlocked = false;
      if (enabled && manifest.entry.server) {
        if (!ADDON_ALLOW_SERVER_CODE) {
          serverCodeBlocked = true;
          console.warn(`[addons] Blocked legacy server entry for "${manifest.id}" (set ADDON_ALLOW_SERVER_CODE=true to allow admin server addons, or migrate to declarative proxies).`);
        } else {
          const serverEntryAbs = path.resolve(c.dir, manifest.entry.server);
          if (serverEntryAbs.startsWith(path.resolve(c.dir) + path.sep) && fs.existsSync(serverEntryAbs)) {
            try {
              const mod = await import(`${pathToFileURL(serverEntryAbs).href}?v=${Date.now()}`);
              const factory = mod.default || mod.createAddonRouter || mod.registerAddonRouter;
              if (typeof factory === 'function') {
                const r = express.Router();
                // Security: NEVER pass raw `db` handle to addon server code.
                await factory(r, { addonId: manifest.id, addonDir: c.dir });
                serverRouter = r;
              }
            } catch (err) {
              console.error(`[addons] Failed to load server entry for "${manifest.id}":`, err);
            }
          }
        }
      }

      loadedAddons.set(manifest.id, {
        id: manifest.id,
        dir: c.dir,
        source: c.source,
        scope: 'global',
        sourceRepo,
        enabled,
        manifest,
        serverRouter,
        serverCodeBlocked,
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

/** Loads a user-scoped custom addon row into a LoadedAddon descriptor. */
function rowToUserAddon(row: any): LoadedAddon | null {
  if (!row || !row.dir_path || !row.manifest_json) return null;
  try {
    const manifest = validateManifest(JSON.parse(row.manifest_json));
    if (manifest.entry.server) return null; // Per-user addons may never execute server code
    manifest.sandbox = 2;
    const token = typeof row.install_token === 'string' ? row.install_token : null;
    if (token) manifest.routePrefix = `/apps/u/${token}`;
    return {
      id: manifest.id,
      dir: row.dir_path,
      source: 'user',
      scope: 'user',
      ownerUserId: row.user_id,
      installToken: token,
      sourceRepo: row.source_repo ?? manifest.repository ?? null,
      enabled: Boolean(row.enabled),
      manifest,
    };
  } catch {
    return null;
  }
}

/** Lists all addons visible to `userId`: global admin-installed addons (with per-user enabled state) + this user's own installs. */
export function listAddonsForUser(userId: string): LoadedAddon[] {
  const userRows = db.prepare('SELECT * FROM user_addons WHERE user_id = ?').all(userId) as any[];
  const userRowById = new Map<string, any>(userRows.map(r => [r.addon_id, r]));
  const result: LoadedAddon[] = [];
  const seen = new Set<string>();

  for (const g of loadedAddons.values()) {
    // Global admin-disabled addons stay unavailable to users
    const override = userRowById.get(g.id);
    const effectiveEnabled = g.enabled && (override ? Boolean(override.enabled) : true);
    result.push({ ...g, enabled: effectiveEnabled });
    seen.add(g.id);
  }

  for (const row of userRows) {
    if (row.scope !== 'user' || seen.has(row.addon_id)) continue;
    const ua = rowToUserAddon(row);
    if (ua && fs.existsSync(ua.dir)) {
      result.push(ua);
      seen.add(ua.id);
    }
  }
  return result;
}

/** Resolves an addon for `userId` by either its `addonId` or its per-user `installToken`. */
export function resolveAddonForUser(userId: string, idOrToken: string): LoadedAddon | null {
  const list = listAddonsForUser(userId);
  return list.find(a => a.id === idOrToken || (a.installToken && a.installToken === idOrToken)) ?? null;
}

/** Resolves a per-user addon by its unguessable standalone PWA `installToken` (for manifest/HTML head rewriting). */
export function getAddonByInstallToken(token: string): LoadedAddon | null {
  if (!TOKEN_RE.test(token)) return null;
  const row = db.prepare("SELECT * FROM user_addons WHERE install_token = ? AND scope = 'user' AND enabled = 1").get(token) as any;
  if (!row) return null;
  const ua = rowToUserAddon(row);
  return ua && fs.existsSync(ua.dir) ? ua : null;
}

export function setUserAddonEnabled(userId: string, addonId: string, enabled: boolean): boolean {
  const existing = db.prepare('SELECT * FROM user_addons WHERE user_id = ? AND addon_id = ?').get(userId, addonId) as any;
  if (existing) {
    db.prepare('UPDATE user_addons SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND addon_id = ?')
      .run(enabled ? 1 : 0, userId, addonId);
    return true;
  }
  const globalAddon = loadedAddons.get(addonId);
  if (!globalAddon) return false;
  db.prepare(`
    INSERT INTO user_addons (user_id, addon_id, scope, enabled, updated_at)
    VALUES (?, ?, 'global', ?, CURRENT_TIMESTAMP)
  `).run(userId, addonId, enabled ? 1 : 0);
  return true;
}

/**
 * Mounts a single dynamic dispatcher at `/api/addons/:addonId` so newly installed or enabled runtime
 * addons immediately work without restarting Express. Declarative proxies are handled before this.
 */
export function mountAddonServerDispatcher(app: Express) {
  app.use('/api/addons/:addonId', authenticateToken, requireSession, (req: any, res, next) => {
    // Let declarative `/proxy/*` routes registered on the app handle proxy calls
    if (req.path.startsWith('/proxy/')) return next();
    const addon = loadedAddons.get(req.params.addonId);
    if (!addon || !addon.enabled || !addon.serverRouter) {
      return res.status(404).json({ error: 'Addon server API not available' });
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

/** Downloads, verifies, and extracts an archive into a temp dir. Caller must clean up `tmpDir`. */
async function downloadAndExtractArchive(sourceUrl: string, expectedSha256?: string): Promise<{
  tmpDir: string;
  addonRoot: string;
  manifest: AddonManifest;
  sha256: string;
  downloadUrl: string;
  inferredRepo: string | null;
}> {
  let trimmed = sourceUrl.trim();
  let shaToVerify = expectedSha256?.trim() || undefined;
  const inferredRepo = parseGitHubRepo(trimmed);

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
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (shaToVerify && actualSha !== shaToVerify.toLowerCase()) {
      throw new Error(`SHA-256 mismatch (expected ${shaToVerify}, got ${actualSha})`);
    }
    fs.writeFileSync(archivePath, buf);

    await assertSafeTarArchive(archivePath);
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);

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
    return { tmpDir, addonRoot, manifest, sha256: actualSha, downloadUrl: trimmed, inferredRepo };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

/** Downloads and validates an archive without installing so the UI can review permissions & proxy domains first. */
export async function inspectAddonArchive(
  sourceUrl: string,
  expectedSha256?: string,
  existingManifest?: AddonManifest | null,
): Promise<InspectedAddonArchive> {
  const { tmpDir, manifest, sha256, downloadUrl, inferredRepo } = await downloadAndExtractArchive(sourceUrl, expectedSha256);
  try {
    return {
      manifest,
      downloadUrl,
      sha256,
      inferredRepo,
      hasServerCode: Boolean(manifest.entry.server),
      securityDiff: existingManifest ? diffManifestSecurity(existingManifest, manifest) : null,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Admin-only global install into `DATA_DIR/addons/<id>/`.
 */
export async function installAddonFromArchive(
  sourceUrl: string,
  expectedSha256?: string,
): Promise<LoadedAddon> {
  const { tmpDir, addonRoot, manifest, inferredRepo } = await downloadAndExtractArchive(sourceUrl, expectedSha256);
  try {
    if (manifest.entry.server && !ADDON_ALLOW_SERVER_CODE) {
      throw new Error('This addon includes arbitrary Node.js server code (entry.server), which is disabled by default. Set ADDON_ALLOW_SERVER_CODE=true in .env or use a sandboxed v2 addon with declarative proxies.');
    }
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

/**
 * Per-user sandboxed install into `DATA_DIR/user-addons/<userId>/<id>/`.
 * Strictly rejects `entry.server` and enforces `sandbox: 2`.
 */
export async function installUserAddonFromArchive(
  userId: string,
  sourceUrl: string,
  expectedSha256?: string,
): Promise<LoadedAddon> {
  const { tmpDir, addonRoot, manifest, inferredRepo } = await downloadAndExtractArchive(sourceUrl, expectedSha256);
  try {
    if (manifest.entry.server) {
      throw new Error('Per-user addons cannot include server-side Node.js code (entry.server). Use a client-only or declarative-proxy sandboxed addon.');
    }
    manifest.sandbox = 2;

    const safeUserDir = path.join(USER_ADDONS_DIR, userId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    fs.mkdirSync(safeUserDir, { recursive: true, mode: 0o700 });
    const destDir = path.join(safeUserDir, manifest.id);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(addonRoot, destDir, { recursive: true });

    const existing = db.prepare("SELECT install_token FROM user_addons WHERE user_id = ? AND addon_id = ? AND scope = 'user'").get(userId, manifest.id) as any;
    const installToken = existing?.install_token || crypto.randomBytes(24).toString('hex');
    const repoToSave = manifest.repository ?? inferredRepo ?? null;
    manifest.routePrefix = `/apps/u/${installToken}`;

    db.prepare(`
      INSERT INTO user_addons (user_id, addon_id, scope, install_token, enabled, source_repo, manifest_json, approved_permissions_json, dir_path, updated_at)
      VALUES (?, ?, 'user', ?, 1, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id, addon_id) DO UPDATE SET
        scope = 'user',
        install_token = excluded.install_token,
        enabled = 1,
        source_repo = COALESCE(excluded.source_repo, user_addons.source_repo),
        manifest_json = excluded.manifest_json,
        approved_permissions_json = excluded.approved_permissions_json,
        dir_path = excluded.dir_path,
        updated_at = CURRENT_TIMESTAMP
    `).run(userId, manifest.id, installToken, repoToSave, JSON.stringify(manifest), JSON.stringify(manifest.permissions), destDir);

    const row = db.prepare('SELECT * FROM user_addons WHERE user_id = ? AND addon_id = ?').get(userId, manifest.id);
    const loaded = rowToUserAddon(row);
    if (!loaded) throw new Error('User addon installed but failed to load');
    return loaded;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function checkAddonUpdates(userId?: string): Promise<AddonUpdateStatus[]> {
  const addons = userId ? listAddonsForUser(userId) : Array.from(loadedAddons.values());
  const results: AddonUpdateStatus[] = [];
  for (const addon of addons) {
    const repo = addon.sourceRepo ?? addon.manifest.repository ?? null;
    if (!repo) {
      results.push({
        id: addon.id,
        scope: addon.scope,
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
        scope: addon.scope,
        repository: repo,
        currentVersion: addon.manifest.version,
        latestVersion: latest.latestVersion,
        hasUpdate,
        canAutoUpdate: (addon.source === 'runtime' || addon.source === 'user') && Boolean(latest.downloadUrl),
        releaseUrl: latest.releaseUrl,
        downloadUrl: latest.downloadUrl,
        sha256: latest.sha256,
        publishedAt: latest.publishedAt,
      });
    } catch (err: any) {
      results.push({
        id: addon.id,
        scope: addon.scope,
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

export async function updateRuntimeAddonFromRelease(
  id: string,
  opts: { approvedEscalation?: boolean; userId?: string; scope?: 'global' | 'user' } = {},
): Promise<{ addon?: LoadedAddon; requiresApproval?: boolean; inspection?: InspectedAddonArchive }> {
  const isUser = opts.scope === 'user' && Boolean(opts.userId);
  const addon = isUser ? resolveAddonForUser(opts.userId!, id) : loadedAddons.get(id);
  if (!addon || (isUser && addon.scope !== 'user')) throw new Error('Addon not found');
  if (!isUser && addon.source !== 'runtime') {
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

  // Always inspect first and block silent privilege escalations unless explicitly approved.
  const inspection = await inspectAddonArchive(latest.downloadUrl, latest.sha256 ?? undefined, addon.manifest);
  if (inspection.securityDiff?.escalated && !opts.approvedEscalation) {
    return { requiresApproval: true, inspection };
  }

  const updated = isUser
    ? await installUserAddonFromArchive(opts.userId!, latest.downloadUrl, inspection.sha256)
    : await installAddonFromArchive(latest.downloadUrl, inspection.sha256);
  return { addon: updated };
}

export async function uninstallRuntimeAddon(id: string): Promise<boolean> {
  const addon = loadedAddons.get(id);
  if (!addon || addon.source !== 'runtime') return false;
  fs.rmSync(addon.dir, { recursive: true, force: true });
  db.prepare('DELETE FROM installed_addons WHERE id = ?').run(id);
  db.prepare("DELETE FROM user_addons WHERE addon_id = ? AND scope = 'global'").run(id);
  await discoverAddons();
  return true;
}

export function uninstallUserAddon(userId: string, id: string): boolean {
  const row = db.prepare("SELECT dir_path FROM user_addons WHERE user_id = ? AND addon_id = ? AND scope = 'user'").get(userId, id) as any;
  if (!row) return false;
  if (row.dir_path && path.resolve(row.dir_path).startsWith(path.resolve(USER_ADDONS_DIR) + path.sep)) {
    fs.rmSync(row.dir_path, { recursive: true, force: true });
  }
  db.prepare("DELETE FROM user_addons WHERE user_id = ? AND addon_id = ? AND scope = 'user'").run(userId, id);
  return true;
}

const escapeHtmlAttr = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Rewrites `index.html` `<head>` metadata for `/apps/:addonId` (global) and `/apps/u/:token` (per-user)
 * requests so mobile browsers (especially iOS Safari) install each addon as its own standalone PWA.
 */
export function rewriteHtmlForAddon(html: string, reqPath: string): string {
  if (reqPath.endsWith('/manifest.webmanifest')) return html;

  let addon: LoadedAddon | null | undefined = null;
  let assetPrefix = '';
  let manifestHref = '';

  const userMatch = /^\/apps\/u\/([a-f0-9]{24,64})(?:\/.*)?$/i.exec(reqPath);
  if (userMatch) {
    addon = getAddonByInstallToken(userMatch[1]);
    if (addon) {
      assetPrefix = `/addons/u/${userMatch[1]}`;
      manifestHref = `/apps/u/${userMatch[1]}/manifest.webmanifest`;
    }
  } else {
    const match = /^\/apps\/([a-z0-9][a-z0-9_-]{0,31})(?:\/.*)?$/i.exec(reqPath);
    if (match) {
      addon = getLoadedAddon(match[1]);
      if (addon) {
        assetPrefix = `/addons/${addon.id}`;
        manifestHref = `/apps/${addon.id}/manifest.webmanifest`;
      }
    }
  }

  if (!addon || !addon.enabled) return html;

  const m = addon.manifest;
  const resolveIcon = (raw: string) =>
    raw.startsWith('/') ? raw : `${assetPrefix}/${raw.replace(/^\/+/, '')}`;

  const parsedIcons = (m.pwa?.icons ?? []).map((ic) => {
    if (typeof ic === 'string') {
      const src = resolveIcon(ic);
      return { src, sizes: src.includes('512') ? '512x512' : '192x192', type: src.endsWith('.svg') ? 'image/svg+xml' : 'image/png' };
    }
    const src = resolveIcon(ic.src);
    return { src, sizes: ic.sizes || '192x192', type: ic.type || (src.endsWith('.svg') ? 'image/svg+xml' : 'image/png') };
  });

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

  let out = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`)
    .replace(/<meta\s+name=["']description["'][^>]*>/i, `<meta name="description" content="${description}" />`)
    .replace(/<meta\s+name=["']theme-color["'][^>]*>/i, `<meta name="theme-color" content="${themeColor}" />`)
    .replace(/<meta\s+name=["']apple-mobile-web-app-title["'][^>]*>/i, `<meta name="apple-mobile-web-app-title" content="${shortName}" />`);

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
