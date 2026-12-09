import type { Express } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import db from '../db.js';
import { DATA_DIR, DB_PATH, ROOT_DIR, UPLOADS_DIR, IS_SAAS } from '../config.js';
import { EMAIL_RE, ValidationError, oneOf, sha256, str } from '../security.js';
import { authenticateToken, requireSession, requireAdmin, licenseLimiter, removeReceiptFile, PLANS } from '../middleware.js';
import { isInstanceUnlocked } from '../helpers.js';

const execFileAsync = promisify(execFile);
let lastUpdateTriggerAt = 0;

// Admin API: interactive session + admin flag required; API keys are never accepted here.
const adminOnly = [authenticateToken, requireSession, requireAdmin];

export function registerAdminRoutes(app: Express) {
  app.get('/api/admin/users', ...adminOnly, (req: any, res) => {
    res.json(db.prepare('SELECT id, username, email, plan, is_admin, can_install_addons, created_at, e2ee_version FROM users ORDER BY created_at DESC').all());
  });

  // Admins can change an account's email, plan, and custom-addon install permission. They cannot set passwords.
  app.patch('/api/admin/users/:id', ...adminOnly, (req: any, res) => {
    try {
      const userId = req.params.id;
      if (!db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) return res.status(404).json({ error: 'User not found' });
      const email = req.body?.email ? str(req.body.email, 'Email', { max: 254 }) : null;
      if (email && !EMAIL_RE.test(email)) throw new ValidationError('Email address is not valid');
      const plan = req.body?.plan ? oneOf(req.body.plan, 'Plan', PLANS) : null;
      const canInstallAddons = typeof req.body?.can_install_addons === 'boolean' ? req.body.can_install_addons : null;
      if (req.body?.password) throw new ValidationError('Passwords cannot be set by an administrator. Ask the user to use "Forgot password".');

      if (email) {
        if (db.prepare('SELECT 1 FROM users WHERE LOWER(email) = LOWER(?) AND id != ?').get(email, userId)) {
          return res.status(400).json({ error: 'Email update failed, possibly already exists.' });
        }
        db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
      }
      if (plan) db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan, userId);
      if (canInstallAddons !== null) {
        db.prepare('UPDATE users SET can_install_addons = ? WHERE id = ?').run(canInstallAddons ? 1 : 0, userId);
      }
      res.json({ success: true });
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      console.error('Admin update user error:', err);
      res.status(500).json({ error: 'Failed to update user' });
    }
  });

  app.delete('/api/admin/users/:id', ...adminOnly, (req: any, res) => {
    const userId = req.params.id;
    if (req.user.id === userId) return res.status(400).json({ error: 'Cannot delete your own admin account.' });

    try {
      const receiptUrls: string[] = [];
      db.transaction(() => {
        const jobIds = (db.prepare('SELECT id FROM jobs WHERE created_by = ?').all(userId) as any[]).map(j => j.id);
        const collect = (sql: string, ...params: any[]) =>
          (db.prepare(sql).all(...params) as any[]).forEach(e => e.receipt_url && receiptUrls.push(e.receipt_url));

        if (jobIds.length > 0) {
          const ph = jobIds.map(() => '?').join(',');
          collect(`SELECT receipt_url FROM expenses WHERE job_id IN (${ph})`, ...jobIds);
          db.prepare(`DELETE FROM invoices WHERE job_id IN (${ph})`).run(...jobIds);
          db.prepare(`DELETE FROM wishlist_items WHERE job_id IN (${ph})`).run(...jobIds);
          db.prepare(`DELETE FROM subscriptions WHERE job_id IN (${ph})`).run(...jobIds);
          db.prepare(`DELETE FROM job_users WHERE job_id IN (${ph})`).run(...jobIds);
          db.prepare(`DELETE FROM expenses WHERE job_id IN (${ph})`).run(...jobIds);
          db.prepare('DELETE FROM jobs WHERE created_by = ?').run(userId);
        }
        collect('SELECT receipt_url FROM expenses WHERE user_id = ?', userId);
        db.prepare('DELETE FROM expenses WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM invoices WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM wishlist_items WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM tags WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM api_keys WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM job_users WHERE user_id = ?').run(userId);
        // license_keys.activated_by has no ON DELETE action; keep the key row but detach it.
        db.prepare('UPDATE license_keys SET activated_by = NULL WHERE activated_by = ?').run(userId);
        db.prepare('DELETE FROM users WHERE id = ?').run(userId);
      })();
      receiptUrls.forEach(removeReceiptFile); // files are removed only after the DB transaction commits
      res.json({ success: true });
    } catch (err: any) {
      console.error('Delete User Error:', err);
      res.status(500).json({ error: 'Failed to delete user' });
    }
  });

  app.get('/api/admin/stats', ...adminOnly, (req: any, res) => {
    const count = (t: string) => (db.prepare(`SELECT COUNT(*) as count FROM ${t}`).get() as any).count;
    let dbSize = 0, uploadsSize = 0;
    try { if (fs.existsSync(DB_PATH)) dbSize = fs.statSync(DB_PATH).size; } catch {}
    try { for (const f of fs.readdirSync(UPLOADS_DIR)) uploadsSize += fs.statSync(path.join(UPLOADS_DIR, f)).size; } catch {}
    res.json({
      users: count('users'), jobs: count('jobs'), expenses: count('expenses'),
      dbSizeBytes: dbSize, uploadsSizeBytes: uploadsSize,
      isSaaSMode: IS_SAAS, isUnlocked: !IS_SAAS ? isInstanceUnlocked() : false,
    });
  });

  app.get('/api/admin/config', ...adminOnly, (req: any, res) => {
    res.json(db.prepare('SELECT key_name, value FROM saas_settings').all());
  });

  app.patch('/api/admin/config', ...adminOnly, (req: any, res) => {
    const settings = req.body;
    if (!Array.isArray(settings) || settings.length > 100) return res.status(400).json({ error: 'Expected array of settings' });
    const stmt = db.prepare('UPDATE saas_settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key_name = ?');
    try {
      db.transaction(() => {
        for (const setting of settings) {
          if (typeof setting?.key_name !== 'string' || setting.value === undefined) continue;
          const value = String(setting.value);
          if (!/^\d{1,6}$/.test(value)) throw new ValidationError(`Invalid value for ${setting.key_name}`);
          stmt.run(value, setting.key_name);
        }
      })();
    } catch (err: any) {
      if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
    res.json({ success: true });
  });

  app.get('/api/admin/licenses', ...adminOnly, (req: any, res) => {
    res.json(db.prepare(`SELECT l.*, u.username as activator_username FROM license_keys l
                         LEFT JOIN users u ON l.activated_by = u.id ORDER BY l.created_at DESC`).all());
  });

  app.post('/api/admin/license/generate', ...adminOnly, (req: any, res) => {
    let plan: typeof PLANS[number];
    try { plan = oneOf(req.body?.plan, 'Plan', PLANS); } catch (err: any) { return res.status(400).json({ error: err.message }); }
    const rawKey = `sk_${crypto.randomBytes(16).toString('hex')}`;
    db.prepare("INSERT INTO license_keys (id, key_hash, plan, status) VALUES (?, ?, ?, 'unused')").run(uuidv4(), sha256(rawKey), plan);
    res.json({ success: true, key: rawKey }); // returned once
  });

  app.delete('/api/admin/license/:id', ...adminOnly, (req: any, res) => {
    db.prepare('DELETE FROM license_keys WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  });

  // License key lifecycle: unused -> active (activated locally) | remote_used (verified by a community instance)
  app.post('/api/license/activate', licenseLimiter, authenticateToken, requireSession, (req: any, res) => {
    const key = req.body?.key;
    if (typeof key !== 'string' || !key || key.length > 128) return res.status(400).json({ error: 'License key required' });
    const license = db.prepare('SELECT * FROM license_keys WHERE key_hash = ?').get(sha256(key)) as any;
    if (!license) return res.status(400).json({ error: 'Invalid license key' });

    const claimed = db.transaction(() => {
      const r = db.prepare("UPDATE license_keys SET status = 'active', activated_at = CURRENT_TIMESTAMP, activated_by = ? WHERE id = ? AND status = 'unused'")
        .run(req.user.id, license.id);
      if (r.changes === 0) return false;
      db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(license.plan, req.user.id);
      return true;
    })();
    if (!claimed) return res.status(400).json({ error: 'License key has already been used' });
    res.json({ success: true, plan: license.plan });
  });

  app.post('/api/license/remote-verify', licenseLimiter, (req: any, res) => {
    const key = req.body?.key;
    if (typeof key !== 'string' || !key || key.length > 128) return res.status(400).json({ error: 'License key required' });
    const license = db.prepare('SELECT * FROM license_keys WHERE key_hash = ?').get(sha256(key)) as any;
    if (!license) return res.status(400).json({ error: 'Invalid license key' });
    const r = db.prepare("UPDATE license_keys SET status = 'remote_used', activated_at = CURRENT_TIMESTAMP, activated_by = NULL WHERE id = ? AND status = 'unused'").run(license.id);
    if (r.changes === 0) return res.status(400).json({ error: 'License key has already been used' });
    res.json({ success: true, plan: license.plan });
  });

  // ── Bare-Metal Server Updater (`./scripts/update.sh` via detached systemd-run) ──
  const updateScriptPath = path.join(ROOT_DIR, 'scripts', 'update.sh');
  const updateLogPath = path.join(DATA_DIR, 'update.log');
  const gitBranch = /^[a-zA-Z0-9._/-]{1,64}$/.test(process.env.UPDATE_BRANCH || '') ? process.env.UPDATE_BRANCH! : 'main';

  const readLogTail = (): string => {
    try {
      if (!fs.existsSync(updateLogPath)) return '';
      const raw = fs.readFileSync(updateLogPath, 'utf8');
      return raw.split('\n').slice(-40).join('\n').trim();
    } catch { return ''; }
  };

  app.get('/api/admin/server-update/status', ...adminOnly, async (req: any, res) => {
    const scriptExists = fs.existsSync(updateScriptPath);
    const isGitRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
    let currentCommit: string | null = null;
    let commitsBehind: number | null = null;
    let latestCommit: string | null = null;
    let latestMessage: string | null = null;
    let checkError: string | null = null;

    if (isGitRepo) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, timeout: 5_000 });
        currentCommit = stdout.trim() || null;
      } catch { /* ignore */ }

      if (req.query.check === '1') {
        try {
          await execFileAsync('git', ['fetch', 'origin', gitBranch], { cwd: ROOT_DIR, timeout: 20_000 });
          const { stdout: countOut } = await execFileAsync('git', ['rev-list', '--count', `HEAD..origin/${gitBranch}`], { cwd: ROOT_DIR, timeout: 5_000 });
          commitsBehind = Number.parseInt(countOut.trim(), 10) || 0;
          const { stdout: latestOut } = await execFileAsync('git', ['log', '-1', '--format=%h|%s', `origin/${gitBranch}`], { cwd: ROOT_DIR, timeout: 5_000 });
          const [hash, ...rest] = latestOut.trim().split('|');
          latestCommit = hash || null;
          latestMessage = rest.join('|') || null;
        } catch (err: any) {
          checkError = err?.message || 'Failed to check git origin';
        }
      }
    }

    res.json({
      supported: scriptExists && isGitRepo && process.platform === 'linux',
      scriptExists,
      isGitRepo,
      platform: process.platform,
      branch: gitBranch,
      currentCommit,
      commitsBehind,
      latestCommit,
      latestMessage,
      checkError,
      lastLog: readLogTail(),
    });
  });

  app.post('/api/admin/server-update/run', ...adminOnly, async (req: any, res) => {
    if (!fs.existsSync(updateScriptPath)) {
      return res.status(404).json({ error: 'scripts/update.sh not found on this server.' });
    }
    if (!fs.existsSync(path.join(ROOT_DIR, '.git'))) {
      return res.status(400).json({ error: 'This deployment is not a git checkout; update via Docker or git manually.' });
    }
    if (Date.now() - lastUpdateTriggerAt < 90_000) {
      return res.status(429).json({ error: 'A server update was already triggered recently. Wait for it to complete.' });
    }

    let currentCommit: string | null = null;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, timeout: 5_000 });
      currentCommit = stdout.trim() || null;
    } catch { /* ignore */ }

    const stamp = new Date().toISOString();
    try {
      fs.writeFileSync(updateLogPath, `=== Web UI Update triggered by ${req.user.username} at ${stamp} ===\n`, 'utf8');
    } catch { /* ignore */ }

    // Launch update.sh in its own transient systemd unit so `systemctl stop glassexpense`
    // inside update.sh never kills the updater process in this service's cgroup.
    const unitName = `glassexpense-web-update-${Date.now()}`;
    const envArgs = [
      `--setenv=APP_DIR=${ROOT_DIR}`,
      `--setenv=BRANCH=${gitBranch}`,
      ...(process.env.SERVICE ? [`--setenv=SERVICE=${process.env.SERVICE}`] : []),
    ];
    const systemdArgs = [
      '--collect',
      `--unit=${unitName}`,
      `--property=StandardOutput=append:${updateLogPath}`,
      `--property=StandardError=append:${updateLogPath}`,
      ...envArgs,
      '/bin/bash',
      updateScriptPath,
    ];

    try {
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      const cmd = isRoot ? 'systemd-run' : 'sudo';
      const args = isRoot ? systemdArgs : ['-n', 'systemd-run', ...systemdArgs];

      await new Promise<void>((resolve, reject) => {
        const child = spawn(cmd, args, {
          cwd: ROOT_DIR,
          detached: true,
          stdio: 'ignore',
        });
        child.on('error', reject);
        // systemd-run exits immediately once the transient unit is queued
        child.on('spawn', () => {
          child.unref();
          resolve();
        });
      });

      lastUpdateTriggerAt = Date.now();
      res.json({ started: true, currentCommit, estimatedSeconds: 120, unit: unitName });
    } catch (err: any) {
      res.status(500).json({
        error: err?.code === 'ENOENT'
          ? 'systemd-run is not available on this host (Web UI update requires bare-metal Linux with systemd).'
          : (err?.message || 'Failed to start scripts/update.sh'),
      });
    }
  });
}
