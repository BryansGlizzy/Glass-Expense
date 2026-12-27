import * as C from '../e2ee/crypto';
import { api, requireJobKey } from '../e2ee/session';
import { parseJpeg, type PdfLogo } from './logo';

export interface LoadedJobPhoto {
  id: string;
  category: string;
  caption: string;
  mime: string;
  url: string;
  blob: Blob;
  created_at: string;
  vehicleId?: string;
  vehicleLabel?: string;
}

/**
 * Loads and decrypts all image attachments (e.g. GE-Automotive Before/During/After/Diagnostic/VIN/Plate photos)
 * for a job using the job's E2EE key. Caller must revoke each `url` when done.
 */
export async function loadJobPhotos(jobId: string): Promise<LoadedJobPhoto[]> {
  let key: Uint8Array;
  try { key = await requireJobKey(jobId); } catch { return []; }
  let rows: any[];
  try { rows = await api<any[]>('GET', `/api/v2/jobs/${jobId}/attachments`); } catch { return []; }
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const aes = await C.cachedAesKey(key);
  const out: LoadedJobPhoto[] = [];
  for (const r of rows.slice(0, 24)) {
    try {
      let mime = 'image/jpeg';
      let caption = '';
      let vehicleId: string | undefined;
      let vehicleLabel: string | undefined;
      if (r.mime_enc) {
        try { mime = await C.decryptJson<string>(key, r.mime_enc, C.aad.attachmentMime(jobId, r.id)); } catch { /* default */ }
      }
      if (!mime.startsWith('image/')) continue;
      if (r.meta_enc) {
        try {
          const meta = await C.decryptJson<{ caption?: string; vehicleId?: string; vehicleLabel?: string; extra?: Record<string, any> }>(key, r.meta_enc, C.aad.attachmentMeta(jobId, r.id));
          caption = typeof meta?.caption === 'string' ? meta.caption : '';
          const vid = typeof meta?.vehicleId === 'string' ? meta.vehicleId.trim() : typeof meta?.extra?.vehicleId === 'string' ? meta.extra.vehicleId.trim() : '';
          const vLabel = typeof meta?.vehicleLabel === 'string' ? meta.vehicleLabel.trim() : typeof meta?.extra?.vehicleLabel === 'string' ? meta.extra.vehicleLabel.trim() : '';
          if (vid) vehicleId = vid;
          if (vLabel) vehicleLabel = vLabel;
        } catch { /* ignore */ }
      }
      const filename = String(r.file_url || '').split('/').pop() || '';
      if (!filename) continue;
      const res = await api<Response>('GET', `/api/v2/attachments/${encodeURIComponent(filename)}`, { raw: true });
      if (!res.ok) continue;
      const sealed = new Uint8Array(await res.arrayBuffer());
      const plain = await C.open(aes, sealed);
      const blob = new Blob([plain], { type: mime });
      out.push({
        id: r.id,
        category: String(r.category || 'general'),
        caption,
        mime,
        url: URL.createObjectURL(blob),
        blob,
        created_at: String(r.created_at || ''),
        ...(vehicleId ? { vehicleId } : {}),
        ...(vehicleLabel ? { vehicleLabel } : {}),
      });
    } catch { /* skip unreadable attachment */ }
  }
  return out;
}

/** Converts a decrypted photo Blob into compact baseline JPEG bytes ready for `generateSheetPdf` (`/DCTDecode`). */
export async function photoBlobToPdfImage(blob: Blob, maxDim = 800, quality = 0.78): Promise<PdfLogo | null> {
  const imgUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = imgUrl;
    });
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const jpegBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!jpegBlob) return null;
    const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    const info = parseJpeg(bytes);
    if (!info || (info.components !== 1 && info.components !== 3)) return null;
    return { bytes, width: info.width, height: info.height, components: info.components as 1 | 3 };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}
