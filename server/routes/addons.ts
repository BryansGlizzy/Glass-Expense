import type { Express } from 'express';
import type { Server } from 'socket.io';
import path from 'path';
import fs from 'fs';
import db from '../db.js';
import { UPLOADS_DIR } from '../config.js';
import { ValidationError } from '../security.js';
import {
  authenticateToken, requireSession, requireJobAccess, getJobAccess,
  receiptUpload, removeReceiptFile, removeTempFile, isUuid, envelope,
} from '../middleware.js';
import {
  discoverAddons, getLoadedAddons, getLoadedAddon, setAddonEnabled,
  mountAddonServerDispatcher, installAddonFromArchive, uninstallRuntimeAddon,
  checkAddonUpdates, updateRuntimeAddonFromRelease,
} from '../addons/loader.js';

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RECORD_TYPE_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_APP_RECORD_CHARS = 256 * 1024;

const badRequest = (res: any, err: any) => {
  if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
  throw err;
};

function canAccessScope(scopeType: string, scopeId: string, userId: string): { ok: boolean; isOwnerOrAdmin: boolean } {
  if (scopeType === 'user') {
    return { ok: scopeId === userId, isOwnerOrAdmin: scopeId === userId };
  }
  if (scopeType === 'job') {
    const access = getJobAccess(scopeId, userId);
    return { ok: Boolean(access), isOwnerOrAdmin: Boolean(access?.isOwner) };
  }
  if (scopeType === 'org') {
    const row = db.prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active'")
      .get(scopeId, userId) as any;
    return { ok: Boolean(row), isOwnerOrAdmin: row?.role === 'owner' || row?.role === 'admin' };
  }
  return { ok: false, isOwnerOrAdmin: false };
}

function canManageAddons(user: any): boolean {
  if (user?.isAdmin) return true;
  // In single-user personal self-hosted instances, allow the sole account owner to manage addons.
  const count = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as any)?.c ?? 0;
  return count <= 1;
}

export async function registerAddonRoutes(app: Express, io: Server) {
  const session = [authenticateToken, requireSession];

  await discoverAddons();
  mountAddonServerDispatcher(app);

  // ── Addon Registry & Management ───────────────────────────────────────────
  app.get('/api/v2/addons', ...session, (req: any, res) => {
    const list = getLoadedAddons().map(a => ({
      id: a.id,
      name: a.manifest.name,
      shortName: a.manifest.shortName,
      version: a.manifest.version,
      description: a.manifest.description ?? null,
      routePrefix: a.manifest.routePrefix,
      pwa: a.manifest.pwa ?? null,
      permissions: a.manifest.permissions,
      source: a.source,
      repository: a.sourceRepo ?? a.manifest.repository ?? null,
      enabled: a.enabled,
      clientEntryUrl: `/addons/${a.id}/${a.manifest.entry.client}`,
      manifestUrl: `/apps/${a.id}/manifest.webmanifest`,
      hasServerApi: Boolean(a.serverRouter),
    }));
    res.json({ addons: list, canManage: canManageAddons(req.user) });
  });

  app.patch('/api/v2/addons/:id', ...session, async (req: any, res) => {
    if (!canManageAddons(req.user)) return res.status(403).json({ error: 'Only admins can manage addons' });
    const enabled = Boolean(req.body?.enabled);
    if (!setAddonEnabled(req.params.id, enabled)) return res.status(404).json({ error: 'Addon not found' });
    await discoverAddons();
    res.json({ success: true, id: req.params.id, enabled });
  });

  app.get('/api/v2/addons/updates', ...session, async (req: any, res) => {
    if (!canManageAddons(req.user)) return res.status(403).json({ error: 'Only admins can check addon updates' });
    try {
      const updates = await checkAddonUpdates();
      res.json({ updates });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to check addon updates' });
    }
  });

  app.post('/api/v2/addons/:id/update', ...session, async (req: any, res) => {
    if (!canManageAddons(req.user)) return res.status(403).json({ error: 'Only admins can update addons' });
    try {
      const updated = await updateRuntimeAddonFromRelease(req.params.id);
      res.json({
        success: true,
        addon: {
          id: updated.id,
          name: updated.manifest.name,
          version: updated.manifest.version,
          repository: updated.sourceRepo ?? updated.manifest.repository ?? null,
        },
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to update addon' });
    }
  });

  app.post('/api/v2/addons/install', ...session, async (req: any, res) => {
    if (!canManageAddons(req.user)) return res.status(403).json({ error: 'Only admins can install addons' });
    try {
      const url = String(req.body?.url || '').trim();
      const sha256 = typeof req.body?.sha256 === 'string' && req.body.sha256.trim() ? req.body.sha256.trim() : undefined;
      if (!url) throw new ValidationError('Archive HTTPS URL is required');
      const installed = await installAddonFromArchive(url, sha256);
      res.json({
        success: true,
        addon: {
          id: installed.id,
          name: installed.manifest.name,
          version: installed.manifest.version,
          routePrefix: installed.manifest.routePrefix,
          enabled: installed.enabled,
        },
      });
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      return res.status(400).json({ error: err?.message || 'Failed to install addon' });
    }
  });

  app.delete('/api/v2/addons/:id', ...session, async (req: any, res) => {
    if (!canManageAddons(req.user)) return res.status(403).json({ error: 'Only admins can uninstall addons' });
    const removed = await uninstallRuntimeAddon(req.params.id);
    if (!removed) return res.status(404).json({ error: 'Runtime addon not found (local/repo addons must be removed from disk)' });
    res.json({ success: true });
  });

  // ── Per-Addon Standalone PWA Manifest (`/apps/:addonId/manifest.webmanifest`) ─
  app.get('/apps/:addonId/manifest.webmanifest', (req, res) => {
    const addon = getLoadedAddon(req.params.addonId);
    if (!addon || !addon.enabled) return res.status(404).json({ error: 'Addon not found' });
    const m = addon.manifest;
    const rawIcons = m.pwa?.icons?.length ? m.pwa.icons : ['/icon-192.png', '/icon-512.png'];
    const icons = rawIcons.map((icon) => {
      if (typeof icon === 'string') {
        const src = icon.startsWith('/') ? icon : `/addons/${addon.id}/${icon.replace(/^\/+/, '')}`;
        const sizes = src.includes('512') ? '512x512' : '192x192';
        return { src, sizes, type: 'image/png', purpose: 'any maskable' };
      }
      const src = icon.src.startsWith('/') ? icon.src : `/addons/${addon.id}/${icon.src.replace(/^\/+/, '')}`;
      return { src, sizes: icon.sizes || '192x192', type: icon.type || 'image/png', purpose: icon.purpose || 'any' };
    });
    res.setHeader('Content-Type', 'application/manifest+json');
    res.json({
      id: m.routePrefix,
      name: m.name,
      short_name: m.shortName,
      description: m.pwa?.description || m.description || `${m.name} for GlassExpense`,
      start_url: m.routePrefix,
      scope: m.routePrefix,
      display: 'standalone',
      orientation: 'portrait',
      theme_color: m.pwa?.themeColor || '#121317',
      background_color: m.pwa?.backgroundColor || '#121317',
      icons,
    });
  });

  // ── Sandboxed Static Serving for Addon Client Bundles & Assets ────────────
  app.get('/addons/:addonId/{*filepath}', (req, res) => {
    const addon = getLoadedAddon(String(req.params.addonId || ''));
    if (!addon || !addon.enabled) return res.status(404).send('Addon not found');
    const rawFp = (req.params as any).filepath;
    const rel = (Array.isArray(rawFp) ? rawFp.join('/') : String(rawFp || '')).replace(/^\/+/, '');
    if (!rel || rel.includes('..') || rel.startsWith('server/') || rel.startsWith('dist/server/') || path.basename(rel).startsWith('.')) {
      return res.status(403).send('Forbidden');
    }
    const allowedPrefix = rel.startsWith('dist/client/') || rel.startsWith('assets/') || rel === addon.manifest.entry.client;
    if (!allowedPrefix) return res.status(403).send('Forbidden');
    const abs = path.resolve(addon.dir, rel);
    if (!abs.startsWith(path.resolve(addon.dir) + path.sep) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      return res.status(404).send('Not found');
    }
    res.sendFile(abs);
  });

  // ── Job Attachments (Encrypted Multi-Photo / File Storage) ────────────────
  app.get('/api/v2/attachments', ...session, (req: any, res) => {
    const appId = typeof req.query.app_id === 'string' && APP_ID_RE.test(req.query.app_id) ? req.query.app_id : null;
    const rows = appId
      ? db.prepare(`
          SELECT a.id, a.job_id, a.user_id, u.username AS user_name, a.app_id, a.category, a.file_url, a.mime_enc, a.meta_enc, a.created_at
          FROM job_attachments a
          JOIN jobs j ON j.id = a.job_id
          JOIN users u ON u.id = a.user_id
          WHERE a.app_id = ?
            AND (j.created_by = ? OR EXISTS (
              SELECT 1 FROM job_users ju WHERE ju.job_id = j.id AND ju.user_id = ? AND COALESCE(ju.status, 'active') = 'active'
            ))
          ORDER BY a.created_at DESC
        `).all(appId, req.user.id, req.user.id)
      : db.prepare(`
          SELECT a.id, a.job_id, a.user_id, u.username AS user_name, a.app_id, a.category, a.file_url, a.mime_enc, a.meta_enc, a.created_at
          FROM job_attachments a
          JOIN jobs j ON j.id = a.job_id
          JOIN users u ON u.id = a.user_id
          WHERE (j.created_by = ? OR EXISTS (
            SELECT 1 FROM job_users ju WHERE ju.job_id = j.id AND ju.user_id = ? AND COALESCE(ju.status, 'active') = 'active'
          ))
          ORDER BY a.created_at DESC
        `).all(req.user.id, req.user.id);
    res.json(rows);
  });

  app.get('/api/v2/jobs/:id/attachments', ...session, requireJobAccess, (req: any, res) => {
    const appId = typeof req.query.app_id === 'string' && APP_ID_RE.test(req.query.app_id) ? req.query.app_id : null;
    const rows = appId
      ? db.prepare(`
          SELECT a.id, a.job_id, a.user_id, u.username AS user_name, a.app_id, a.category, a.file_url, a.mime_enc, a.meta_enc, a.created_at
          FROM job_attachments a JOIN users u ON u.id = a.user_id
          WHERE a.job_id = ? AND a.app_id = ? ORDER BY a.created_at DESC
        `).all(req.params.id, appId)
      : db.prepare(`
          SELECT a.id, a.job_id, a.user_id, u.username AS user_name, a.app_id, a.category, a.file_url, a.mime_enc, a.meta_enc, a.created_at
          FROM job_attachments a JOIN users u ON u.id = a.user_id
          WHERE a.job_id = ? ORDER BY a.created_at DESC
        `).all(req.params.id);
    res.json(rows);
  });

  app.post('/api/v2/jobs/:id/attachments', ...session, requireJobAccess, receiptUpload.single('file'), (req: any, res) => {
    try {
      if (!req.file) throw new ValidationError('Encrypted attachment file is required');
      const b = req.body ?? {};
      const id = isUuid(b.id) ? b.id : crypto.randomUUID();
      const appId = typeof b.app_id === 'string' && APP_ID_RE.test(b.app_id) ? b.app_id : 'core';
      const category = typeof b.category === 'string' && CATEGORY_RE.test(b.category) ? b.category : 'general';
      const mimeEnc = b.mime_enc ? envelope(b.mime_enc, 'mime_enc', 4096) : null;
      const metaEnc = b.meta_enc ? envelope(b.meta_enc, 'meta_enc', 16384) : null;
      const fileUrl = `/uploads/${req.file.filename}`;

      db.prepare(`
        INSERT INTO job_attachments (id, job_id, user_id, app_id, category, file_url, mime_enc, meta_enc)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, req.params.id, req.user.id, appId, category, fileUrl, mimeEnc, metaEnc);

      const created = db.prepare(`
        SELECT a.id, a.job_id, a.user_id, u.username AS user_name, a.app_id, a.category, a.file_url, a.mime_enc, a.meta_enc, a.created_at
        FROM job_attachments a JOIN users u ON u.id = a.user_id WHERE a.id = ?
      `).get(id);
      io.to(req.params.id).emit('job_attachment_added', created);
      res.json(created);
    } catch (err) {
      removeTempFile(req.file);
      badRequest(res, err);
    }
  });

  app.get('/api/v2/attachments/:filename', ...session, (req: any, res) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || filename !== req.params.filename || filename.includes('..')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const row = db.prepare('SELECT job_id FROM job_attachments WHERE file_url = ?').get(`/uploads/${filename}`) as any;
    if (!row || !getJobAccess(row.job_id, req.user.id)) return res.status(404).json({ error: 'Attachment not found' });
    const abs = path.join(UPLOADS_DIR, filename);
    if (!fs.existsSync(abs)) return res.status(404).json({ error: 'Attachment file missing' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(abs);
  });

  app.delete('/api/v2/jobs/:id/attachments/:attachmentId', ...session, requireJobAccess, (req: any, res) => {
    const row = db.prepare('SELECT id, user_id, file_url FROM job_attachments WHERE id = ? AND job_id = ?')
      .get(req.params.attachmentId, req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'Attachment not found' });
    if (!req.isJobOwner && row.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the uploader or job owner can delete this attachment' });
    }
    db.prepare('DELETE FROM job_attachments WHERE id = ?').run(row.id);
    removeReceiptFile(row.file_url);
    io.to(req.params.id).emit('job_attachment_deleted', { id: row.id, job_id: req.params.id });
    res.json({ success: true });
  });

  // ── Generic E2EE App Records (`/api/v2/app-records`) ──────────────────────
  app.get('/api/v2/app-records', ...session, (req: any, res) => {
    const appId = String(req.query.app_id || '').trim();
    const scopeType = String(req.query.scope_type || '').trim();
    const scopeId = String(req.query.scope_id || '').trim();
    const recordType = typeof req.query.record_type === 'string' && req.query.record_type.trim()
      ? req.query.record_type.trim()
      : null;

    if (!APP_ID_RE.test(appId)) return res.status(400).json({ error: 'Valid app_id is required' });
    if (!['job', 'org', 'user'].includes(scopeType)) return res.status(400).json({ error: 'scope_type must be job, org, or user' });
    if (!scopeId) return res.status(400).json({ error: 'scope_id is required' });
    if (recordType && !RECORD_TYPE_RE.test(recordType)) return res.status(400).json({ error: 'Invalid record_type' });

    const access = canAccessScope(scopeType, scopeId, req.user.id);
    if (!access.ok) return res.status(403).json({ error: 'Access denied for this scope' });

    const rows = recordType
      ? db.prepare(`
          SELECT id, app_id, record_type, scope_type, scope_id, user_id, enc, created_at, updated_at
          FROM app_records WHERE app_id = ? AND scope_type = ? AND scope_id = ? AND record_type = ?
          ORDER BY updated_at DESC
        `).all(appId, scopeType, scopeId, recordType)
      : db.prepare(`
          SELECT id, app_id, record_type, scope_type, scope_id, user_id, enc, created_at, updated_at
          FROM app_records WHERE app_id = ? AND scope_type = ? AND scope_id = ?
          ORDER BY updated_at DESC
        `).all(appId, scopeType, scopeId);
    res.json(rows);
  });

  app.put('/api/v2/app-records/:id', ...session, (req: any, res) => {
    try {
      const id = String(req.params.id || '');
      if (!isUuid(id)) throw new ValidationError('id must be a UUID');
      const b = req.body ?? {};
      const appId = String(b.app_id || '').trim();
      const recordType = String(b.record_type || '').trim();
      const scopeType = String(b.scope_type || '').trim();
      const scopeId = String(b.scope_id || '').trim();

      if (!APP_ID_RE.test(appId)) throw new ValidationError('Invalid app_id');
      if (!RECORD_TYPE_RE.test(recordType)) throw new ValidationError('Invalid record_type');
      if (!['job', 'org', 'user'].includes(scopeType)) throw new ValidationError('scope_type must be job, org, or user');
      if (!scopeId) throw new ValidationError('scope_id is required');
      const enc = envelope(b.enc, 'enc', MAX_APP_RECORD_CHARS);

      const access = canAccessScope(scopeType, scopeId, req.user.id);
      if (!access.ok) return res.status(403).json({ error: 'Access denied for this scope' });

      const existing = db.prepare('SELECT app_id, scope_type, scope_id, user_id FROM app_records WHERE id = ?').get(id) as any;
      if (existing) {
        if (existing.app_id !== appId || existing.scope_type !== scopeType || existing.scope_id !== scopeId) {
          return res.status(409).json({ error: 'Record ID belongs to a different scope' });
        }
      }

      db.prepare(`
        INSERT INTO app_records (id, app_id, record_type, scope_type, scope_id, user_id, enc, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          record_type = excluded.record_type,
          enc = excluded.enc,
          updated_at = CURRENT_TIMESTAMP
      `).run(id, appId, recordType, scopeType, scopeId, req.user.id, enc);

      const saved = db.prepare('SELECT id, app_id, record_type, scope_type, scope_id, user_id, enc, created_at, updated_at FROM app_records WHERE id = ?').get(id);
      res.json(saved);
    } catch (err) { badRequest(res, err); }
  });

  app.delete('/api/v2/app-records/:id', ...session, (req: any, res) => {
    const row = db.prepare('SELECT id, scope_type, scope_id, user_id FROM app_records WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'Record not found' });
    const access = canAccessScope(row.scope_type, row.scope_id, req.user.id);
    if (!access.ok || (!access.isOwnerOrAdmin && row.user_id !== req.user.id)) {
      return res.status(403).json({ error: 'Not permitted to delete this record' });
    }
    db.prepare('DELETE FROM app_records WHERE id = ?').run(row.id);
    res.json({ success: true });
  });
}
