import { ValidationError, assertSafeProxyUrl } from '../security.js';
import { ADDON_ALLOWED_LOCAL_HOSTS, ADDON_PROXY_ENV } from '../config.js';

export interface AddonProxyRule {
  /** Fixed public HTTPS base URL (e.g. "https://vpic.nhtsa.dot.gov/api"). */
  baseUrl?: string;
  /** Safe operator .env variable name (only allowlisted keys in ADDON_PROXY_ENV, e.g. "OSM_OSRM_URL"). */
  baseUrlEnv?: string;
  /** Public HTTPS fallback when baseUrlEnv is unset (e.g. "https://router.project-osrm.org"). */
  fallbackUrl?: string;
  /** Allowed HTTP methods (default ["GET"]). */
  methods: Array<'GET' | 'POST'>;
  /** Optional in-memory GET cache TTL in seconds (0..86400). */
  cacheTtlSec: number;
  /** Whether the client may pass an `x-ge-proxy-base` override URL (still SSRF-checked!). */
  allowCustomBaseUrl: boolean;
  /** Optional User-Agent header for services like OSM/Nominatim. */
  userAgent?: string;
}

const PROXY_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ALLOWED_ENV_KEYS = new Set(Object.keys(ADDON_PROXY_ENV));
const MAX_PROXIES = 15;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 500;

const responseCache = new Map<string, { at: number; ttlMs: number; status: number; contentType: string; body: Buffer }>();

/** Validates and normalizes `manifest.proxies` from `ge-addon.json`. */
export function validateProxyRules(raw: unknown): Record<string, AddonProxyRule> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest.proxies must be an object mapping proxy names to rules');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_PROXIES) throw new Error(`At most ${MAX_PROXIES} declarative proxies are allowed per addon`);

  const out: Record<string, AddonProxyRule> = {};
  for (const [name, val] of entries) {
    if (!PROXY_NAME_RE.test(name)) {
      throw new Error(`Invalid proxy name "${name}" (use lowercase letters, digits, - or _)`);
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`Proxy "${name}" must be an object`);
    }
    const r = val as Record<string, unknown>;
    const baseUrl = typeof r.baseUrl === 'string' && r.baseUrl.trim() ? r.baseUrl.trim().replace(/\/+$/, '') : undefined;
    const baseUrlEnv = typeof r.baseUrlEnv === 'string' && r.baseUrlEnv.trim() ? r.baseUrlEnv.trim() : undefined;
    const fallbackUrl = typeof r.fallbackUrl === 'string' && r.fallbackUrl.trim() ? r.fallbackUrl.trim().replace(/\/+$/, '') : undefined;

    if (baseUrlEnv && !ALLOWED_ENV_KEYS.has(baseUrlEnv)) {
      throw new Error(`Proxy "${name}" references disallowed baseUrlEnv "${baseUrlEnv}"`);
    }
    if (!baseUrl && !baseUrlEnv && !fallbackUrl) {
      throw new Error(`Proxy "${name}" requires baseUrl, baseUrlEnv, or fallbackUrl`);
    }
    for (const u of [baseUrl, fallbackUrl].filter(Boolean) as string[]) {
      if (!/^https?:\/\/[^\s@]+$/i.test(u)) {
        throw new Error(`Proxy "${name}" has invalid URL "${u}"`);
      }
    }

    const rawMethods = Array.isArray(r.methods) ? r.methods : ['GET'];
    const methods = Array.from(new Set(rawMethods.map(m => String(m).toUpperCase())))
      .filter((m): m is 'GET' | 'POST' => m === 'GET' || m === 'POST');
    if (methods.length === 0) methods.push('GET');

    const ttlRaw = Number(r.cacheTtlSec ?? 0);
    const cacheTtlSec = Number.isFinite(ttlRaw) ? Math.min(86_400, Math.max(0, Math.floor(ttlRaw))) : 0;
    const allowCustomBaseUrl = Boolean(r.allowCustomBaseUrl);
    const userAgent = typeof r.userAgent === 'string' && r.userAgent.trim() ? r.userAgent.trim().slice(0, 120) : undefined;

    out[name] = {
      ...(baseUrl ? { baseUrl } : {}),
      ...(baseUrlEnv ? { baseUrlEnv } : {}),
      ...(fallbackUrl ? { fallbackUrl } : {}),
      methods,
      cacheTtlSec,
      allowCustomBaseUrl,
      ...(userAgent ? { userAgent } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

export interface ProxyExecutionInput {
  addonId: string;
  proxyName: string;
  rule: AddonProxyRule;
  method: string;
  subpath: string;
  queryString?: string;
  body?: unknown;
  overrideBaseUrl?: string;
  /** Optional custom allowlist for testing; defaults to operator ADDON_ALLOWED_LOCAL_HOSTS. */
  allowedLocalHosts?: readonly string[];
  /** Optional env map for testing; defaults to ADDON_PROXY_ENV. */
  proxyEnv?: Record<string, string>;
}

export interface ProxyExecutionResult {
  status: number;
  contentType: string;
  body: Buffer;
  cached: boolean;
}

export async function executeAddonProxy(input: ProxyExecutionInput): Promise<ProxyExecutionResult> {
  const method = input.method.toUpperCase();
  if (!input.rule.methods.includes(method as 'GET' | 'POST')) {
    throw new ValidationError(`Method ${method} is not allowed for proxy "${input.proxyName}"`);
  }

  const envMap = input.proxyEnv ?? ADDON_PROXY_ENV;
  const allowLocal = input.allowedLocalHosts ?? ADDON_ALLOWED_LOCAL_HOSTS;

  // Resolve base URL strictly according to rule
  let candidateBase = '';
  if (input.overrideBaseUrl?.trim()) {
    if (!input.rule.allowCustomBaseUrl) {
      throw new ValidationError(`Custom base URL override is not allowed for proxy "${input.proxyName}"`);
    }
    candidateBase = input.overrideBaseUrl.trim();
  } else if (input.rule.baseUrlEnv && envMap[input.rule.baseUrlEnv]) {
    candidateBase = envMap[input.rule.baseUrlEnv];
  } else if (input.rule.baseUrl) {
    candidateBase = input.rule.baseUrl;
  } else if (input.rule.fallbackUrl) {
    candidateBase = input.rule.fallbackUrl;
  }
  if (!candidateBase) {
    throw new ValidationError(`Proxy "${input.proxyName}" is not configured (set ${input.rule.baseUrlEnv || 'baseUrl'})`);
  }

  const safeBase = await assertSafeProxyUrl(candidateBase, allowLocal);

  // Sanitize subpath to prevent path/origin override tricks
  const cleanSubpath = String(input.subpath || '').replace(/^\/+/, '');
  if (cleanSubpath.includes('..') || cleanSubpath.includes('\\') || /^[a-z]+:/i.test(cleanSubpath) || cleanSubpath.startsWith('//') || cleanSubpath.includes('@')) {
    throw new ValidationError('Invalid proxy subpath');
  }

  const qs = input.queryString ? (input.queryString.startsWith('?') ? input.queryString : `?${input.queryString}`) : '';
  const targetUrl = `${safeBase}${cleanSubpath ? `/${cleanSubpath}` : ''}${qs}`;

  // Double-check the final composed URL has the exact same origin as safeBase
  const baseOrigin = new URL(safeBase).origin;
  if (new URL(targetUrl).origin !== baseOrigin) {
    throw new ValidationError('Proxy target origin mismatch');
  }

  const cacheKey = method === 'GET' && input.rule.cacheTtlSec > 0 ? `${input.addonId}|${input.proxyName}|${targetUrl}` : '';
  if (cacheKey) {
    const hit = responseCache.get(cacheKey);
    if (hit && Date.now() - hit.at < hit.ttlMs) {
      return { status: hit.status, contentType: hit.contentType, body: hit.body, cached: true };
    }
  }

  const headers: Record<string, string> = {
    'User-Agent': input.rule.userAgent || `GlassExpense-Addon/${input.addonId}`,
    Accept: 'application/json, text/plain, */*',
  };
  let reqBody: string | undefined;
  if (method === 'POST' && input.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    reqBody = typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
  }

  const resp = await fetch(targetUrl, {
    method,
    headers,
    ...(reqBody !== undefined ? { body: reqBody } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.byteLength > MAX_RESPONSE_BYTES) {
    throw new ValidationError('Upstream proxy response exceeded 5 MB limit');
  }
  const contentType = resp.headers.get('content-type') || 'application/octet-stream';

  if (cacheKey && resp.ok) {
    if (responseCache.size >= MAX_CACHE_ENTRIES) responseCache.clear();
    responseCache.set(cacheKey, { at: Date.now(), ttlMs: input.rule.cacheTtlSec * 1000, status: resp.status, contentType, body: buf });
  }

  return { status: resp.status, contentType, body: buf, cached: false };
}
