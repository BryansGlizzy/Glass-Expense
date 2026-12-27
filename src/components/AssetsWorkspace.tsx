import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import {
  Archive, Camera, Download, ExternalLink, FileText, Image as ImageIcon,
  Loader2, Lock, Plus, Puzzle, Search, Trash2, X,
} from 'lucide-react';
import {
  deleteJobAttachment, decryptAttachmentUrl, formatAppSourceLabel,
  listAllAttachments, listJobAttachments, uploadJobAttachment, type AttachmentItem,
} from '../e2ee/attachments';
import { fetchAddonList } from '../addons/registry';
import { useAuth } from '../context/AuthContext';

export interface AssetJobSummary {
  id: string;
  title: string;
  invoice_number?: string | null;
  is_archived?: number | boolean;
  created_by?: string;
}

interface AssetsWorkspaceProps {
  /** Pass `jobId` to scope to a single job (e.g. inside Job Detail's Media tab); omit for the global Assets library. */
  jobId?: string;
  jobs: AssetJobSummary[];
  /** Optional callback whenever the attachment count changes (used by Job.tsx badge). */
  onCountChange?: (count: number) => void;
}

const UPLOAD_CATEGORIES = ['general', 'before', 'during', 'after', 'diagnostic', 'vin', 'plate'];

export default function AssetsWorkspace({ jobId, jobs, onCountChange }: AssetsWorkspaceProps) {
  const { user } = useAuth();
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const [addonNames, setAddonNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Filters
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [archiveFilter, setArchiveFilter] = useState<'all' | 'active' | 'archived'>('all');

  // Decrypted thumbnail object URLs
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const thumbUrlsRef = useRef<Record<string, string>>({});
  const decryptingRef = useRef<Set<string>>(new Set());

  // Lightbox preview
  const [preview, setPreview] = useState<{ item: AttachmentItem; url: string; mime: string } | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  // Direct upload (single-job mode)
  const [uploading, setUploading] = useState(false);
  const [uploadCat, setUploadCat] = useState('general');
  const [uploadCaption, setUploadCaption] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const jobMap = useMemo(() => {
    const m: Record<string, AssetJobSummary> = {};
    for (const j of jobs) m[j.id] = j;
    return m;
  }, [jobs]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [list, addonInfo] = await Promise.all([
        jobId ? listJobAttachments(jobId) : listAllAttachments(),
        fetchAddonList().catch(() => ({ addons: [] as any[], canManage: false })),
      ]);
      const names: Record<string, string> = {};
      for (const a of addonInfo.addons || []) names[a.id] = a.name;
      setAddonNames(names);
      setItems(list);
      onCountChange?.(list.length);
    } catch (e: any) {
      setError(e?.message || 'Failed to load attachments.');
    } finally {
      setLoading(false);
    }
  }, [jobId, onCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  // Revoke all decrypted object URLs on unmount
  useEffect(() => () => {
    (Object.values(thumbUrlsRef.current) as string[]).forEach(u => URL.revokeObjectURL(u));
    thumbUrlsRef.current = {};
  }, []);

  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPreview(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  const sources = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) set.add(it.app_id || 'core');
    return Array.from(set).sort();
  }, [items]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) set.add(it.category || 'general');
    return Array.from(set).sort();
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(it => {
      if (sourceFilter !== 'all' && (it.app_id || 'core') !== sourceFilter) return false;
      if (categoryFilter !== 'all' && (it.category || 'general') !== categoryFilter) return false;
      const job = jobMap[it.job_id];
      const archived = Boolean(job?.is_archived);
      if (!jobId && archiveFilter === 'active' && archived) return false;
      if (!jobId && archiveFilter === 'archived' && !archived) return false;
      if (q) {
        const sourceLabel = formatAppSourceLabel(it.app_id, addonNames).toLowerCase();
        const hay = [
          job?.title || '',
          job?.invoice_number || '',
          it.caption,
          it.filename,
          it.category,
          it.vehicleLabel || '',
          sourceLabel,
          it.user_name,
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, sourceFilter, categoryFilter, archiveFilter, search, jobMap, jobId, addonNames]);

  // Auto-decrypt visible image thumbnails (up to 24 at a time)
  useEffect(() => {
    let cancelled = false;
    const toLoad = filtered
      .filter(it => !it.locked && it.mime.startsWith('image/') && !thumbUrlsRef.current[it.id] && !decryptingRef.current.has(it.id))
      .slice(0, 24);
    if (toLoad.length === 0) return;

    (async () => {
      for (const it of toLoad) {
        if (cancelled) break;
        decryptingRef.current.add(it.id);
        try {
          const { url } = await decryptAttachmentUrl(it);
          if (cancelled) {
            URL.revokeObjectURL(url);
            break;
          }
          thumbUrlsRef.current[it.id] = url;
          setThumbUrls(prev => ({ ...prev, [it.id]: url }));
        } catch {
          // leave without thumbnail
        } finally {
          decryptingRef.current.delete(it.id);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [filtered]);

  const handleOpen = async (item: AttachmentItem) => {
    if (item.locked) return;
    const existing = thumbUrlsRef.current[item.id];
    if (existing) {
      setPreview({ item, url: existing, mime: item.mime });
      return;
    }
    setOpeningId(item.id);
    try {
      const { url, mime } = await decryptAttachmentUrl(item);
      thumbUrlsRef.current[item.id] = url;
      setThumbUrls(prev => ({ ...prev, [item.id]: url }));
      setPreview({ item, url, mime });
    } catch (e: any) {
      alert(e?.message || 'Failed to decrypt attachment.');
    } finally {
      setOpeningId(null);
    }
  };

  const handleDelete = async (item: AttachmentItem) => {
    if (!window.confirm('Delete this attachment permanently? This cannot be undone.')) return;
    try {
      await deleteJobAttachment(item.job_id, item.id);
      if (thumbUrlsRef.current[item.id]) {
        URL.revokeObjectURL(thumbUrlsRef.current[item.id]);
        delete thumbUrlsRef.current[item.id];
      }
      setItems(prev => {
        const next = prev.filter(x => x.id !== item.id);
        onCountChange?.(next.length);
        return next;
      });
      if (preview?.item.id === item.id) setPreview(null);
    } catch (e: any) {
      alert(e?.message || 'Failed to delete attachment.');
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !jobId) return;
    setUploading(true);
    setError('');
    try {
      const created = await uploadJobAttachment(jobId, file, { category: uploadCat, caption: uploadCaption });
      setItems(prev => {
        const next = [created, ...prev];
        onCountChange?.(next.length);
        return next;
      });
      setUploadCaption('');
    } catch (err: any) {
      setError(err?.message || 'Failed to upload attachment.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const canDelete = (item: AttachmentItem) => {
    const job = jobMap[item.job_id];
    return Boolean(user && (item.user_id === user.id || job?.created_by === user.id));
  };

  return (
    <div className="space-y-4">
      {/* Header / Upload Bar */}
      <div className="bg-[#1c172d]/60 border border-white/10 rounded-2xl p-4 space-y-3 backdrop-blur-md">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white flex items-center gap-2">
              <Camera className="w-4 h-4 text-[#7c3bed]" />
              {jobId ? 'Job Media & Attachments' : 'Encrypted Media & Assets'}
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-white/10 text-gray-300">
                {filtered.length}{filtered.length !== items.length ? ` / ${items.length}` : ''}
              </span>
            </h2>
            <p className="text-xs text-gray-400 mt-0.5">
              {jobId
                ? 'Photos and files attached to this job from GlassExpense and installed addons (E2EE under this job key).'
                : 'All encrypted job photos & files stored in GlassExpense across active and archived jobs, tagged by source addon.'}
            </p>
          </div>

          {jobId && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={uploadCat}
                onChange={(e) => setUploadCat(e.target.value)}
                className="bg-black/30 border border-white/10 rounded-xl px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none"
                aria-label="Attachment category"
              >
                {UPLOAD_CATEGORIES.map(c => (
                  <option key={c} value={c} className="bg-[#1c172d]">{c.toUpperCase()}</option>
                ))}
              </select>
              <input
                type="text"
                value={uploadCaption}
                onChange={(e) => setUploadCaption(e.target.value)}
                placeholder="Optional caption..."
                className="bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white placeholder-gray-500 w-36 sm:w-44 focus:outline-none"
              />
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,application/pdf"
                className="hidden"
                onChange={handleUpload}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-white text-xs font-medium transition-colors disabled:opacity-50"
              >
                {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                <span>{uploading ? 'Encrypting...' : 'Upload'}</span>
              </button>
            </div>
          )}
        </div>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/5">
          <div className="relative flex-1 min-w-[180px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={jobId ? 'Filter caption, category, source...' : 'Search job, caption, source...'}
              className="w-full bg-black/20 border border-white/10 rounded-xl pl-8 pr-3 py-1.5 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-[#7c3bed]/50"
            />
          </div>

          {/* Source filter */}
          {sources.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setSourceFilter('all')}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${sourceFilter === 'all' ? 'bg-[#7c3bed] text-white' : 'bg-white/5 text-gray-400 hover:text-white'}`}
              >
                All Sources
              </button>
              {sources.map(src => (
                <button
                  key={src}
                  type="button"
                  onClick={() => setSourceFilter(src)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${sourceFilter === src ? 'bg-[#7c3bed] text-white' : 'bg-white/5 text-gray-300 hover:text-white'}`}
                >
                  {src !== 'core' && <Puzzle className="w-3 h-3" />}
                  {formatAppSourceLabel(src, addonNames)}
                </button>
              ))}
            </div>
          )}

          {/* Active / Archived filter (global view only) */}
          {!jobId && (
            <div className="flex items-center gap-1">
              {(['all', 'active', 'archived'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setArchiveFilter(mode)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium capitalize transition-colors ${archiveFilter === mode ? 'bg-white/15 text-white' : 'bg-white/5 text-gray-400 hover:text-white'}`}
                >
                  {mode}
                </button>
              ))}
            </div>
          )}

          {/* Category filter */}
          {categories.length > 1 && (
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="bg-black/30 border border-white/10 rounded-xl px-2.5 py-1 text-xs text-gray-200 focus:outline-none"
              aria-label="Filter by category"
            >
              <option value="all" className="bg-[#1c172d]">All Categories</option>
              {categories.map(c => (
                <option key={c} value={c} className="bg-[#1c172d]">{c.toUpperCase()}</option>
              ))}
            </select>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-xs text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="py-12 flex items-center justify-center gap-2 text-sm text-gray-400">
          <Loader2 className="w-4 h-4 animate-spin text-[#7c3bed]" />
          <span>Loading encrypted attachments...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-[#1c172d]/40 border border-white/5 rounded-2xl p-10 text-center">
          <ImageIcon className="w-8 h-8 text-gray-500 mx-auto mb-2" />
          <p className="text-sm text-gray-300 font-medium">
            {items.length === 0 ? 'No media or attachments yet' : 'No attachments match your filters'}
          </p>
          <p className="text-xs text-gray-500 mt-1">
            {items.length === 0
              ? 'Photos uploaded from GE Automotive or directly inside a job appear here — even after a job is archived.'
              : 'Try clearing the search box or switching source/status filters.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map(item => {
            const job = jobMap[item.job_id];
            const isArchived = Boolean(job?.is_archived);
            const thumb = thumbUrls[item.id];
            const sourceLabel = formatAppSourceLabel(item.app_id, addonNames);
            const isImage = item.mime.startsWith('image/');
            return (
              <div
                key={item.id}
                className="group bg-[#1c172d]/60 border border-white/10 rounded-2xl overflow-hidden flex flex-col hover:border-[#7c3bed]/40 transition-colors"
              >
                {/* Thumbnail area */}
                <button
                  type="button"
                  disabled={item.locked || openingId === item.id}
                  onClick={() => void handleOpen(item)}
                  className="relative h-44 w-full bg-black/40 flex items-center justify-center overflow-hidden text-left disabled:cursor-not-allowed"
                >
                  {item.locked ? (
                    <div className="flex flex-col items-center gap-1.5 text-gray-500">
                      <Lock className="w-6 h-6" />
                      <span className="text-[11px]">Locked job</span>
                    </div>
                  ) : thumb && isImage ? (
                    <img src={thumb} alt={item.caption || item.category} className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform" />
                  ) : isImage ? (
                    <div className="flex flex-col items-center gap-1.5 text-gray-400">
                      <Loader2 className="w-5 h-5 animate-spin text-[#7c3bed]" />
                      <span className="text-[11px]">Decrypting...</span>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-1.5 text-gray-300">
                      <FileText className="w-8 h-8 text-[#7c3bed]" />
                      <span className="text-[11px] uppercase">{item.mime.split('/').pop() || 'FILE'}</span>
                    </div>
                  )}

                  {/* Top-left badges: source addon + category */}
                  <div className="absolute top-2 left-2 flex flex-wrap gap-1 max-w-[85%]">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold backdrop-blur-md border ${
                      item.app_id !== 'core'
                        ? 'bg-[#7c3bed]/85 text-white border-purple-300/30'
                        : 'bg-black/65 text-gray-200 border-white/15'
                    }`}>
                      {item.app_id !== 'core' && <Puzzle className="w-2.5 h-2.5" />}
                      {sourceLabel}
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase bg-black/65 text-gray-200 border border-white/15 backdrop-blur-md">
                      {item.category}
                    </span>
                    {item.vehicleLabel && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/80 text-white border border-sky-200/30 backdrop-blur-md">
                        {item.vehicleLabel}
                      </span>
                    )}
                  </div>

                  {isArchived && !jobId && (
                    <span className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/80 text-black">
                      <Archive className="w-2.5 h-2.5" />
                      Archived
                    </span>
                  )}
                </button>

                {/* Metadata & Actions */}
                <div className="p-3 flex-1 flex flex-col justify-between gap-2">
                  <div className="min-w-0">
                    {!jobId && (
                      <Link
                        to={`/jobs/${item.job_id}`}
                        className="text-xs font-semibold text-white hover:text-[#a78bfa] truncate block"
                        title={job?.title || item.job_id}
                      >
                        {job?.title || 'Job'}{job?.invoice_number ? ` · ${job.invoice_number}` : ''}
                      </Link>
                    )}
                    <p className="text-xs text-gray-300 truncate mt-0.5" title={item.caption || item.filename}>
                      {item.caption || item.filename || 'Untitled attachment'}
                    </p>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      {new Date(item.created_at).toLocaleDateString()} · {item.user_name || 'Member'}
                    </p>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/5">
                    <button
                      type="button"
                      disabled={item.locked || openingId === item.id}
                      onClick={() => void handleOpen(item)}
                      className="text-xs font-medium text-[#a78bfa] hover:text-white transition-colors disabled:opacity-40"
                    >
                      {openingId === item.id ? 'Decrypting...' : 'Inspect'}
                    </button>
                    {canDelete(item) && (
                      <button
                        type="button"
                        onClick={() => void handleDelete(item)}
                        aria-label="Delete attachment"
                        className="p-1 rounded-lg text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Mobile-safe Portal Lightbox Modal */}
      {preview && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[100] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPreview(null)}
        >
          <div
            className="bg-[#1c172d] border border-white/10 rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-white/10">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-white truncate">
                    {preview.item.caption || preview.item.filename || 'Attachment'}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#7c3bed]/30 text-purple-200 border border-[#7c3bed]/40">
                    {formatAppSourceLabel(preview.item.app_id, addonNames)}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase bg-white/10 text-gray-300">
                    {preview.item.category}
                  </span>
                  {preview.item.vehicleLabel && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/25 text-sky-200 border border-sky-400/30">
                      {preview.item.vehicleLabel}
                    </span>
                  )}
                </div>
                {jobMap[preview.item.job_id] && (
                  <Link
                    to={`/jobs/${preview.item.job_id}`}
                    onClick={() => setPreview(null)}
                    className="text-xs text-gray-400 hover:text-white inline-block mt-0.5"
                  >
                    Job: {jobMap[preview.item.job_id].title}
                    {jobMap[preview.item.job_id].is_archived ? ' (Archived)' : ''}
                  </Link>
                )}
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={preview.url}
                  download={preview.item.filename || `attachment-${preview.item.id.slice(0, 8)}.jpg`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/10 hover:bg-white/15 text-white transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  Save
                </a>
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/10 hover:bg-white/15 text-white transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open
                </a>
                {canDelete(preview.item) && (
                  <button
                    type="button"
                    onClick={() => void handleDelete(preview.item)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-red-500/15 hover:bg-red-500/25 text-red-300 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  aria-label="Close preview"
                  className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-black/40">
              {preview.mime === 'application/pdf' ? (
                <iframe src={preview.url} title="Decrypted PDF attachment" className="w-full h-[72vh] rounded-lg bg-white" />
              ) : (
                <img src={preview.url} alt={preview.item.caption || 'Decrypted attachment'} className="max-w-full max-h-[75vh] object-contain rounded-lg" />
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
