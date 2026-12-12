import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import type { Server } from 'socket.io';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import db from '../db.js';
import { JWT_SECRET } from '../config.js';
import { ValidationError, str } from '../security.js';
import { isUuid } from '../middleware.js';
import { blindIndexHashServer, decryptEnvelopeServer, encryptEnvelopeServer, serverCryptoAvailable } from '../server-crypto.js';
import { createJob, emptyJob, openAgent, type Agent, type JobBlob } from '../agent-core.js';
import {
  findCustomerRowByContact, getCustomerServer, listSubjectsServer,
  subjectToIntakeVehicle, upsertCustomerServer, upsertSubjectServer,
} from '../crm-core.js';
import { sendPortalCodeEmail } from '../email.js';
import { normalizeEmail, normalizePhone, parseAddress } from '../../src/invoice/intake.ts';
import { calculateTotals } from '../../src/invoice/totals.ts';
import { summarizePayments } from '../../src/invoice/salestax.ts';
import { normalizeInvoice } from '../../src/invoice/normalize.ts';
import { defaultSettings, normalizeSettings } from '../../src/invoice/settings.ts';
import { renderPdf } from '../../src/invoice/render.ts';
import {
  SUBJECT_KINDS, toPublicCustomer, toPublicSubject,
  type PortalCapability, type SubjectKind,
} from '../../src/crm/types.ts';

/**
 * Standardized Customer Portal API (`/api/portal/v1/*`).
 *
 * Powers stateless booking websites (`futures-services`, `website-template`) and future customer mobile apps:
 *  - Auth: Email + Password signup/login + Passwordless 6-digit OTP / Magic Link + Guest-to-Account claiming
 *  - Level 1 (`portal:auth`, `portal:profile`, `portal:subjects`, `portal:bookings`): profile, saved Vehicles/Houses/Workplaces, 1-tap booking
 *  - Level 2 (`portal:job_status`, `portal:documents`): live customer-safe job stage + finalized Invoice / Paid Receipt PDF downloads
 *
 * Strict isolation: a Customer JWT can ONLY read/write its own customer record, its own subjects, and its own customer-safe bookings/receipts.
 * Business expenses, shop costs, privateNotes, tax data, AI research, and other customers' data are NEVER exposed.
 */

const PORTAL_AUD = 'ge-customer-portal';
const ACCESS_TOKEN_TTL_SEC = 15 * 60;         // 15 minutes
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
const CODE_TTL_MINUTES = 15;
const MAX_CODE_ATTEMPTS = 5;

const sha256Hex = (v: string) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');
const randomSixDigitCode = () => String(crypto.randomInt(100000, 1000000));
const randomRefreshToken = () => `gep_${crypto.randomBytes(32).toString('base64url')}`;

const portalAuthLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30 * Math.max(1, Number(process.env.RATE_LIMIT_MULTIPLIER) || 1),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req: any) => `portal-auth:${ipKeyGenerator(req.ip ?? '')}`,
  message: { error: 'Too many authentication attempts. Please try again in a few minutes.' },
});

const portalApiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120 * Math.max(1, Number(process.env.RATE_LIMIT_MULTIPLIER) || 1),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req: any) => `portal-api:${req.portal?.keyId ?? ipKeyGenerator(req.ip ?? '')}`,
  message: { error: 'Too many portal requests. Slow down.' },
});

interface PortalContext {
  keyId: string;
  ownerId: string;
  ownerUsername: string;
  agent: Agent;
  capabilities: Set<PortalCapability>;
  businessName: string;
}

interface CustomerSessionClaims {
  aud: string;
  sub: string;
  ownerId: string;
  keyId: string;
  tv: number;
}

function resolvePortalKey(req: any, res: any, next: any) {
  const rawHeader = (req.headers['x-portal-key'] || req.headers['x-api-key'] || '') as string;
  if (!rawHeader || typeof rawHeader !== 'string') {
    return res.status(401).json({ error: 'Missing x-portal-key header.' });
  }
  const publicHalf = rawHeader.trim().split('.')[0];
  if (!publicHalf || publicHalf.length > 256) {
    return res.status(401).json({ error: 'Invalid portal key.' });
  }
  const hash = sha256Hex(publicHalf);
  const rec = db.prepare(`
    SELECT ak.id, ak.user_id, ak.agent_scope, ak.agent_bundle, u.username
    FROM api_keys ak JOIN users u ON u.id = ak.user_id
    WHERE ak.key_hash = ?
  `).get(hash) as any;

  if (!rec || !rec.agent_bundle || !rec.agent_scope) {
    return res.status(403).json({ error: 'Invalid portal key or Customer Portal access is not enabled.' });
  }
  if (!serverCryptoAvailable()) {
    return res.status(503).json({ error: 'Customer Portal is not configured on this server (SERVER_WRAP_KEY).' });
  }
  try {
    const agent = openAgent(rec);
    const caps = new Set<PortalCapability>(agent.scope.portal_capabilities || []);
    if (caps.size === 0 || !agent.crmKey || !agent.crmIndexKey) {
      return res.status(403).json({ error: 'This API key does not have Customer Portal access enabled.' });
    }
    db.prepare('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').run(rec.id);
    req.portal = {
      keyId: rec.id,
      ownerId: rec.user_id,
      ownerUsername: rec.username,
      agent,
      capabilities: caps,
      businessName: agent.bundle.portal_config?.business_name || agent.bundle.portal_config?.shop?.name || rec.username,
    } satisfies PortalContext;
    next();
  } catch {
    return res.status(503).json({ error: 'Could not open this portal key bundle. Recreate the API key in GlassExpense.' });
  }
}

const requireCap = (cap: PortalCapability) => (req: any, res: any, next: any) => {
  const p = req.portal as PortalContext;
  if (!p?.capabilities.has(cap)) {
    return res.status(403).json({ error: `Portal capability "${cap}" is not enabled on this API key.` });
  }
  next();
};

function requireCustomerJwt(req: any, res: any, next: any) {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Customer sign-in required.' });
  try {
    const claims = jwt.verify(token, JWT_SECRET, { audience: PORTAL_AUD }) as CustomerSessionClaims;
    const p = req.portal as PortalContext;
    if (!claims?.sub || claims.ownerId !== p.ownerId) {
      return res.status(401).json({ error: 'Invalid customer session for this business.' });
    }
    const acct = db.prepare('SELECT customer_id, token_version, email_verified FROM customer_accounts WHERE customer_id = ? AND owner_id = ?').get(claims.sub, p.ownerId) as any;
    const cust = db.prepare('SELECT status FROM customers WHERE id = ? AND owner_id = ?').get(claims.sub, p.ownerId) as any;
    if (!acct || !cust || cust.status !== 'active' || Number(acct.token_version) !== Number(claims.tv)) {
      return res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
    }
    const full = getCustomerServer(p.ownerId, p.agent.crmKey!, claims.sub, true);
    if (!full || !full.portalEnabled) {
      return res.status(403).json({ error: 'Portal access is disabled for this customer.' });
    }
    req.customer = full;
    req.customerTokenVersion = Number(acct.token_version) || 0;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired customer token.' });
  }
}

function issueCustomerTokens(p: PortalContext, customerId: string, tokenVersion: number) {
  const accessToken = jwt.sign(
    { sub: customerId, ownerId: p.ownerId, keyId: p.keyId, tv: tokenVersion },
    JWT_SECRET,
    { audience: PORTAL_AUD, expiresIn: ACCESS_TOKEN_TTL_SEC },
  );
  const refreshToken = randomRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS).toISOString();
  db.prepare(`
    INSERT INTO customer_auth_tokens (id, customer_id, owner_id, token_hash, kind, expires_at)
    VALUES (?, ?, ?, ?, 'refresh', ?)
  `).run(crypto.randomUUID(), customerId, p.ownerId, sha256Hex(refreshToken), expiresAt);
  db.prepare('UPDATE customer_accounts SET last_login_at = CURRENT_TIMESTAMP WHERE customer_id = ?').run(customerId);
  return { access_token: accessToken, refresh_token: refreshToken, expires_in: ACCESS_TOKEN_TTL_SEC };
}

function createAuthCode(ownerId: string, customerId: string, kind: 'verify_email' | 'otp' | 'password_reset'): { code: string; expiresAt: string } {
  const code = randomSixDigitCode();
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000).toISOString();
  // Invalidate prior unused codes of the same kind for this customer
  db.prepare("UPDATE customer_auth_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND kind = ? AND consumed_at IS NULL").run(customerId, kind);
  db.prepare(`
    INSERT INTO customer_auth_tokens (id, customer_id, owner_id, token_hash, kind, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(crypto.randomUUID(), customerId, ownerId, sha256Hex(`${kind}|${customerId}|${code}`), kind, expiresAt);
  return { code, expiresAt };
}

function verifyAndConsumeCode(ownerId: string, customerId: string, kind: 'verify_email' | 'otp' | 'password_reset', code: string): boolean {
  const cleanCode = String(code || '').trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const active = db.prepare(`
    SELECT id, token_hash, attempts, expires_at
    FROM customer_auth_tokens
    WHERE customer_id = ? AND owner_id = ? AND kind = ? AND consumed_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `).get(customerId, ownerId, kind) as any;
  if (!active) return false;
  if (Date.parse(active.expires_at) < Date.now() || Number(active.attempts) >= MAX_CODE_ATTEMPTS) return false;
  const expected = sha256Hex(`${kind}|${customerId}|${cleanCode}`);
  const ok = crypto.timingSafeEqual(Buffer.from(active.token_hash, 'utf8'), Buffer.from(expected, 'utf8'));
  if (!ok) {
    db.prepare('UPDATE customer_auth_tokens SET attempts = attempts + 1 WHERE id = ?').run(active.id);
    return false;
  }
  db.prepare('UPDATE customer_auth_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE id = ?').run(active.id);
  return true;
}

function isDocumentCustomerShareable(inv: any): boolean {
  if (!inv?.meta) return false;
  if (inv.meta.docType === 'invoice') return true;
  if (inv.meta.status === 'Paid') return true;
  if (inv.ge && inv.ge.sharedWithCustomer === true) return true;
  return false;
}

export function registerPortalRoutes(app: Express, io: Server) {
  const base = '/api/portal/v1';
  const portalGuard = [portalApiLimiter, resolvePortalKey];

  // ── Public Portal Config (safe business metadata, granted capabilities, subject schemas, booked dates) ─
  app.get(`${base}/config`, ...portalGuard, (req: any, res) => {
    const p = req.portal as PortalContext;
    const cfg = p.agent.bundle.portal_config;
    const bookedDates = (db.prepare(`
      SELECT id, start_date, end_date
      FROM jobs
      WHERE created_by = ? AND is_archived = 0 AND start_date IS NOT NULL
      ORDER BY start_date ASC
    `).all(p.ownerId) as any[]).map(r => ({ id: r.id, start_date: r.start_date, end_date: r.end_date }));

    res.json({
      business_name: p.businessName,
      shop: cfg?.shop ? { name: cfg.shop.name, address: cfg.shop.address, phone: cfg.shop.phone, email: cfg.shop.email } : { name: p.businessName },
      portal_level: p.agent.scope.portal_level ?? 'none',
      capabilities: Array.from(p.capabilities),
      auto_save_customers: Boolean(p.agent.scope.auto_save_customers),
      schemas: (cfg?.detail_sets || []).filter(ds => ds.portalVisible !== false),
      booked_dates: bookedDates,
    });
  });

  // ── Auth: Email + Password Signup (with safe Guest-to-Account Claiming) ───
  app.post(`${base}/auth/signup`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), async (req: any, res) => {
    try {
      const p = req.portal as PortalContext;
      const b = req.body ?? {};
      const email = normalizeEmail(b.email);
      if (!email) throw new ValidationError('A valid email address is required.');
      const password = typeof b.password === 'string' ? b.password : '';
      if (password.length < 8 || password.length > 128) throw new ValidationError('Password must be between 8 and 128 characters.');
      const displayName = str(b.displayName ?? b.name, 'displayName', { max: 200 }) || email.split('@')[0];
      const phone = normalizePhone(b.phone);
      const delivery = b.delivery === 'caller' ? 'caller' : 'ge_smtp';

      const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
      const existingAcct = db.prepare('SELECT customer_id, email_verified FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;

      // Anti-enumeration: if an active verified account already exists, do NOT overwrite its password or leak details.
      if (existingAcct?.email_verified) {
        return res.json({
          success: true,
          verification_required: true,
          message: 'Check your email for a verification code to finish setting up your account.',
        });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      let customerId: string;

      if (existingAcct) {
        customerId = existingAcct.customer_id;
        db.prepare('UPDATE customer_accounts SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ?').run(passwordHash, customerId);
      } else {
        // Check if a guest Customer record already exists (e.g. from a prior booking) so we can claim it upon verification!
        const guestRow = findCustomerRowByContact(p.ownerId, p.agent.crmIndexKey!, { email });
        if (guestRow) {
          customerId = guestRow.id;
        } else {
          const parsedAddr = b.address ? parseAddress(String(b.address).slice(0, 400)) : null;
          const created = upsertCustomerServer(p.ownerId, p.agent.crmKey!, p.agent.crmIndexKey!, {
            displayName,
            email,
            phone,
            addresses: parsedAddr
              ? [{ id: 'addr-1', label: 'Primary', raw: parsedAddr.raw, street: parsedAddr.street, city: parsedAddr.city, region: parsedAddr.region, postal: parsedAddr.postal, isDefault: true }]
              : [],
            portalEnabled: true,
          });
          customerId = created.id;
          // Save any optional initial subjects supplied during signup
          if (Array.isArray(b.subjects)) {
            for (const s of b.subjects.slice(0, 10)) {
              if (s && typeof s === 'object') {
                upsertSubjectServer(p.ownerId, p.agent.crmKey!, customerId, s);
              }
            }
          }
        }
        db.prepare(`
          INSERT INTO customer_accounts (customer_id, owner_id, email_hash, password_hash, email_verified)
          VALUES (?, ?, ?, ?, 0)
        `).run(customerId, p.ownerId, emailHash, passwordHash);
      }

      const { code, expiresAt } = createAuthCode(p.ownerId, customerId, 'verify_email');
      if (delivery === 'ge_smtp') {
        await sendPortalCodeEmail({ toEmail: email, businessName: p.businessName, code, purpose: 'verify_email', expiresMinutes: CODE_TTL_MINUTES });
        return res.status(201).json({
          success: true,
          verification_required: true,
          message: 'Check your email for a 6-digit verification code.',
        });
      }
      return res.status(201).json({
        success: true,
        verification_required: true,
        delivery: 'caller',
        code,
        expires_at: expiresAt,
      });
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // ── Auth: Verify Email (completes signup & any guest-record claim) ────────
  app.post(`${base}/auth/verify-email`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || '');
    if (!email) return res.status(400).json({ error: 'Valid email and 6-digit code are required.' });
    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    const acct = db.prepare('SELECT customer_id, token_version FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;
    if (!acct || !verifyAndConsumeCode(p.ownerId, acct.customer_id, 'verify_email', code)) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }
    db.prepare('UPDATE customer_accounts SET email_verified = 1, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ?').run(acct.customer_id);
    const tokens = issueCustomerTokens(p, acct.customer_id, Number(acct.token_version) || 0);
    const cust = getCustomerServer(p.ownerId, p.agent.crmKey!, acct.customer_id, true)!;
    res.json({
      ...tokens,
      customer: toPublicCustomer(cust),
      subjects: (cust.subjects || []).map(toPublicSubject),
    });
  });

  // ── Auth: Email + Password Login ──────────────────────────────────────────
  app.post(`${base}/auth/login`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), async (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string'
      ? req.body.password
      : typeof req.body?.newPassword === 'string'
        ? req.body.newPassword
        : '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });

    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    const acct = db.prepare('SELECT customer_id, password_hash, email_verified, token_version FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;
    if (!acct?.password_hash) return res.status(401).json({ error: 'Invalid email or password.' });
    const ok = await bcrypt.compare(password, acct.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid email or password.' });
    if (!acct.email_verified) return res.status(403).json({ error: 'Please verify your email address before signing in.', verification_required: true });

    const cust = getCustomerServer(p.ownerId, p.agent.crmKey!, acct.customer_id, true);
    if (!cust || cust.status !== 'active' || !cust.portalEnabled) {
      return res.status(403).json({ error: 'Portal access is disabled for this account.' });
    }
    const tokens = issueCustomerTokens(p, acct.customer_id, Number(acct.token_version) || 0);
    res.json({
      ...tokens,
      customer: toPublicCustomer(cust),
      subjects: (cust.subjects || []).map(toPublicSubject),
    });
  });

  // ── Auth: Passwordless 6-Digit OTP / Magic Link Request ───────────────────
  app.post(`${base}/auth/otp/request`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), async (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'A valid email address is required.' });
    const delivery = req.body?.delivery === 'caller' ? 'caller' : 'ge_smtp';
    const allowCreate = req.body?.create_if_missing !== false;

    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    let customerId: string | null = null;
    const acct = db.prepare('SELECT customer_id FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;
    if (acct) {
      customerId = acct.customer_id;
    } else {
      const existingRow = findCustomerRowByContact(p.ownerId, p.agent.crmIndexKey!, { email });
      if (existingRow) {
        customerId = existingRow.id;
      } else if (allowCreate) {
        const displayName = str(req.body?.displayName ?? req.body?.name, 'displayName', { max: 200 }) || email.split('@')[0];
        const created = upsertCustomerServer(p.ownerId, p.agent.crmKey!, p.agent.crmIndexKey!, { displayName, email, portalEnabled: true });
        customerId = created.id;
      }
    }

    if (!customerId) {
      return res.json({ success: true, message: 'If an account matches that email, a sign-in code has been sent.' });
    }
    const { code, expiresAt } = createAuthCode(p.ownerId, customerId, 'otp');
    if (delivery === 'ge_smtp') {
      await sendPortalCodeEmail({ toEmail: email, businessName: p.businessName, code, purpose: 'otp', expiresMinutes: CODE_TTL_MINUTES });
      return res.json({ success: true, message: 'Check your email for a 6-digit sign-in code.' });
    }
    return res.json({ success: true, delivery: 'caller', code, expires_at: expiresAt });
  });

  // ── Auth: Passwordless OTP Verify ─────────────────────────────────────────
  app.post(`${base}/auth/otp/verify`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || '');
    if (!email) return res.status(400).json({ error: 'Email and 6-digit code are required.' });
    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    const custRow = findCustomerRowByContact(p.ownerId, p.agent.crmIndexKey!, { email });
    if (!custRow || !verifyAndConsumeCode(p.ownerId, custRow.id, 'otp', code)) {
      return res.status(400).json({ error: 'Invalid or expired sign-in code.' });
    }
    const existingAcct = db.prepare('SELECT token_version FROM customer_accounts WHERE customer_id = ?').get(custRow.id) as any;
    let tv = 0;
    if (!existingAcct) {
      db.prepare('INSERT INTO customer_accounts (customer_id, owner_id, email_hash, email_verified) VALUES (?, ?, ?, 1)').run(custRow.id, p.ownerId, emailHash);
    } else {
      tv = Number(existingAcct.token_version) || 0;
      db.prepare('UPDATE customer_accounts SET email_verified = 1, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ?').run(custRow.id);
    }
    const cust = getCustomerServer(p.ownerId, p.agent.crmKey!, custRow.id, true);
    if (!cust || cust.status !== 'active' || !cust.portalEnabled) {
      return res.status(403).json({ error: 'Portal access is disabled for this account.' });
    }
    const tokens = issueCustomerTokens(p, custRow.id, tv);
    res.json({
      ...tokens,
      customer: toPublicCustomer(cust),
      subjects: (cust.subjects || []).map(toPublicSubject),
    });
  });

  // ── Auth: Password Forgot & Reset ─────────────────────────────────────────
  app.post(`${base}/auth/password/forgot`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), async (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'A valid email address is required.' });
    const delivery = req.body?.delivery === 'caller' ? 'caller' : 'ge_smtp';
    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    const acct = db.prepare('SELECT customer_id FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;
    if (!acct) {
      return res.json({ success: true, message: 'If an account matches that email, a reset code has been sent.' });
    }
    const { code, expiresAt } = createAuthCode(p.ownerId, acct.customer_id, 'password_reset');
    if (delivery === 'ge_smtp') {
      await sendPortalCodeEmail({ toEmail: email, businessName: p.businessName, code, purpose: 'password_reset', expiresMinutes: CODE_TTL_MINUTES });
      return res.json({ success: true, message: 'If an account matches that email, a reset code has been sent.' });
    }
    return res.json({ success: true, delivery: 'caller', code, expires_at: expiresAt });
  });

  app.post(`${base}/auth/password/reset`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), async (req: any, res) => {
    const p = req.portal as PortalContext;
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || '');
    const password = typeof req.body?.password === 'string'
      ? req.body.password
      : typeof req.body?.newPassword === 'string'
        ? req.body.newPassword
        : '';
    if (!email || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Valid email, 6-digit code, and password (8-128 chars) are required.' });
    }
    const emailHash = blindIndexHashServer(p.agent.crmIndexKey!, email);
    const acct = db.prepare('SELECT customer_id FROM customer_accounts WHERE owner_id = ? AND email_hash = ?').get(p.ownerId, emailHash) as any;
    if (!acct || !verifyAndConsumeCode(p.ownerId, acct.customer_id, 'password_reset', code)) {
      return res.status(400).json({ error: 'Invalid or expired reset code.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    db.transaction(() => {
      db.prepare('UPDATE customer_accounts SET password_hash = ?, email_verified = 1, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP WHERE customer_id = ?')
        .run(passwordHash, acct.customer_id);
      db.prepare("UPDATE customer_auth_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE customer_id = ? AND kind = 'refresh' AND consumed_at IS NULL")
        .run(acct.customer_id);
    })();
    res.json({ success: true });
  });

  // ── Auth: Refresh & Logout ────────────────────────────────────────────────
  app.post(`${base}/auth/refresh`, portalAuthLimiter, resolvePortalKey, requireCap('portal:auth'), (req: any, res) => {
    const p = req.portal as PortalContext;
    const rawRefresh = String(req.body?.refresh_token || '');
    if (!rawRefresh) return res.status(400).json({ error: 'refresh_token is required.' });
    const row = db.prepare(`
      SELECT id, customer_id, expires_at, consumed_at
      FROM customer_auth_tokens
      WHERE owner_id = ? AND kind = 'refresh' AND token_hash = ?
    `).get(p.ownerId, sha256Hex(rawRefresh)) as any;
    if (!row || row.consumed_at || Date.parse(row.expires_at) < Date.now()) {
      return res.status(401).json({ error: 'Invalid or expired refresh token.' });
    }
    const acct = db.prepare('SELECT token_version FROM customer_accounts WHERE customer_id = ?').get(row.customer_id) as any;
    if (!acct) return res.status(401).json({ error: 'Account not found.' });
    db.prepare('UPDATE customer_auth_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
    const tokens = issueCustomerTokens(p, row.customer_id, Number(acct.token_version) || 0);
    res.json(tokens);
  });

  app.post(`${base}/auth/logout`, ...portalGuard, requireCap('portal:auth'), (req: any, res) => {
    const p = req.portal as PortalContext;
    const rawRefresh = String(req.body?.refresh_token || '');
    if (rawRefresh) {
      db.prepare("UPDATE customer_auth_tokens SET consumed_at = CURRENT_TIMESTAMP WHERE owner_id = ? AND kind = 'refresh' AND token_hash = ?")
        .run(p.ownerId, sha256Hex(rawRefresh));
    }
    res.json({ success: true });
  });

  // ── Level 1: Customer Profile ─────────────────────────────────────────────
  app.get(`${base}/me`, ...portalGuard, requireCap('portal:profile'), requireCustomerJwt, (req: any, res) => {
    const cust = req.customer;
    res.json({
      customer: toPublicCustomer(cust),
      subjects: (cust.subjects || []).map(toPublicSubject),
      capabilities: Array.from((req.portal as PortalContext).capabilities),
    });
  });

  app.patch(`${base}/me`, ...portalGuard, requireCap('portal:profile'), requireCustomerJwt, (req: any, res) => {
    const p = req.portal as PortalContext;
    const cust = req.customer;
    const b = req.body ?? {};
    // Customers can NEVER overwrite their own `privateNotes`, `tags`, `portalEnabled`, or `email` without verification
    const updated = upsertCustomerServer(p.ownerId, p.agent.crmKey!, p.agent.crmIndexKey!, {
      id: cust.id,
      ...(b.displayName !== undefined ? { displayName: b.displayName } : {}),
      ...(b.phone !== undefined ? { phone: b.phone } : {}),
      ...(b.company !== undefined ? { company: b.company } : {}),
      ...(Array.isArray(b.addresses) ? { addresses: b.addresses } : {}),
      ...(b.preferences !== undefined ? { preferences: b.preferences } : {}),
      ...(b.fields !== undefined ? { fields: b.fields } : {}),
    });
    res.json({ customer: toPublicCustomer(updated) });
  });

  // ── Level 1: Saved Subjects (Vehicles, Houses, Workplaces, Equipment...) ──
  app.get(`${base}/subjects`, ...portalGuard, requireCap('portal:subjects'), requireCustomerJwt, (req: any, res) => {
    const p = req.portal as PortalContext;
    const kind = (SUBJECT_KINDS as readonly string[]).includes(String(req.query.kind)) ? (req.query.kind as SubjectKind) : undefined;
    const list = listSubjectsServer(p.ownerId, p.agent.crmKey!, req.customer.id, { kind });
    res.json(list.map(toPublicSubject));
  });

  app.post(`${base}/subjects`, ...portalGuard, requireCap('portal:subjects'), requireCustomerJwt, (req: any, res) => {
    const p = req.portal as PortalContext;
    const b = req.body ?? {};
    const saved = upsertSubjectServer(p.ownerId, p.agent.crmKey!, req.customer.id, {
      kind: b.kind,
      schemaKey: b.schemaKey,
      label: b.label,
      addressId: b.addressId,
      fields: b.fields,
      notes: b.notes,
      // privateNotes intentionally ignored from portal callers
    });
    res.status(201).json(toPublicSubject(saved));
  });

  app.patch(`${base}/subjects/:id`, ...portalGuard, requireCap('portal:subjects'), requireCustomerJwt, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid subject id.' });
    const p = req.portal as PortalContext;
    const existing = listSubjectsServer(p.ownerId, p.agent.crmKey!, req.customer.id, { includeArchived: true }).find(s => s.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Saved item not found.' });
    const b = req.body ?? {};
    const saved = upsertSubjectServer(p.ownerId, p.agent.crmKey!, req.customer.id, {
      id: existing.id,
      ...(b.kind !== undefined ? { kind: b.kind } : {}),
      ...(b.schemaKey !== undefined ? { schemaKey: b.schemaKey } : {}),
      ...(b.label !== undefined ? { label: b.label } : {}),
      ...(b.addressId !== undefined ? { addressId: b.addressId } : {}),
      ...(b.fields !== undefined ? { fields: b.fields } : {}),
      ...(b.notes !== undefined ? { notes: b.notes } : {}),
      ...(b.archived !== undefined ? { archived: Boolean(b.archived) } : {}),
    });
    res.json(toPublicSubject(saved));
  });

  app.delete(`${base}/subjects/:id`, ...portalGuard, requireCap('portal:subjects'), requireCustomerJwt, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid subject id.' });
    const p = req.portal as PortalContext;
    const existing = listSubjectsServer(p.ownerId, p.agent.crmKey!, req.customer.id, { includeArchived: true }).find(s => s.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Saved item not found.' });
    // Soft-archive so historical job links remain intact
    upsertSubjectServer(p.ownerId, p.agent.crmKey!, req.customer.id, { id: existing.id, archived: true });
    res.json({ success: true });
  });

  // ── Level 1: 1-Tap Repeat Booking Using Saved Subjects ────────────────────
  app.post(`${base}/bookings`, ...portalGuard, requireCap('portal:bookings'), requireCustomerJwt, (req: any, res) => {
    try {
      const p = req.portal as PortalContext;
      const cust = req.customer;
      const b = req.body ?? {};

      const allSubjects = listSubjectsServer(p.ownerId, p.agent.crmKey!, cust.id);
      const requestedIds: string[] = Array.isArray(b.subject_ids)
        ? b.subject_ids.map(String).filter(isUuid).slice(0, 20)
        : [];
      const selectedSubjects = requestedIds.length > 0
        ? requestedIds.map(id => allSubjects.find(s => s.id === id)).filter((s): s is NonNullable<typeof s> => Boolean(s))
        : [];

      const chosenAddress = b.address_id
        ? cust.addresses.find((a: any) => a.id === b.address_id)
        : cust.addresses.find((a: any) => a.isDefault) || cust.addresses[0];
      const clientAddress = typeof b.address === 'string' && b.address.trim()
        ? b.address.trim().slice(0, 400)
        : (chosenAddress?.raw || '');

      const primary = selectedSubjects[0];
      const mergedFields: Record<string, string> = { ...(cust.fields || {}) };
      if (primary) {
        for (const [k, v] of Object.entries(primary.fields || {})) mergedFields[k] = v;
      }

      const services: string[] = Array.isArray(b.services) ? b.services.map(String).slice(0, 20) : [];
      const defaultTitle = [
        cust.displayName,
        primary?.label ? `— ${primary.label}` : '',
        services[0] ? `(${services[0]})` : '',
      ].filter(Boolean).join(' ').slice(0, 180) || 'Service Booking';

      const jobBody: Record<string, any> = {
        title: typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 200) : defaultTitle,
        mode: 'budget',
        client_name: cust.displayName,
        client_email: cust.email || undefined,
        client_phone: cust.phone || undefined,
        client_address: clientAddress || undefined,
        fields: mergedFields,
        ...(primary?.kind === 'vehicle' ? {
          vehicle: {
            ...(primary.fields.year ? { year: Number(primary.fields.year) || undefined } : {}),
            ...(primary.fields.make ? { make: primary.fields.make } : {}),
            ...(primary.fields.model ? { model: primary.fields.model } : {}),
            ...(primary.fields.engine ? { engine: primary.fields.engine } : {}),
            ...(primary.fields.vin ? { vin: primary.fields.vin } : {}),
          },
        } : {}),
        services,
        parts_policy: b.parts_policy || cust.preferences?.partsPolicy || 'unknown',
        symptoms: typeof b.symptoms === 'string' ? b.symptoms : undefined,
        preferred: b.preferred,
        quote: b.quote,
        external_ref: b.external_ref || crypto.randomUUID(),
        customer_id: cust.id,
        subject_ids: selectedSubjects.map(s => s.id),
      };

      const outcome = createJob(p.agent, p.ownerId, jobBody, io);
      if (outcome.status >= 400) return res.status(outcome.status).json(outcome.body);

      // If multiple vehicle subjects were selected on the booking, persist `intake.vehicles[]` on the newly created job!
      const jobId = outcome.body.id;
      const jobKey = p.agent.jobKeys.get(jobId);
      if (jobKey && selectedSubjects.length > 1 && selectedSubjects.some(s => s.kind === 'vehicle')) {
        const jobRow = db.prepare('SELECT enc FROM jobs WHERE id = ?').get(jobId) as any;
        if (jobRow?.enc) {
          const blob = { ...emptyJob(), ...decryptEnvelopeServer<JobBlob>(jobKey, jobRow.enc, `job|${jobId}`) };
          if (blob.intake) {
            blob.intake.vehicles = selectedSubjects.map(subjectToIntakeVehicle);
            const updatedEnc = encryptEnvelopeServer(jobKey, blob, `job|${jobId}`);
            db.prepare('UPDATE jobs SET enc = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(updatedEnc, jobId);
          }
        }
      }

      // Return ONLY customer-safe booking confirmation (never internal financial totals)
      return res.status(outcome.status).json({
        id: outcome.body.id,
        title: outcome.body.title,
        start_date: outcome.body.start_date,
        end_date: outcome.body.end_date,
        services,
        subjects: selectedSubjects.map(toPublicSubject),
        duplicate: Boolean(outcome.body.duplicate),
      });
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // ── Level 1 (+ Level 2 Job Stage & Documents): Customer Booking History ───
  app.get(`${base}/bookings`, ...portalGuard, requireCap('portal:bookings'), requireCustomerJwt, (req: any, res) => {
    const p = req.portal as PortalContext;
    const cust = req.customer;
    const subjectById = new Map((cust.subjects || []).map((s: any) => [s.id, toPublicSubject(s)]));
    const includeStage = p.capabilities.has('portal:job_status');
    const includeDocs = p.capabilities.has('portal:documents');

    const rows = db.prepare(`
      SELECT j.id, j.start_date, j.end_date, j.is_archived, j.enc, j.created_at, j.updated_at,
             (SELECT GROUP_CONCAT(js.subject_id) FROM job_subjects js WHERE js.job_id = j.id) AS subject_ids_csv
      FROM jobs j
      WHERE j.customer_id = ? AND j.created_by = ?
      ORDER BY COALESCE(j.start_date, j.created_at) DESC
      LIMIT 100
    `).all(cust.id, p.ownerId) as any[];

    const out: any[] = [];
    for (const r of rows) {
      const jobKey = p.agent.jobKeys.get(r.id);
      if (!jobKey || !r.enc) continue;
      let blob: JobBlob;
      try { blob = { ...emptyJob(), ...decryptEnvelopeServer<JobBlob>(jobKey, r.enc, `job|${r.id}`) }; }
      catch { continue; }

      const subjectIds = r.subject_ids_csv ? String(r.subject_ids_csv).split(',').filter(Boolean) : [];
      const subjects = subjectIds.map(id => subjectById.get(id)).filter(Boolean);

      let stage: string | undefined;
      if (includeStage) {
        const statusRow = db.prepare(`
          SELECT id, app_id, enc FROM app_records
          WHERE scope_type = 'job' AND scope_id = ? AND record_type = 'job_status'
          ORDER BY updated_at DESC LIMIT 1
        `).get(r.id) as any;
        if (statusRow?.enc) {
          try {
            const st = decryptEnvelopeServer<{ stage?: string }>(jobKey, statusRow.enc, `app-record|${statusRow.app_id}|job|${r.id}|${statusRow.id}`);
            if (typeof st?.stage === 'string') stage = st.stage;
          } catch { /* ignore */ }
        }
      }

      let documents: any[] | undefined;
      if (includeDocs) {
        const invRows = db.prepare('SELECT id, enc, updated_at FROM invoices WHERE job_id = ? ORDER BY updated_at DESC').all(r.id) as any[];
        documents = [];
        for (const ir of invRows) {
          try {
            const decrypted = decryptEnvelopeServer<{ invoice?: unknown }>(jobKey, ir.enc, `invoice|${r.id}|${ir.id}`);
            const inv = normalizeInvoice(decrypted?.invoice ?? decrypted, { keepGe: true });
            if (!isDocumentCustomerShareable(inv)) continue;
            const totals = calculateTotals(inv);
            const sum = summarizePayments(inv, totals);
            documents.push({
              id: ir.id,
              doc_type: inv.meta.docType,
              status: inv.meta.status,
              invoice_number: inv.meta.invoiceNumber,
              date: inv.meta.date,
              grand_total: totals.grandTotal,
              paid: sum.paid,
              balance: sum.balance,
              pdf_url: `${base}/documents/${ir.id}/pdf`,
            });
          } catch { /* skip */ }
        }
      }

      out.push({
        id: r.id,
        title: blob.title,
        start_date: r.start_date,
        end_date: r.end_date,
        services: blob.intake?.services || [],
        subjects,
        ...(includeStage ? { stage: stage || 'scheduled' } : {}),
        ...(includeDocs ? { documents: documents || [] } : {}),
        created_at: r.created_at,
      });
    }
    res.json(out);
  });

  // ── Level 2: Download Finalized Invoice / Paid Receipt PDF ────────────────
  app.get(`${base}/documents/:invoiceId/pdf`, ...portalGuard, requireCap('portal:documents'), requireCustomerJwt, (req: any, res) => {
    const invoiceId = req.params.invoiceId;
    if (!isUuid(invoiceId)) return res.status(400).json({ error: 'Invalid document id.' });
    const p = req.portal as PortalContext;
    const cust = req.customer;

    const row = db.prepare(`
      SELECT i.id, i.job_id, i.enc, j.customer_id, j.created_by
      FROM invoices i JOIN jobs j ON j.id = i.job_id
      WHERE i.id = ?
    `).get(invoiceId) as any;
    if (!row || row.created_by !== p.ownerId || row.customer_id !== cust.id) {
      return res.status(404).json({ error: 'Document not found.' });
    }
    const jobKey = p.agent.jobKeys.get(row.job_id);
    if (!jobKey) return res.status(404).json({ error: 'Document not available.' });

    try {
      const decrypted = decryptEnvelopeServer<{ invoice?: unknown }>(jobKey, row.enc, `invoice|${row.job_id}|${row.id}`);
      const inv = normalizeInvoice(decrypted?.invoice ?? decrypted, { keepGe: true });
      if (!isDocumentCustomerShareable(inv)) {
        return res.status(403).json({ error: 'This draft document has not been shared with the customer yet.' });
      }
      const cfg = p.agent.bundle.portal_config;
      const settings = normalizeSettings({
        ...defaultSettings(),
        ...(cfg?.shop ? { shop: cfg.shop } : {}),
        ...(cfg?.payment_labels
          ? { payments: Object.fromEntries(Object.entries(cfg.payment_labels).map(([k, label]) => [k, { enabled: false, label, handle: '', note: '' }])) }
          : {}),
      });
      const { bytes, filename } = renderPdf(inv, settings);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(Buffer.from(bytes));
    } catch {
      res.status(500).json({ error: 'Could not render document PDF.' });
    }
  });
}
