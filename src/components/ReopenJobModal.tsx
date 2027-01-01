import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { motion } from 'motion/react';
import { AlertTriangle, CopyPlus, RefreshCw, Sparkles, X } from 'lucide-react';
import { displayPhone, resolveJobIntake, vehiclesOfIntake, type JobIntake } from '../invoice/intake';
import { loadDeclarativeJobCards } from '../addons/sdk';
import type { AddonJobCardData } from '../addons/types';

export interface ReopenableJobLike {
  id: string;
  title: string;
  description?: string | null;
  client_name?: string | null;
  client_email?: string | null;
  client_phone?: string | null;
  client_address?: string | null;
  intake?: JobIntake | null;
  invoice_tag?: string | null;
  mode?: 'expense' | 'budget';
}

interface Props {
  job: ReopenableJobLike;
  token: string | null;
  onClose: () => void;
  onCreated: (newJob: any) => void;
}

const VEHICLE_FIELD_KEYS = new Set(['year', 'make', 'model', 'engine', 'vin', 'license_plate', 'mileage']);
const prettyKey = (k: string) => k.replace(/_/g, ' ').replace(/\b[a-z]/g, c => c.toUpperCase());

export default function ReopenJobModal({ job, token, onClose, onCreated }: Props) {
  const [title, setTitle] = useState(job.title || '');
  const [description, setDescription] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [addonCards, setAddonCards] = useState<Array<{ addonId: string; card: AddonJobCardData }>>([]);

  useEffect(() => {
    let alive = true;
    loadDeclarativeJobCards(job.id)
      .then(cards => { if (alive) setAddonCards(cards); })
      .catch(() => {});
    return () => { alive = false; };
  }, [job.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const intake = useMemo(() => resolveJobIntake(job), [job]);
  const vehicles = useMemo(() => vehiclesOfIntake(intake), [intake]);

  const clientName = job.client_name || intake.contact.name || '';
  const clientPhone = job.client_phone || (intake.contact.phone ? displayPhone(intake.contact.phone) : '');
  const clientEmail = job.client_email || intake.contact.email || '';
  const clientAddress = job.client_address || intake.location?.raw || '';

  const extraAddonFields = useMemo(() => {
    const out: Array<{ label: string; value: string }> = [];
    for (const [k, raw] of Object.entries(intake.fields ?? {})) {
      const v = typeof raw === 'string' ? raw.trim() : '';
      if (!v) continue;
      if (vehicles.length > 0 && VEHICLE_FIELD_KEYS.has(k)) continue;
      out.push({ label: prettyKey(k), value: v });
    }
    for (const [k, raw] of Object.entries(intake.extra ?? {})) {
      const v = typeof raw === 'string' ? raw.trim() : '';
      if (/^line\d+$/.test(k) || !v) continue;
      out.push({ label: prettyKey(k), value: v });
    }
    return out;
  }, [intake, vehicles.length]);

  const hasCarryOverPreview = Boolean(
    clientName || clientPhone || clientEmail || clientAddress
    || vehicles.length > 0 || extraAddonFields.length > 0 || addonCards.length > 0,
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !title.trim()) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(`/api/jobs/${job.id}/reopen`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim() || null,
          start_date: startDate || null,
          end_date: endDate || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || 'Failed to open as a new job.');
        return;
      }
      onCreated(data);
    } catch {
      setError('Network error while creating the new job.');
    } finally {
      setSubmitting(false);
    }
  };

  const isLimitError = /limit|upgrade|free tier/i.test(error);

  return (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm overflow-y-auto"
      onClick={() => { if (!submitting) onClose(); }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-[#1c172d] border border-white/10 rounded-3xl p-6 sm:p-8 w-full max-w-lg shadow-2xl my-auto"
      >
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <h2 className="text-xl sm:text-2xl font-bold text-white flex items-center gap-2.5">
              <CopyPlus className="w-6 h-6 text-[#7c3bed] shrink-0" />
              Open as New Job
            </h2>
            <p className="text-xs sm:text-sm text-gray-400 mt-1">
              Creates a blank new job prefilled with client and addon details while keeping this job archived.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close"
            className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-gray-400 hover:text-white transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="mb-5 p-3.5 bg-red-500/10 border border-red-500/25 rounded-2xl text-red-300 text-sm space-y-2.5">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            {isLimitError && (
              <Link
                to="/pricing"
                className="inline-block bg-red-500 hover:bg-red-600 text-white px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors"
              >
                View Pricing &amp; Upgrade
              </Link>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-1.5">New Job Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full bg-black/25 border border-white/10 rounded-xl px-4 py-2.5 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
              placeholder="Job title..."
              required
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-300 mb-1.5">Notes / Description (Optional)</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full bg-black/25 border border-white/10 rounded-xl px-4 py-2.5 text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50 min-h-[76px] resize-none text-sm"
              placeholder="Leave blank for a clean new job, or enter notes for this visit..."
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1.5">Start Date (Optional)</label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full bg-black/25 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1.5">End Date (Optional)</label>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="w-full bg-black/25 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
              />
            </div>
          </div>

          {/* Carry-over summary */}
          <div className="rounded-2xl border border-white/10 bg-black/25 p-4 space-y-2.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#a78bfa]">
              <Sparkles className="w-3.5 h-3.5" />
              Carried over into the new job
            </div>

            {hasCarryOverPreview ? (
              <div className="space-y-2 text-xs text-gray-300">
                {(clientName || clientPhone || clientEmail || clientAddress) && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                    {clientName && <div><span className="text-gray-500">Client:</span> {clientName}</div>}
                    {clientPhone && <div><span className="text-gray-500">Phone:</span> {clientPhone}</div>}
                    {clientEmail && <div className="truncate"><span className="text-gray-500">Email:</span> {clientEmail}</div>}
                    {clientAddress && <div className="truncate"><span className="text-gray-500">Address:</span> {clientAddress}</div>}
                  </div>
                )}

                {vehicles.length > 0 && (
                  <div className="space-y-1.5 pt-1 border-t border-white/5">
                    {vehicles.map((v, idx) => {
                      const summary = [v.year, v.make, v.model, v.engine].filter(Boolean).join(' ') || v.raw || `Vehicle ${idx + 1}`;
                      return (
                        <div key={v.id || idx} className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-white">{summary}</span>
                          {v.vin && (
                            <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 font-mono text-[11px] text-gray-300">
                              VIN: {v.vin}
                            </span>
                          )}
                          {v.licensePlate && (
                            <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 font-mono text-[11px] text-gray-300">
                              Plate: {v.licensePlate}
                            </span>
                          )}
                          {v.mileage && (
                            <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 font-mono text-[11px] text-gray-300">
                              {Number(v.mileage).toLocaleString()} mi
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {extraAddonFields.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-white/5">
                    {extraAddonFields.map((f, i) => (
                      <span key={i} className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[11px] text-gray-300">
                        <span className="text-gray-500">{f.label}:</span> {f.value}
                      </span>
                    ))}
                  </div>
                )}

                {addonCards.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-white/5">
                    {addonCards.map(({ addonId, card }) => (
                      <span
                        key={addonId}
                        className="px-2 py-0.5 rounded-md bg-[#7c3bed]/15 border border-[#7c3bed]/30 text-[11px] text-[#c4b5fd]"
                      >
                        Addon: {card.title}{card.subtitle ? ` — ${card.subtitle}` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs text-gray-400">
                Job mode{job.invoice_tag ? `, invoice tag (${job.invoice_tag}),` : ''} and settings will carry over into a fresh blank job.
              </p>
            )}

            <p className="text-[11px] text-gray-500 pt-1 border-t border-white/5">
              Starts blank with 0 expenses, 0 invoices, 0 photos, and a new sequential invoice #.
            </p>
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2.5 rounded-xl text-sm font-medium text-gray-300 hover:bg-white/5 transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !title.trim()}
              className="bg-[#7c3bed] hover:bg-[#6b33cc] text-white px-5 py-2.5 rounded-xl text-sm font-medium flex items-center gap-2 shadow-lg shadow-[#7c3bed]/20 transition-all disabled:opacity-60"
            >
              {submitting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <CopyPlus className="w-4 h-4" />}
              <span>{submitting ? 'Creating...' : 'Create New Job'}</span>
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );
}
