import type { Express } from 'express';
import type { Server } from 'socket.io';
import crypto from 'crypto';
import db from '../db.js';
import { ValidationError, sha256 } from '../security.js';
import { authenticateToken, requireSession, getJobAccess, isUuid, envelope } from '../middleware.js';

/**
 * Organization & Technician E2EE Sharing API (/api/v2/orgs).
 *
 * Builds directly on GE's ECDH key-wrapping model:
 *  - Each org has an encrypted name (`name_enc`) sealed under a random 32-byte `orgKey`.
 *  - Technicians join an org ONCE via a single-use invite token (`oi_...`) and one-time ECDH verification.
 *  - Once active in an org, the owner/admin can assign Jobs or specific Expense Accounts (per-ledger access control)
 *    to technicians without per-job invite codes: the browser ECDH-wraps the `jobKey` for the technician's already-verified
 *    `public_key` and posts it to `POST /api/v2/orgs/:id/assignments`.
 */

const VALID_ROLES = ['owner', 'admin', 'technician'] as const;
type OrgRole = (typeof VALID_ROLES)[number];

const badRequest = (res: any, err: any) => {
  if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
  throw err;
};

function getOrgMembership(orgId: string, userId: string): { org: any; role: OrgRole; status: string } | null {
  const row = db.prepare(`
    SELECT o.id, o.name_enc, o.owner_id, o.auto_adopt_jobs, o.created_at, o.updated_at,
           m.role, m.status
    FROM orgs o
    JOIN org_members m ON m.org_id = o.id AND m.user_id = ?
    WHERE o.id = ?
  `).get(userId, orgId) as any;
  if (!row) return null;
  return { org: row, role: row.role as OrgRole, status: row.status };
}

export function registerOrgRoutes(app: Express, io: Server) {
  const session = [authenticateToken, requireSession];

  const evictFromJob = (jobId: string, userId: string) =>
    io.in(jobId).fetchSockets().then(ss => ss.forEach(s => { if (s.data.user?.id === userId) s.leave(jobId); })).catch(() => {});

  const requireOrgMember = (req: any, res: any, next: any) => {
    const m = getOrgMembership(req.params.id, req.user.id);
    if (!m || m.status !== 'active') return res.status(404).json({ error: 'Organization not found' });
    req.org = m.org;
    req.orgRole = m.role;
    next();
  };

  const requireOrgAdmin = (req: any, res: any, next: any) => {
    if (req.orgRole !== 'owner' && req.orgRole !== 'admin') {
      return res.status(403).json({ error: 'Only organization owners or admins can perform this action' });
    }
    next();
  };

  const requireOrgOwner = (req: any, res: any, next: any) => {
    if (req.orgRole !== 'owner') {
      return res.status(403).json({ error: 'Only the organization owner can perform this action' });
    }
    next();
  };

  // ── List / Create / Update / Delete Orgs ──────────────────────────────────
  app.get('/api/v2/orgs', ...session, (req: any, res) => {
    const rows = db.prepare(`
      SELECT o.id, o.name_enc, o.owner_id, o.auto_adopt_jobs, o.created_at, o.updated_at,
             u.username AS owner_name,
             m.role, m.status,
             k.encrypted_org_key, k.wrapped_by, w.public_key AS wrapper_public_key,
             (SELECT COUNT(*) FROM org_members m2 WHERE m2.org_id = o.id AND m2.status = 'active') AS member_count,
             (SELECT COUNT(*) FROM org_members m3 WHERE m3.org_id = o.id AND m3.status = 'pending') AS pending_count
      FROM org_members m
      JOIN orgs o ON o.id = m.org_id
      LEFT JOIN users u ON u.id = o.owner_id
      LEFT JOIN org_keys k ON k.org_id = o.id AND k.user_id = m.user_id
      LEFT JOIN users w ON w.id = k.wrapped_by
      WHERE m.user_id = ?
      ORDER BY o.created_at ASC
    `).all(req.user.id) as any[];
    res.json(rows.map(r => ({
      ...r,
      auto_adopt_jobs: Boolean(r.auto_adopt_jobs),
      pending_count: (r.role === 'owner' || r.role === 'admin') ? r.pending_count : 0,
    })));
  });

  app.post('/api/v2/orgs', ...session, (req: any, res) => {
    try {
      const b = req.body ?? {};
      if (!isUuid(b.id)) throw new ValidationError('id must be a UUID');
      const nameEnc = envelope(b.name_enc, 'name_enc', 4096);
      const key = envelope(`v2.${String(b.key ?? '')}`, 'key', 4096).slice(3);
      const autoAdopt = b.auto_adopt_jobs ? 1 : 0;

      if (db.prepare('SELECT 1 FROM orgs WHERE id = ?').get(b.id)) {
        return res.status(409).json({ error: 'Organization already exists' });
      }

      db.transaction(() => {
        db.prepare('INSERT INTO orgs (id, name_enc, owner_id, auto_adopt_jobs) VALUES (?, ?, ?, ?)')
          .run(b.id, nameEnc, req.user.id, autoAdopt);
        db.prepare("INSERT INTO org_members (org_id, user_id, role, status) VALUES (?, ?, 'owner', 'active')")
          .run(b.id, req.user.id);
        db.prepare('INSERT INTO org_keys (org_id, user_id, encrypted_org_key, wrapped_by) VALUES (?, ?, ?, NULL)')
          .run(b.id, req.user.id, key);
      })();

      res.json({ id: b.id, auto_adopt_jobs: Boolean(autoAdopt) });
    } catch (err) { badRequest(res, err); }
  });

  app.patch('/api/v2/orgs/:id', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    try {
      const b = req.body ?? {};
      const sets: string[] = [];
      const params: any[] = [];
      if (b.name_enc !== undefined) {
        sets.push('name_enc = ?');
        params.push(envelope(b.name_enc, 'name_enc', 4096));
      }
      if (b.auto_adopt_jobs !== undefined) {
        sets.push('auto_adopt_jobs = ?');
        params.push(b.auto_adopt_jobs ? 1 : 0);
      }
      if (sets.length > 0) {
        sets.push('updated_at = CURRENT_TIMESTAMP');
        params.push(req.params.id);
        db.prepare(`UPDATE orgs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      }
      res.json({ success: true });
    } catch (err) { badRequest(res, err); }
  });

  app.delete('/api/v2/orgs/:id', ...session, requireOrgMember, requireOrgOwner, (req: any, res) => {
    db.transaction(() => {
      db.prepare('UPDATE jobs SET org_id = NULL WHERE org_id = ?').run(req.params.id);
      db.prepare('DELETE FROM orgs WHERE id = ?').run(req.params.id);
    })();
    res.json({ success: true });
  });

  // ── Members & One-Time Invites ────────────────────────────────────────────
  app.get('/api/v2/orgs/:id/members', ...session, requireOrgMember, (req: any, res) => {
    const rows = db.prepare(`
      SELECT u.id AS user_id, u.username, u.email, u.public_key, m.role, m.status, m.joined_at,
             EXISTS (SELECT 1 FROM org_keys k WHERE k.org_id = m.org_id AND k.user_id = u.id) AS has_key
      FROM org_members m
      JOIN users u ON u.id = m.user_id
      WHERE m.org_id = ?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.joined_at ASC
    `).all(req.params.id) as any[];
    const canSeePending = req.orgRole === 'owner' || req.orgRole === 'admin';
    res.json(canSeePending ? rows : rows.filter(r => r.status === 'active'));
  });

  app.post('/api/v2/orgs/:id/invites', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    const open = (db.prepare("SELECT COUNT(*) AS c FROM org_invites WHERE org_id = ? AND used_at IS NULL AND expires_at > ?")
      .get(req.params.id, new Date().toISOString()) as any).c;
    if (open >= 25) return res.status(429).json({ error: 'Too many open invites for this organization. Revoke some first.' });
    const role = req.body?.role === 'admin' ? 'admin' : 'technician';
    const token = `oi_${crypto.randomBytes(24).toString('base64url')}`;
    const expires = new Date(Date.now() + 7 * 86400000).toISOString();
    db.prepare('INSERT INTO org_invites (id, org_id, role, token_hash, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), req.params.id, role, sha256(token), req.user.id, expires);
    res.json({ token, role, expires_at: expires });
  });

  app.delete('/api/v2/orgs/:id/invites', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    db.prepare('DELETE FROM org_invites WHERE org_id = ? AND used_at IS NULL').run(req.params.id);
    res.json({ success: true });
  });

  app.post('/api/v2/org-invites/redeem', ...session, (req: any, res) => {
    const token = req.body?.token;
    const invite = typeof token === 'string' && token.length < 200
      ? db.prepare('SELECT * FROM org_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
          .get(sha256(token), new Date().toISOString()) as any
      : null;
    if (!invite) return res.status(404).json({ error: 'This organization invite is invalid, expired, or has already been used.' });

    const me = db.prepare('SELECT public_key FROM users WHERE id = ?').get(req.user.id) as any;
    if (!me?.public_key) return res.status(409).json({ error: 'Upgrade your account before joining an organization.', needs_upgrade: true });

    const org = db.prepare('SELECT id, owner_id FROM orgs WHERE id = ?').get(invite.org_id) as any;
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const existing = db.prepare('SELECT role, status FROM org_members WHERE org_id = ? AND user_id = ?').get(org.id, req.user.id) as any;
    if (existing) return res.json({ org_id: org.id, role: existing.role, status: existing.status });

    db.transaction(() => {
      db.prepare("INSERT INTO org_members (org_id, user_id, role, status) VALUES (?, ?, ?, 'pending')")
        .run(org.id, req.user.id, invite.role || 'technician');
      db.prepare('UPDATE org_invites SET used_by = ?, used_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(req.user.id, invite.id);
    })();

    io.to(`user:${org.owner_id}`).emit('org_member_pending', { org_id: org.id, user_id: req.user.id });
    res.json({ org_id: org.id, role: invite.role || 'technician', status: 'pending' });
  });

  /** Owner/admin approves a pending org member by uploading their ECDH-wrapped orgKey. */
  app.put('/api/v2/orgs/:id/members/:userId/key', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    try {
      const wrapped = envelope(`v2.${String(req.body?.encrypted_key ?? '')}`, 'encrypted_key', 4096).slice(3);
      const member = db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').get(req.params.id, req.params.userId) as any;
      if (!member) return res.status(404).json({ error: 'Member not found' });

      db.transaction(() => {
        db.prepare(`INSERT INTO org_keys (org_id, user_id, encrypted_org_key, wrapped_by) VALUES (?, ?, ?, ?)
                    ON CONFLICT(org_id, user_id) DO UPDATE SET encrypted_org_key = excluded.encrypted_org_key, wrapped_by = excluded.wrapped_by`)
          .run(req.params.id, req.params.userId, wrapped, req.user.id);
        db.prepare("UPDATE org_members SET status = 'active' WHERE org_id = ? AND user_id = ?")
          .run(req.params.id, req.params.userId);
      })();

      io.to(`user:${req.params.userId}`).emit('org_key_ready', { org_id: req.params.id });
      res.json({ success: true });
    } catch (err) { badRequest(res, err); }
  });

  app.patch('/api/v2/orgs/:id/members/:userId', ...session, requireOrgMember, requireOrgOwner, (req: any, res) => {
    const role = req.body?.role;
    if (role !== 'admin' && role !== 'technician') {
      return res.status(400).json({ error: 'Role must be "admin" or "technician"' });
    }
    if (req.params.userId === req.org.owner_id) {
      return res.status(400).json({ error: 'Cannot change the owner role' });
    }
    const info = db.prepare('UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?')
      .run(role, req.params.id, req.params.userId);
    if (info.changes === 0) return res.status(404).json({ error: 'Member not found' });
    res.json({ success: true });
  });

  app.delete('/api/v2/orgs/:id/members/:userId', ...session, requireOrgMember, (req: any, res) => {
    const targetId = req.params.userId;
    const isSelf = targetId === req.user.id;
    if (!isSelf && req.orgRole !== 'owner' && req.orgRole !== 'admin') {
      return res.status(403).json({ error: 'Not permitted to remove members' });
    }
    if (targetId === req.org.owner_id) {
      return res.status(400).json({ error: 'Owner cannot be removed; delete the organization instead' });
    }

    const assignedJobs = (db.prepare('SELECT job_id FROM job_assignments WHERE org_id = ? AND user_id = ?')
      .all(req.params.id, targetId) as any[]).map(r => r.job_id);

    db.transaction(() => {
      db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(req.params.id, targetId);
      db.prepare('DELETE FROM org_keys WHERE org_id = ? AND user_id = ?').run(req.params.id, targetId);
      db.prepare('DELETE FROM job_assignments WHERE org_id = ? AND user_id = ?').run(req.params.id, targetId);
      for (const jobId of assignedJobs) {
        db.prepare('DELETE FROM job_users WHERE job_id = ? AND user_id = ?').run(jobId, targetId);
        db.prepare('DELETE FROM job_keys WHERE job_id = ? AND user_id = ?').run(jobId, targetId);
        db.prepare('DELETE FROM job_calendar_labels WHERE job_id = ? AND user_id = ?').run(jobId, targetId);
      }
    })();

    for (const jobId of assignedJobs) void evictFromJob(jobId, targetId);
    res.json({ success: true });
  });

  // ── Per-Job / Per-Ledger Assignments (Zero-Friction Key Dispatch) ─────────
  app.get('/api/v2/orgs/:id/assignments', ...session, requireOrgMember, (req: any, res) => {
    const jobId = typeof req.query.job_id === 'string' ? req.query.job_id : null;
    const rows = jobId
      ? db.prepare(`
          SELECT a.job_id, a.user_id, a.org_id, a.assigned_by, a.assigned_at, u.username, m.role
          FROM job_assignments a
          JOIN users u ON u.id = a.user_id
          LEFT JOIN org_members m ON m.org_id = a.org_id AND m.user_id = a.user_id
          WHERE a.org_id = ? AND a.job_id = ?
          ORDER BY a.assigned_at ASC
        `).all(req.params.id, jobId)
      : db.prepare(`
          SELECT a.job_id, a.user_id, a.org_id, a.assigned_by, a.assigned_at, u.username, m.role
          FROM job_assignments a
          JOIN users u ON u.id = a.user_id
          LEFT JOIN org_members m ON m.org_id = a.org_id AND m.user_id = a.user_id
          WHERE a.org_id = ?
          ORDER BY a.assigned_at DESC
        `).all(req.params.id);
    res.json(rows);
  });

  app.post('/api/v2/orgs/:id/assignments', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    try {
      const b = req.body ?? {};
      const jobId = String(b.job_id ?? '');
      const userId = String(b.user_id ?? '');
      if (!isUuid(jobId)) throw new ValidationError('job_id must be a UUID');
      if (!userId) throw new ValidationError('user_id is required');
      const wrapped = envelope(`v2.${String(b.encrypted_job_key ?? '')}`, 'encrypted_job_key', 4096).slice(3);

      const access = getJobAccess(jobId, req.user.id);
      if (!access) return res.status(404).json({ error: 'Job not found' });
      if (!access.isOwner && req.orgRole !== 'owner' && req.orgRole !== 'admin') {
        return res.status(403).json({ error: 'Not permitted to assign this job' });
      }

      const targetMember = db.prepare("SELECT status FROM org_members WHERE org_id = ? AND user_id = ?")
        .get(req.params.id, userId) as any;
      if (!targetMember || targetMember.status !== 'active') {
        return res.status(400).json({ error: 'User must be an active member of this organization before assignment' });
      }

      db.transaction(() => {
        db.prepare('UPDATE jobs SET org_id = COALESCE(org_id, ?) WHERE id = ?').run(req.params.id, jobId);
        db.prepare(`INSERT INTO job_assignments (job_id, user_id, org_id, assigned_by) VALUES (?, ?, ?, ?)
                    ON CONFLICT(job_id, user_id) DO UPDATE SET org_id = excluded.org_id, assigned_by = excluded.assigned_by, assigned_at = CURRENT_TIMESTAMP`)
          .run(jobId, userId, req.params.id, req.user.id);
        if (access.job.created_by !== userId) {
          db.prepare(`INSERT INTO job_users (job_id, user_id, status) VALUES (?, ?, 'active')
                      ON CONFLICT(job_id, user_id) DO UPDATE SET status = 'active'`)
            .run(jobId, userId);
          db.prepare(`INSERT INTO job_keys (job_id, user_id, encrypted_job_key, wrapped_by) VALUES (?, ?, ?, ?)
                      ON CONFLICT(job_id, user_id) DO UPDATE SET encrypted_job_key = excluded.encrypted_job_key, wrapped_by = excluded.wrapped_by`)
            .run(jobId, userId, wrapped, req.user.id);
        }
      })();

      io.to(`user:${userId}`).emit('job_key_ready', { job_id: jobId, org_id: req.params.id });
      res.json({ success: true, job_id: jobId, user_id: userId });
    } catch (err) { badRequest(res, err); }
  });

  app.delete('/api/v2/orgs/:id/assignments/:jobId/:userId', ...session, requireOrgMember, requireOrgAdmin, (req: any, res) => {
    const { id: orgId, jobId, userId } = req.params;
    const job = db.prepare('SELECT created_by FROM jobs WHERE id = ?').get(jobId) as any;
    db.transaction(() => {
      db.prepare('DELETE FROM job_assignments WHERE org_id = ? AND job_id = ? AND user_id = ?').run(orgId, jobId, userId);
      if (job && job.created_by !== userId) {
        db.prepare('DELETE FROM job_users WHERE job_id = ? AND user_id = ?').run(jobId, userId);
        db.prepare('DELETE FROM job_keys WHERE job_id = ? AND user_id = ?').run(jobId, userId);
        db.prepare('DELETE FROM job_calendar_labels WHERE job_id = ? AND user_id = ?').run(jobId, userId);
      }
    })();
    void evictFromJob(jobId, userId);
    res.json({ success: true });
  });
}
