import * as C from './crypto';
import { api, ensureJobKeys, getJobKey, requireJobKey } from './session';
import { uuid } from './store';

export interface AttachmentItem {
  id: string;
  job_id: string;
  user_id: string;
  user_name: string;
  app_id: string;
  category: string;
  file_url: string;
  mime: string;
  caption: string;
  filename: string;
  taken_at?: string;
  vehicleId?: string;
  vehicleLabel?: string;
  created_at: string;
  locked?: boolean;
}

async function decryptAttachmentRow(r: any): Promise<AttachmentItem> {
  const key = await getJobKey(r.job_id);
  let mime = 'image/jpeg';
  let caption = '';
  let filename = '';
  let taken_at: string | undefined;
  let vehicleId: string | undefined;
  let vehicleLabel: string | undefined;

  if (!key) {
    return {
      id: r.id,
      job_id: r.job_id,
      user_id: r.user_id,
      user_name: r.user_name || '',
      app_id: r.app_id || 'core',
      category: r.category || 'general',
      file_url: r.file_url,
      mime: 'application/octet-stream',
      caption: '',
      filename: '',
      created_at: r.created_at,
      locked: true,
    };
  }

  if (r.mime_enc) {
    try { mime = await C.decryptJson<string>(key, r.mime_enc, C.aad.attachmentMime(r.job_id, r.id)); } catch { /* default */ }
  }
  if (r.meta_enc) {
    try {
      const meta = await C.decryptJson<{ caption?: string; filename?: string; taken_at?: string; vehicleId?: string; vehicleLabel?: string; extra?: Record<string, any> }>(key, r.meta_enc, C.aad.attachmentMeta(r.job_id, r.id));
      if (typeof meta?.caption === 'string') caption = meta.caption;
      if (typeof meta?.filename === 'string') filename = meta.filename;
      if (typeof meta?.taken_at === 'string') taken_at = meta.taken_at;
      const vid = typeof meta?.vehicleId === 'string' ? meta.vehicleId.trim() : typeof meta?.extra?.vehicleId === 'string' ? meta.extra.vehicleId.trim() : '';
      const vLabel = typeof meta?.vehicleLabel === 'string' ? meta.vehicleLabel.trim() : typeof meta?.extra?.vehicleLabel === 'string' ? meta.extra.vehicleLabel.trim() : '';
      if (vid) vehicleId = vid;
      if (vLabel) vehicleLabel = vLabel;
    } catch { /* default */ }
  }

  return {
    id: r.id,
    job_id: r.job_id,
    user_id: r.user_id,
    user_name: r.user_name || '',
    app_id: r.app_id || 'core',
    category: r.category || 'general',
    file_url: r.file_url,
    mime,
    caption,
    filename,
    taken_at,
    ...(vehicleId ? { vehicleId } : {}),
    ...(vehicleLabel ? { vehicleLabel } : {}),
    created_at: r.created_at,
  };
}

/** Lists all encrypted attachments across all jobs the user can access (including archived jobs). */
export async function listAllAttachments(appId?: string): Promise<AttachmentItem[]> {
  await ensureJobKeys();
  const qs = appId ? `?app_id=${encodeURIComponent(appId)}` : '';
  const rows = await api<any[]>('GET', `/api/v2/attachments${qs}`);
  return Promise.all((rows || []).map(decryptAttachmentRow));
}

/** Lists all encrypted attachments for a single job (works on both active and archived jobs). */
export async function listJobAttachments(jobId: string, appId?: string): Promise<AttachmentItem[]> {
  await ensureJobKeys();
  const qs = appId ? `?app_id=${encodeURIComponent(appId)}` : '';
  const rows = await api<any[]>('GET', `/api/v2/jobs/${encodeURIComponent(jobId)}/attachments${qs}`);
  return Promise.all((rows || []).map(decryptAttachmentRow));
}

/** Downloads and decrypts an attachment into an in-memory Blob + object URL (caller must revoke URL). */
export async function decryptAttachmentUrl(item: AttachmentItem): Promise<{ url: string; blob: Blob; mime: string }> {
  const key = await requireJobKey(item.job_id);
  const filename = item.file_url.split('/').pop() || '';
  if (!filename) throw new Error('Missing attachment filename');
  const res = await api<Response>('GET', `/api/v2/attachments/${encodeURIComponent(filename)}`, { raw: true });
  if (!res.ok) throw new Error(`Failed to download attachment (${res.status})`);
  const sealed = new Uint8Array(await res.arrayBuffer());
  const plain = await C.open(await C.cachedAesKey(key), sealed);
  const mime = item.mime || 'image/jpeg';
  const blob = new Blob([plain], { type: mime });
  return { url: URL.createObjectURL(blob), blob, mime };
}

/** Encrypts and uploads a file directly from GlassExpense (`app_id: 'core'`). */
export async function uploadJobAttachment(
  jobId: string,
  file: File,
  opts: { category?: string; caption?: string; vehicleId?: string; vehicleLabel?: string } = {},
): Promise<AttachmentItem> {
  const key = await requireJobKey(jobId);
  const id = uuid();
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  const sealed = await C.seal(await C.cachedAesKey(key), rawBytes);
  const mime = file.type || 'image/jpeg';
  const vehicleId = opts.vehicleId?.trim().slice(0, 64) || undefined;
  const vehicleLabel = opts.vehicleLabel?.trim().slice(0, 120) || undefined;
  const meta = {
    caption: opts.caption?.trim() || undefined,
    filename: file.name || 'attachment.jpg',
    taken_at: new Date().toISOString(),
    ...(vehicleId ? { vehicleId } : {}),
    ...(vehicleLabel ? { vehicleLabel } : {}),
  };

  const form = new FormData();
  form.append('id', id);
  form.append('app_id', 'core');
  form.append('category', opts.category || 'general');
  form.append('mime_enc', await C.encryptJson(key, mime, C.aad.attachmentMime(jobId, id)));
  form.append('meta_enc', await C.encryptJson(key, meta, C.aad.attachmentMeta(jobId, id)));
  form.append('file', new Blob([sealed], { type: 'application/octet-stream' }), 'attachment.bin');

  const created = await api<any>('POST', `/api/v2/jobs/${encodeURIComponent(jobId)}/attachments`, { form });
  return decryptAttachmentRow(created);
}

/** Deletes an attachment from a job (uploader or job owner only). */
export async function deleteJobAttachment(jobId: string, attachmentId: string): Promise<void> {
  await api('DELETE', `/api/v2/jobs/${encodeURIComponent(jobId)}/attachments/${encodeURIComponent(attachmentId)}`);
}

/** Human-friendly display name for an attachment's source `app_id`. */
export function formatAppSourceLabel(appId: string, addonMap?: Record<string, string>): string {
  if (!appId || appId === 'core') return 'GlassExpense';
  if (addonMap?.[appId]) return addonMap[appId];
  if (appId === 'automotive') return 'GE Automotive';
  return appId
    .split(/[-_]/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}
