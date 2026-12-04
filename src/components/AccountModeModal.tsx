import React, { useEffect, useState } from 'react';
import { Building2, User, Check, X } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getAccountPreferences, saveAccountPreferences, type AccountMode } from '../e2ee/preferences';
import { createOrg, listOrgs } from '../e2ee/orgs';
import { hasSession } from '../e2ee/session';

export default function AccountModeModal() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<AccountMode>('personal');
  const [orgName, setOrgName] = useState('');
  const [autoAdopt, setAutoAdopt] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      if (!hasSession()) return;
      try {
        const prefs = await getAccountPreferences();
        if (!active) return;
        if (!prefs.onboarding_completed && !prefs.account_mode) {
          setOpen(true);
        }
      } catch {
        // Ignore if vault isn't ready yet
      }
    })();
    return () => { active = false; };
  }, []);

  const handleConfirm = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      let activeOrgId: string | null = null;
      if (selected === 'organization') {
        const existing = await listOrgs();
        if (orgName.trim()) {
          const created = await createOrg(orgName.trim(), autoAdopt);
          activeOrgId = created.id;
        } else if (existing.length > 0) {
          activeOrgId = existing[0].id;
        }
      }
      await saveAccountPreferences({
        account_mode: selected,
        onboarding_completed: true,
        ...(activeOrgId ? { active_org_id: activeOrgId } : {}),
      });
      setOpen(false);
    } catch (e: any) {
      setError(e?.message || 'Could not save account mode');
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    setSaving(true);
    try {
      await saveAccountPreferences({ account_mode: 'personal', onboarding_completed: true });
    } catch { /* ignore */ }
    setSaving(false);
    setOpen(false);
  };

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            className="bg-[#1c172d] border border-white/10 rounded-3xl p-6 sm:p-8 w-full max-w-xl shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4 mb-6">
              <div>
                <h2 className="text-2xl font-bold text-white">Choose Your Account Setup</h2>
                <p className="text-sm text-gray-400 mt-1">
                  Pick how you plan to use GlassExpense. You can switch modes anytime in Settings.
                </p>
              </div>
              <button
                type="button"
                onClick={handleSkip}
                className="p-2 text-gray-400 hover:text-white hover:bg-white/5 rounded-xl transition-colors"
                title="Skip (Personal default)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {error && (
              <div className="mb-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-sm">
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
              <button
                type="button"
                onClick={() => setSelected('personal')}
                className={`text-left p-5 rounded-2xl border transition-all ${
                  selected === 'personal'
                    ? 'bg-[#7c3bed]/15 border-[#7c3bed] shadow-lg shadow-[#7c3bed]/15'
                    : 'bg-black/20 border-white/10 hover:border-white/20'
                }`}
              >
                <div className="flex items-center justify-between mb-3">
                  <div className="w-10 h-10 rounded-xl bg-white/5 flex items-center justify-center text-[#7c3bed]">
                    <User className="w-5 h-5" />
                  </div>
                  {selected === 'personal' && (
                    <span className="w-6 h-6 rounded-full bg-[#7c3bed] flex items-center justify-center text-white">
                      <Check className="w-3.5 h-3.5" />
                    </span>
                  )}
                </div>
                <div className="font-semibold text-white">Personal / Share</div>
                <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
                  Track personal Jobs and Expenses, and share individual items via invite links when needed.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setSelected('organization')}
                className={`text-left p-5 rounded-2xl border transition-all ${
                  selected === 'organization'
                    ? 'bg-[#7c3bed]/15 border-[#7c3bed] shadow-lg shadow-[#7c3bed]/15'
                    : 'bg-black/20 border-white/10 hover:border-white/20'
                }`}
              >
                <div className="flex items-center justify-between mb-3">
                  <div className="w-10 h-10 rounded-xl bg-white/5 flex items-center justify-center text-emerald-400">
                    <Building2 className="w-5 h-5" />
                  </div>
                  {selected === 'organization' && (
                    <span className="w-6 h-6 rounded-full bg-[#7c3bed] flex items-center justify-center text-white">
                      <Check className="w-3.5 h-3.5" />
                    </span>
                  )}
                </div>
                <div className="font-semibold text-white">Organization</div>
                <p className="text-xs text-gray-400 mt-1.5 leading-relaxed">
                  Manage a business or team. Invite technicians once, auto-adopt or assign Jobs, and control per-ledger Expense access.
                </p>
              </button>
            </div>

            {selected === 'organization' && (
              <div className="mb-6 p-4 rounded-2xl bg-black/25 border border-white/10 space-y-3">
                <div>
                  <label className="block text-xs font-medium text-gray-300 mb-1.5">
                    Organization Name (Optional — can be created later in Settings)
                  </label>
                  <input
                    type="text"
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    placeholder="e.g. Future's Automotive"
                    className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
                  />
                </div>
                <label className="flex items-start gap-2.5 text-xs text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoAdopt}
                    onChange={(e) => setAutoAdopt(e.target.checked)}
                    className="mt-0.5 rounded border-white/20 bg-black/40 text-[#7c3bed] focus:ring-[#7c3bed]"
                  />
                  <span>
                    <strong className="text-white">Auto-adopt new Jobs:</strong> automatically share newly created Jobs with active team members (Expense ledgers remain per-ledger assigned).
                  </span>
                </label>
              </div>
            )}

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={handleSkip}
                disabled={saving}
                className="px-4 py-2.5 rounded-xl text-sm font-medium text-gray-400 hover:text-white hover:bg-white/5 transition-colors"
              >
                Skip for now
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={saving}
                className="px-5 py-2.5 rounded-xl text-sm font-medium bg-[#7c3bed] hover:bg-[#6b33cc] text-white shadow-lg shadow-[#7c3bed]/20 transition-colors disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Continue'}
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
