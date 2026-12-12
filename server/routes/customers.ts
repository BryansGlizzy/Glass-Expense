import type { Express } from 'express';
import db from '../db.js';
import { ValidationError } from '../security.js';
import { authenticateToken, requireSession, getJobAccess, envelope, isUuid } from '../middleware.js';
import { SUBJECT_KINDS } from '../../src/crm/types.ts';

const HEX64_RE = /^[0-9a-f]{64}$/;
const STATUS_ALLOWED = new Set(['active', 'archived', 'blocked']);

/**
 * Checks whether `userId` owns `customerId` OR has active access to at least one job linked to `customerId`.
 * Returns `{ role: 'owner', ownerId } | { role: 'job_shared', ownerId, jobId, wrappedCustomerKey } | null`.
 */
function resolveCustomerAccess(customerId: string, userId: string): {
  role: 'owner' | 'job_shared';
  ownerId: string;
  jobId?: string;
  wrappedCustomerKey?: string;
} | null {
  const cust = db.prepare('SELECT id, owner_id FROM customers WHERE id = ?').get(customerId) as any;
  if (!cust) return null;
  if (cust.owner_id === userId) return { role: 'owner', ownerId: cust.owner_id };

  // Check if user has active access to any job linked to this customer with a wrapped key
  const shared = db.prepare(`
    SELECT jca.job_id, jca.wrapped_customer_key
    FROM job_customer_access jca
    JOIN jobs j ON j.id = jca.job_id
    WHERE jca.customer_id = ?
      AND (
        j.created_by = ?
        OR EXISTS (SELECT 1 FROM job_users ju WHERE ju.job_id = j.id AND ju.user_id = ? AND COALESCE(ju.status, 'active') = 'active')
        OR EXISTS (SELECT 1 FROM job_assignments ja WHERE ja.job_id = j.id AND ja.user_id = ?)
      )
    LIMIT 1
  `).get(customerId, userId, userId, userId) as any;
  if (!shared) return null;
  return {
    role: 'job_shared',
    ownerId: cust.owner_id,
    jobId: shared.job_id,
    wrappedCustomerKey: shared.wrapped_customer_key,
  };
}

/**
 * Ciphertext-only E2EE routes for Customers & Saved Subjects (`/api/v2/customers/*` and `/api/v2/jobs/:jobId/customer`).
 * Zero plaintext customer PII ever reaches these routes: the server stores AES-256-GCM envelopes and optional HMAC blind hashes.
 */
export function registerCustomerRoutes(app: Express) {
  // List all customers owned by the current user (with subject counts & portal account flag)
  app.get('/api/v2/customers', authenticateToken, requireSession, (req: any, res) => {
    const includeArchived = req.query.include_archived === 'true';
    const rows = db.prepare(`
      SELECT c.id, c.owner_id, c.org_id, c.status, c.enc, c.rev, c.created_at, c.updated_at,
             (ca.customer_id IS NOT NULL) AS has_portal_account,
             (SELECT COUNT(*) FROM customer_subjects cs WHERE cs.customer_id = c.id AND cs.is_archived = 0) AS subject_count
      FROM customers c
      LEFT JOIN customer_accounts ca ON ca.customer_id = c.id
      WHERE c.owner_id = ? ${includeArchived ? '' : "AND c.status != 'archived'"}
      ORDER BY c.updated_at DESC
    `).all(req.user.id) as any[];
    res.json(rows.map(r => ({ ...r, has_portal_account: Boolean(r.has_portal_account) })));
  });

  // Get a single customer (owner OR assigned technician via a linked job)
  app.get('/api/v2/customers/:id', authenticateToken, requireSession, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    const access = resolveCustomerAccess(req.params.id, req.user.id);
    if (!access) return res.status(404).json({ error: 'Customer not found' });

    const row = db.prepare(`
      SELECT c.id, c.owner_id, c.org_id, c.status, c.enc, c.rev, c.created_at, c.updated_at,
             (ca.customer_id IS NOT NULL) AS has_portal_account
      FROM customers c
      LEFT JOIN customer_accounts ca ON ca.customer_id = c.id
      WHERE c.id = ?
    `).get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'Customer not found' });

    const subjects = db.prepare(`
      SELECT id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev, created_at, updated_at
      FROM customer_subjects
      WHERE customer_id = ?
      ORDER BY created_at ASC
    `).all(req.params.id) as any[];

    res.json({
      ...row,
      has_portal_account: Boolean(row.has_portal_account),
      access_role: access.role,
      ...(access.jobId ? { shared_via_job_id: access.jobId, wrapped_customer_key: access.wrappedCustomerKey } : {}),
      subjects,
    });
  });

  // Create or update a customer (owner only)
  app.put('/api/v2/customers/:id', authenticateToken, requireSession, (req: any, res) => {
    try {
      const id = req.params.id;
      if (!isUuid(id)) throw new ValidationError('Invalid customer id');
      const enc = envelope(req.body?.enc, 'enc', 256 * 1024);
      if (!enc) throw new ValidationError('enc is required');
      const emailHash = req.body?.email_hash ? String(req.body.email_hash).toLowerCase() : null;
      const phoneHash = req.body?.phone_hash ? String(req.body.phone_hash).toLowerCase() : null;
      if (emailHash && !HEX64_RE.test(emailHash)) throw new ValidationError('Invalid email_hash');
      if (phoneHash && !HEX64_RE.test(phoneHash)) throw new ValidationError('Invalid phone_hash');
      const status = req.body?.status ? String(req.body.status) : 'active';
      if (!STATUS_ALLOWED.has(status)) throw new ValidationError('Invalid status');
      const orgId = req.body?.org_id ? String(req.body.org_id) : null;
      if (orgId && !isUuid(orgId)) throw new ValidationError('Invalid org_id');

      const existing = db.prepare('SELECT id, owner_id, rev FROM customers WHERE id = ?').get(id) as any;
      if (existing) {
        if (existing.owner_id !== req.user.id) return res.status(403).json({ error: 'Only the owning user can modify this customer' });
        const expectedRev = req.body?.expected_rev;
        if (expectedRev !== undefined && Number(expectedRev) !== existing.rev) {
          return res.status(409).json({ error: 'Customer was updated elsewhere; reload and retry.' });
        }
        db.prepare(`
          UPDATE customers
          SET enc = ?, email_hash = ?, phone_hash = ?, status = ?, org_id = ?, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(enc, emailHash, phoneHash, status, orgId, id);
      } else {
        db.prepare(`
          INSERT INTO customers (id, owner_id, org_id, email_hash, phone_hash, status, enc, rev)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        `).run(id, req.user.id, orgId, emailHash, phoneHash, status, enc);
      }
      const saved = db.prepare('SELECT id, owner_id, org_id, status, enc, rev, created_at, updated_at FROM customers WHERE id = ?').get(id);
      res.json(saved);
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // Delete a customer (owner only; cascades subjects & portal tokens, unlinks jobs cleanly via ON DELETE SET NULL)
  app.delete('/api/v2/customers/:id', authenticateToken, requireSession, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    const existing = db.prepare('SELECT owner_id FROM customers WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Customer not found' });
    if (existing.owner_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  });

  // List subjects for a customer (owner OR technician shared via job)
  app.get('/api/v2/customers/:id/subjects', authenticateToken, requireSession, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    const access = resolveCustomerAccess(req.params.id, req.user.id);
    if (!access) return res.status(404).json({ error: 'Customer not found' });
    const includeArchived = req.query.include_archived === 'true';
    const rows = db.prepare(`
      SELECT id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev, created_at, updated_at
      FROM customer_subjects
      WHERE customer_id = ? ${includeArchived ? '' : 'AND is_archived = 0'}
      ORDER BY created_at ASC
    `).all(req.params.id);
    res.json(rows);
  });

  // Upsert a subject for a customer (owner OR assigned technician shared via a job so field addons can enrich VIN/plate/odometer or add a 2nd vehicle!)
  app.put('/api/v2/customers/:id/subjects/:subjectId', authenticateToken, requireSession, (req: any, res) => {
    try {
      const { id: customerId, subjectId } = req.params;
      if (!isUuid(customerId) || !isUuid(subjectId)) throw new ValidationError('Invalid customer or subject id');
      const access = resolveCustomerAccess(customerId, req.user.id);
      if (!access) return res.status(404).json({ error: 'Customer not found' });

      const enc = envelope(req.body?.enc, 'enc', 128 * 1024);
      if (!enc) throw new ValidationError('enc is required');
      const kind = String(req.body?.kind || 'custom');
      if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) throw new ValidationError('Invalid subject kind');
      const schemaKey = String(req.body?.schema_key || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
      const isArchived = req.body?.is_archived ? 1 : 0;

      const existing = db.prepare('SELECT id, customer_id, owner_id, rev FROM customer_subjects WHERE id = ?').get(subjectId) as any;
      if (existing) {
        if (existing.customer_id !== customerId) return res.status(403).json({ error: 'Subject belongs to another customer' });
        db.prepare(`
          UPDATE customer_subjects
          SET kind = ?, schema_key = ?, is_archived = ?, enc = ?, rev = rev + 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(kind, schemaKey, isArchived, enc, subjectId);
      } else {
        db.prepare(`
          INSERT INTO customer_subjects (id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        `).run(subjectId, customerId, access.ownerId, kind, schemaKey, isArchived, enc);
      }
      const saved = db.prepare('SELECT id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev, created_at, updated_at FROM customer_subjects WHERE id = ?').get(subjectId);
      res.json(saved);
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // Delete a subject (owner only)
  app.delete('/api/v2/customers/:id/subjects/:subjectId', authenticateToken, requireSession, (req: any, res) => {
    const { id: customerId, subjectId } = req.params;
    if (!isUuid(customerId) || !isUuid(subjectId)) return res.status(400).json({ error: 'Invalid id' });
    const row = db.prepare('SELECT owner_id, customer_id FROM customer_subjects WHERE id = ?').get(subjectId) as any;
    if (!row || row.customer_id !== customerId) return res.status(404).json({ error: 'Subject not found' });
    if (row.owner_id !== req.user.id) return res.status(403).json({ error: 'Only the owning user can delete subjects' });
    db.prepare('DELETE FROM customer_subjects WHERE id = ?').run(subjectId);
    res.json({ success: true });
  });

  // Get customer & linked subjects for a specific job (accessible to job owner AND assigned technicians!)
  app.get('/api/v2/jobs/:jobId/customer', authenticateToken, requireSession, (req: any, res) => {
    const { jobId } = req.params;
    if (!isUuid(jobId)) return res.status(400).json({ error: 'Invalid job id' });
    const jobAccess = getJobAccess(jobId, req.user.id);
    if (!jobAccess) return res.status(404).json({ error: 'Job not found' });

    const job = db.prepare('SELECT id, created_by, customer_id FROM jobs WHERE id = ?').get(jobId) as any;
    if (!job?.customer_id) return res.json({ customer: null, subjects: [], linked_subject_ids: [], wrapped_customer_key: null });

    const cust = db.prepare(`
      SELECT c.id, c.owner_id, c.org_id, c.status, c.enc, c.rev, c.created_at, c.updated_at,
             (ca.customer_id IS NOT NULL) AS has_portal_account
      FROM customers c
      LEFT JOIN customer_accounts ca ON ca.customer_id = c.id
      WHERE c.id = ?
    `).get(job.customer_id) as any;
    if (!cust) return res.json({ customer: null, subjects: [], linked_subject_ids: [], wrapped_customer_key: null });

    const subjects = db.prepare(`
      SELECT id, customer_id, owner_id, kind, schema_key, is_archived, enc, rev, created_at, updated_at
      FROM customer_subjects
      WHERE customer_id = ? AND is_archived = 0
      ORDER BY created_at ASC
    `).all(job.customer_id);

    const linkedSubjectIds = (db.prepare('SELECT subject_id FROM job_subjects WHERE job_id = ? ORDER BY position ASC').all(jobId) as any[])
      .map(r => r.subject_id);

    const keyRow = db.prepare('SELECT wrapped_customer_key FROM job_customer_access WHERE job_id = ? AND customer_id = ?').get(jobId, job.customer_id) as any;

    res.json({
      customer: { ...cust, has_portal_account: Boolean(cust.has_portal_account) },
      subjects,
      linked_subject_ids: linkedSubjectIds,
      wrapped_customer_key: keyRow?.wrapped_customer_key ?? null,
    });
  });

  // Link or unlink a job to a customer & subjects (job owner only; stores wrapped_customer_key so assigned techs can decrypt)
  app.put('/api/v2/jobs/:jobId/customer', authenticateToken, requireSession, (req: any, res) => {
    try {
      const { jobId } = req.params;
      if (!isUuid(jobId)) throw new ValidationError('Invalid job id');
      const jobAccess = getJobAccess(jobId, req.user.id);
      if (!jobAccess) return res.status(404).json({ error: 'Job not found' });
      if (!jobAccess.isOwner) return res.status(403).json({ error: 'Only the job owner can link a customer to a job' });

      const customerId = req.body?.customer_id ? String(req.body.customer_id) : null;
      if (!customerId) {
        db.transaction(() => {
          db.prepare('UPDATE jobs SET customer_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(jobId);
          db.prepare('DELETE FROM job_subjects WHERE job_id = ?').run(jobId);
          db.prepare('DELETE FROM job_customer_access WHERE job_id = ?').run(jobId);
        })();
        return res.json({ success: true, customer_id: null, subject_ids: [] });
      }

      if (!isUuid(customerId)) throw new ValidationError('Invalid customer_id');
      const cust = db.prepare('SELECT id, owner_id FROM customers WHERE id = ?').get(customerId) as any;
      if (!cust || cust.owner_id !== req.user.id) return res.status(404).json({ error: 'Customer not found' });

      const subjectIds: string[] = Array.isArray(req.body?.subject_ids)
        ? Array.from(new Set(req.body.subject_ids.map(String))).filter(isUuid).slice(0, 20)
        : [];
      const wrappedKey = req.body?.wrapped_customer_key ? String(req.body.wrapped_customer_key).slice(0, 2048) : null;

      db.transaction(() => {
        db.prepare('UPDATE jobs SET customer_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(customerId, jobId);
        db.prepare('DELETE FROM job_subjects WHERE job_id = ?').run(jobId);
        const insSubj = db.prepare('INSERT OR IGNORE INTO job_subjects (job_id, subject_id, position) VALUES (?, ?, ?)');
        subjectIds.forEach((sid, idx) => {
          const exists = db.prepare('SELECT 1 FROM customer_subjects WHERE id = ? AND customer_id = ?').get(sid, customerId);
          if (exists) insSubj.run(jobId, sid, idx);
        });
        if (wrappedKey) {
          db.prepare(`
            INSERT INTO job_customer_access (job_id, customer_id, wrapped_customer_key)
            VALUES (?, ?, ?)
            ON CONFLICT(job_id) DO UPDATE SET customer_id = excluded.customer_id, wrapped_customer_key = excluded.wrapped_customer_key
          `).run(jobId, customerId, wrappedKey);
        }
      })();

      res.json({ success: true, customer_id: customerId, subject_ids: subjectIds });
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
  });

  // List jobs linked to a customer that the current user is allowed to read (powers Customer Service History!)
  app.get('/api/v2/customers/:id/jobs', authenticateToken, requireSession, (req: any, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    const access = resolveCustomerAccess(req.params.id, req.user.id);
    if (!access) return res.status(404).json({ error: 'Customer not found' });

    const subjectFilter = req.query.subject_id && isUuid(String(req.query.subject_id)) ? String(req.query.subject_id) : null;
    const rows = db.prepare(`
      SELECT j.id, j.start_date, j.end_date, j.is_archived, j.created_at, j.updated_at, j.enc,
             (SELECT GROUP_CONCAT(js.subject_id) FROM job_subjects js WHERE js.job_id = j.id) AS subject_ids_csv
      FROM jobs j
      WHERE j.customer_id = ?
        AND (
          j.created_by = ?
          OR EXISTS (SELECT 1 FROM job_users ju WHERE ju.job_id = j.id AND ju.user_id = ? AND COALESCE(ju.status, 'active') = 'active')
          OR EXISTS (SELECT 1 FROM job_assignments ja WHERE ja.job_id = j.id AND ja.user_id = ?)
        )
        ${subjectFilter ? 'AND EXISTS (SELECT 1 FROM job_subjects js2 WHERE js2.job_id = j.id AND js2.subject_id = ?)' : ''}
      ORDER BY COALESCE(j.start_date, j.created_at) DESC
      LIMIT 100
    `).all(...[req.params.id, req.user.id, req.user.id, req.user.id, ...(subjectFilter ? [subjectFilter] : [])]) as any[];

    res.json(rows.map(r => ({
      id: r.id,
      start_date: r.start_date,
      end_date: r.end_date,
      is_archived: Boolean(r.is_archived),
      created_at: r.created_at,
      updated_at: r.updated_at,
      enc: r.enc,
      subject_ids: r.subject_ids_csv ? String(r.subject_ids_csv).split(',').filter(Boolean) : [],
    })));
  });
}
