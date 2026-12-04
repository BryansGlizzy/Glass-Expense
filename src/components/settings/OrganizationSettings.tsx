import React, { useEffect, useState } from 'react';
import {
  Building2, User, Users, Plus, Copy, Check, ShieldCheck, Trash2, Link as LinkIcon, Briefcase, KeyRound,
} from 'lucide-react';
import SecurityCode from '../SecurityCode';
import { getAccountPreferences, saveAccountPreferences, type AccountMode } from '../../e2ee/preferences';
import {
  listOrgs, createOrg, updateOrg, deleteOrg, listOrgMembers, createOrgInvite, revokeOrgInvites,
  redeemOrgInvite, approveOrgMember, updateOrgMemberRole, removeOrgMember,
  listOrgAssignments, assignJobToMember, unassignJobFromMember,
  type OrgView, type OrgMemberView, type OrgAssignmentView,
} from '../../e2ee/orgs';
import { listJobs, type JobView } from '../../e2ee/store';

export default function OrganizationSettings() {
  const [accountMode, setAccountMode] = useState<AccountMode>('personal');
  const [orgs, setOrgs] = useState<OrgView[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
  const [members, setMembers] = useState<OrgMemberView[]>([]);
  const [assignments, setAssignments] = useState<OrgAssignmentView[]>([]);
  const [ownedJobs, setOwnedJobs] = useState<JobView[]>([]);

  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgAutoAdopt, setNewOrgAutoAdopt] = useState(true);
  const [inviteRole, setInviteRole] = useState<'technician' | 'admin'>('technician');
  const [generatedToken, setGeneratedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [joinToken, setJoinToken] = useState('');

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const selectedOrg = orgs.find(o => o.id === selectedOrgId) ?? null;
  const canManage = selectedOrg && (selectedOrg.role === 'owner' || selectedOrg.role === 'admin') && selectedOrg.status === 'active';

  const loadAll = async () => {
    setLoading(true);
    try {
      const [prefs, orgList, jobs] = await Promise.all([
        getAccountPreferences(),
        listOrgs(),
        listJobs(),
      ]);
      setAccountMode(prefs.account_mode === 'organization' ? 'organization' : 'personal');
      setOrgs(orgList);
      setOwnedJobs(jobs.filter(j => j.role === 'owner' && !j.locked && !j.is_archived));
      const nextSelected =
        (selectedOrgId && orgList.some(o => o.id === selectedOrgId) ? selectedOrgId : null)
        ?? (prefs.active_org_id && orgList.some(o => o.id === prefs.active_org_id) ? prefs.active_org_id : null)
        ?? orgList[0]?.id
        ?? null;
      setSelectedOrgId(nextSelected);
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to load organization settings' });
    } finally {
      setLoading(false);
    }
  };

  const loadOrgDetails = async (orgId: string) => {
    try {
      const [m, a] = await Promise.all([listOrgMembers(orgId), listOrgAssignments(orgId)]);
      setMembers(m);
      setAssignments(a);
    } catch {
      setMembers([]);
      setAssignments([]);
    }
  };

  useEffect(() => { void loadAll(); }, []);
  useEffect(() => {
    if (selectedOrg && selectedOrg.status === 'active') {
      void loadOrgDetails(selectedOrg.id);
    } else {
      setMembers([]);
      setAssignments([]);
    }
  }, [selectedOrgId, orgs.length]);

  const handleModeChange = async (next: AccountMode) => {
    setBusy(true);
    setMessage(null);
    try {
      await saveAccountPreferences({ account_mode: next, onboarding_completed: true });
      setAccountMode(next);
      setMessage({ type: 'ok', text: `Switched account mode to ${next === 'organization' ? 'Organization' : 'Personal / Share'}.` });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to update account mode' });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newOrgName.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const created = await createOrg(newOrgName.trim(), newOrgAutoAdopt);
      await saveAccountPreferences({ account_mode: 'organization', onboarding_completed: true, active_org_id: created.id });
      setAccountMode('organization');
      setNewOrgName('');
      setSelectedOrgId(created.id);
      await loadAll();
      setMessage({ type: 'ok', text: `Created organization "${created.name}".` });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to create organization' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoAdopt = async () => {
    if (!selectedOrg || !canManage || busy) return;
    setBusy(true);
    try {
      await updateOrg(selectedOrg.id, { auto_adopt_jobs: !selectedOrg.auto_adopt_jobs });
      await loadAll();
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to update setting' });
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateInvite = async () => {
    if (!selectedOrg || !canManage || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await createOrgInvite(selectedOrg.id, inviteRole);
      setGeneratedToken(res.token);
      setCopiedToken(false);
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to generate invite' });
    } finally {
      setBusy(false);
    }
  };

  const handleRedeemInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinToken.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await redeemOrgInvite(joinToken.trim());
      setJoinToken('');
      await loadAll();
      setMessage({
        type: 'ok',
        text: res.status === 'pending'
          ? 'Invite redeemed! Ask the organization owner to approve your security code.'
          : 'Joined organization.',
      });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Invalid or expired invite token' });
    } finally {
      setBusy(false);
    }
  };

  const handleApproveMember = async (m: OrgMemberView) => {
    if (!selectedOrg || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await approveOrgMember(selectedOrg.id, m, m.fingerprint ?? undefined);
      await loadOrgDetails(selectedOrg.id);
      await loadAll();
      setMessage({ type: 'ok', text: `Approved ${m.username}. They can now be assigned Jobs and Expense ledgers.` });
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to approve member' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAssignment = async (jobId: string, member: OrgMemberView, isAssigned: boolean) => {
    if (!selectedOrg || !canManage || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      if (isAssigned) {
        await unassignJobFromMember(selectedOrg.id, jobId, member.user_id);
      } else {
        await assignJobToMember(selectedOrg.id, jobId, member);
      }
      await loadOrgDetails(selectedOrg.id);
    } catch (e: any) {
      setMessage({ type: 'err', text: e?.message || 'Failed to update assignment' });
    } finally {
      setBusy(false);
    }
  };

  const activeNonOwnerMembers = members.filter(m => m.status === 'active' && m.role !== 'owner');

  return (
    <div className="space-y-6">
      {message && (
        <div className={`p-4 rounded-2xl border text-sm ${
          message.type === 'ok'
            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
            : 'bg-rose-500/10 border-rose-500/20 text-rose-300'
        }`}>
          {message.text}
        </div>
      )}

      {/* Account Mode Switcher */}
      <div className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 sm:p-8 backdrop-blur-md">
        <h3 className="text-lg font-semibold text-white mb-1">Account Mode</h3>
        <p className="text-sm text-gray-400 mb-5">
          Switch between Personal / Share and Organization mode at any time without losing data.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <button
            type="button"
            disabled={busy}
            onClick={() => handleModeChange('personal')}
            className={`text-left p-4 rounded-2xl border transition-all ${
              accountMode === 'personal'
                ? 'bg-[#7c3bed]/15 border-[#7c3bed]'
                : 'bg-black/20 border-white/10 hover:border-white/20'
            }`}
          >
            <div className="flex items-center gap-2.5 font-semibold text-white">
              <User className="w-4 h-4 text-[#7c3bed]" />
              <span>Personal / Share</span>
            </div>
            <p className="text-xs text-gray-400 mt-1.5">
              Streamlined solo/personal flow with ad-hoc sharing per Job or Expense tracker.
            </p>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => handleModeChange('organization')}
            className={`text-left p-4 rounded-2xl border transition-all ${
              accountMode === 'organization'
                ? 'bg-[#7c3bed]/15 border-[#7c3bed]'
                : 'bg-black/20 border-white/10 hover:border-white/20'
            }`}
          >
            <div className="flex items-center gap-2.5 font-semibold text-white">
              <Building2 className="w-4 h-4 text-emerald-400" />
              <span>Organization</span>
            </div>
            <p className="text-xs text-gray-400 mt-1.5">
              Team & technician dispatch, auto-adopted Jobs, and per-ledger Expense access control.
            </p>
          </button>
        </div>
      </div>

      {/* Create or Join Organization */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form onSubmit={handleCreateOrg} className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 backdrop-blur-md space-y-4">
          <div className="flex items-center gap-2 text-white font-semibold">
            <Plus className="w-4 h-4 text-[#7c3bed]" />
            <span>Create Organization</span>
          </div>
          <input
            type="text"
            value={newOrgName}
            onChange={(e) => setNewOrgName(e.target.value)}
            placeholder="Organization name (e.g. Future's Automotive)"
            className="w-full bg-black/20 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
          />
          <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
            <input
              type="checkbox"
              checked={newOrgAutoAdopt}
              onChange={(e) => setNewOrgAutoAdopt(e.target.checked)}
              className="rounded border-white/20 bg-black/40 text-[#7c3bed]"
            />
            <span>Auto-adopt new Jobs for active team members</span>
          </label>
          <button
            type="submit"
            disabled={busy || !newOrgName.trim()}
            className="w-full bg-[#7c3bed] hover:bg-[#6b33cc] text-white py-2.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-50"
          >
            Create Organization
          </button>
        </form>

        <form onSubmit={handleRedeemInvite} className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 backdrop-blur-md space-y-4">
          <div className="flex items-center gap-2 text-white font-semibold">
            <LinkIcon className="w-4 h-4 text-emerald-400" />
            <span>Join an Organization</span>
          </div>
          <input
            type="text"
            value={joinToken}
            onChange={(e) => setJoinToken(e.target.value)}
            placeholder="Paste organization invite token (oi_...)"
            className="w-full bg-black/20 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
          />
          <SecurityCode />
          <button
            type="submit"
            disabled={busy || !joinToken.trim()}
            className="w-full bg-white/10 hover:bg-white/15 text-white py-2.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-50"
          >
            Redeem Organization Invite
          </button>
        </form>
      </div>

      {/* Existing Organizations */}
      {!loading && orgs.length > 0 && (
        <div className="bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 sm:p-8 backdrop-blur-md space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/5 pb-4">
            <div className="flex items-center gap-3 flex-wrap">
              <Users className="w-5 h-5 text-[#7c3bed]" />
              <h3 className="text-lg font-semibold text-white">Your Organizations</h3>
              <div className="flex items-center gap-2 flex-wrap">
                {orgs.map(o => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => {
                      setSelectedOrgId(o.id);
                      void saveAccountPreferences({ active_org_id: o.id });
                    }}
                    className={`px-3 py-1.5 rounded-xl text-xs font-medium border transition-colors ${
                      selectedOrgId === o.id
                        ? 'bg-[#7c3bed] text-white border-purple-400/30'
                        : 'bg-black/20 text-gray-300 border-white/10 hover:bg-white/5'
                    }`}
                  >
                    {o.name} ({o.role})
                  </button>
                ))}
              </div>
            </div>
            {selectedOrg && selectedOrg.role === 'owner' && (
              <button
                type="button"
                onClick={async () => {
                  if (!confirm(`Delete organization "${selectedOrg.name}"? Jobs will not be deleted.`)) return;
                  await deleteOrg(selectedOrg.id);
                  setSelectedOrgId(null);
                  await loadAll();
                }}
                className="text-xs text-rose-400 hover:text-rose-300 flex items-center gap-1.5 px-3 py-1.5 rounded-lg hover:bg-rose-500/10"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Org</span>
              </button>
            )}
          </div>

          {selectedOrg && selectedOrg.status === 'pending' && (
            <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-200 text-sm">
              Waiting for the organization owner to verify your security code and approve your membership.
            </div>
          )}

          {selectedOrg && selectedOrg.status === 'active' && (
            <>
              {/* Org Controls */}
              {canManage && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-2xl bg-black/20 border border-white/5">
                  <div>
                    <div className="text-sm font-medium text-white">Auto-adopt new Jobs</div>
                    <div className="text-xs text-gray-400">
                      Automatically wrap job keys for active org members when a new Job is created. Expense ledgers always require explicit assignment.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleToggleAutoAdopt}
                    disabled={busy}
                    className={`px-4 py-2 rounded-xl text-xs font-semibold transition-colors ${
                      selectedOrg.auto_adopt_jobs
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        : 'bg-white/5 text-gray-400 border border-white/10'
                    }`}
                  >
                    {selectedOrg.auto_adopt_jobs ? 'Enabled' : 'Disabled'}
                  </button>
                </div>
              )}

              {/* Invite Generator */}
              {canManage && (
                <div className="p-4 rounded-2xl bg-black/20 border border-white/5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="text-sm font-medium text-white">Invite Team Member</div>
                    <div className="flex items-center gap-2">
                      <select
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as 'technician' | 'admin')}
                        className="bg-black/40 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white"
                      >
                        <option value="technician">Technician</option>
                        <option value="admin">Admin</option>
                      </select>
                      <button
                        type="button"
                        onClick={handleGenerateInvite}
                        disabled={busy}
                        className="px-3.5 py-1.5 rounded-xl text-xs font-medium bg-[#7c3bed] hover:bg-[#6b33cc] text-white"
                      >
                        Generate Invite Token
                      </button>
                      <button
                        type="button"
                        onClick={() => revokeOrgInvites(selectedOrg.id).then(() => { setGeneratedToken(null); setMessage({ type: 'ok', text: 'Revoked unused invites.' }); })}
                        className="px-3 py-1.5 rounded-xl text-xs text-gray-400 hover:text-white hover:bg-white/5"
                      >
                        Revoke Open
                      </button>
                    </div>
                  </div>
                  {generatedToken && (
                    <div className="flex items-center gap-2 bg-black/40 border border-white/10 rounded-xl p-2.5">
                      <code className="text-xs text-emerald-300 flex-1 break-all">{generatedToken}</code>
                      <button
                        type="button"
                        onClick={() => { navigator.clipboard.writeText(generatedToken); setCopiedToken(true); setTimeout(() => setCopiedToken(false), 2000); }}
                        className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white"
                      >
                        {copiedToken ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Members Table */}
              <div className="space-y-2.5">
                <div className="text-sm font-semibold text-white">Team Members ({members.length})</div>
                <div className="divide-y divide-white/5 rounded-2xl border border-white/5 bg-black/20 overflow-hidden">
                  {members.map(m => (
                    <div key={m.user_id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-white text-sm">{m.username}</span>
                          <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-md bg-white/10 text-gray-300">
                            {m.role}
                          </span>
                          {m.status === 'pending' && (
                            <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-md bg-amber-500/20 text-amber-300">
                              Pending Approval
                            </span>
                          )}
                        </div>
                        {m.fingerprint && (
                          <div className="text-[11px] text-gray-400 font-mono mt-1">
                            Security code: {m.fingerprint}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {canManage && m.status === 'pending' && (
                          <button
                            type="button"
                            onClick={() => handleApproveMember(m)}
                            disabled={busy}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-xs font-medium"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" />
                            <span>Verify & Approve</span>
                          </button>
                        )}
                        {selectedOrg.role === 'owner' && m.role !== 'owner' && m.status === 'active' && (
                          <select
                            value={m.role}
                            onChange={async (e) => {
                              await updateOrgMemberRole(selectedOrg.id, m.user_id, e.target.value as 'admin' | 'technician');
                              await loadOrgDetails(selectedOrg.id);
                            }}
                            className="bg-black/40 border border-white/10 rounded-lg px-2 py-1 text-xs text-gray-200"
                          >
                            <option value="technician">Technician</option>
                            <option value="admin">Admin</option>
                          </select>
                        )}
                        {canManage && m.role !== 'owner' && (
                          <button
                            type="button"
                            onClick={async () => {
                              if (!confirm(`Remove ${m.username} from ${selectedOrg.name}? Their org-assigned job access will be revoked.`)) return;
                              await removeOrgMember(selectedOrg.id, m.user_id);
                              await loadOrgDetails(selectedOrg.id);
                              await loadAll();
                            }}
                            className="p-1.5 text-gray-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg"
                            title="Remove member"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Per-Ledger & Job Assignments */}
              {canManage && activeNonOwnerMembers.length > 0 && (
                <div className="space-y-3">
                  <div>
                    <div className="text-sm font-semibold text-white flex items-center gap-2">
                      <KeyRound className="w-4 h-4 text-[#7c3bed]" />
                      <span>Job & Per-Ledger Access Control</span>
                    </div>
                    <p className="text-xs text-gray-400 mt-0.5">
                      Assign specific Jobs or Expense ledgers (e.g., a Service Vehicle) to technicians. Unchecked Expense ledgers stay completely encrypted and invisible to them.
                    </p>
                  </div>
                  {ownedJobs.length === 0 ? (
                    <div className="p-4 rounded-2xl bg-black/20 border border-white/5 text-xs text-gray-400">
                      No active Jobs or Expense ledgers yet. Create one from the Dashboard to assign it here.
                    </div>
                  ) : (
                    <div className="divide-y divide-white/5 rounded-2xl border border-white/5 bg-black/20 overflow-hidden">
                      {ownedJobs.map(job => (
                        <div key={job.id} className="p-4 flex flex-col gap-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <Briefcase className="w-4 h-4 text-gray-400 shrink-0" />
                              <span className="text-sm font-medium text-white truncate">{job.title}</span>
                              <span className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded-md ${
                                job.mode === 'budget'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-blue-500/15 text-blue-300'
                              }`}>
                                {job.mode === 'budget' ? 'Job' : (job.ledger_type && job.ledger_type !== 'general' ? job.ledger_type.replace('_', ' ') : 'Expenses')}
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {activeNonOwnerMembers.map(member => {
                              const isAssigned = assignments.some(a => a.job_id === job.id && a.user_id === member.user_id);
                              return (
                                <button
                                  key={member.user_id}
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleToggleAssignment(job.id, member, isAssigned)}
                                  className={`px-3 py-1 rounded-xl text-xs font-medium border transition-all ${
                                    isAssigned
                                      ? 'bg-[#7c3bed]/25 border-[#7c3bed] text-white'
                                      : 'bg-black/30 border-white/10 text-gray-400 hover:text-white hover:border-white/20'
                                  }`}
                                >
                                  {isAssigned ? '✓ ' : '+ '}
                                  {member.username}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
