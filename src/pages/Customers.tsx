import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  Users,
  Plus,
  Search,
  Car,
  Home,
  Building2,
  Wrench,
  FolderKanban,
  Tag,
  History,
  Save,
  Trash2,
  KeyRound,
  Lock,
  ExternalLink,
  Check,
  X,
} from 'lucide-react';
import {
  listCustomers,
  upsertCustomer,
  deleteCustomer,
  upsertCustomerSubject,
  deleteCustomerSubject,
  listCustomerJobHistory,
} from '../e2ee/customers';
import {
  SUBJECT_KINDS,
  type CustomerJobHistoryItem,
  type CustomerSubject,
  type CustomerView,
  type SubjectKind,
} from '../crm/types';

const KIND_META: Record<SubjectKind, { label: string; icon: React.ComponentType<{ className?: string }>; defaultFields: Array<{ key: string; label: string; placeholder: string }> }> = {
  vehicle: {
    label: 'Vehicle',
    icon: Car,
    defaultFields: [
      { key: 'year', label: 'Year', placeholder: '2020' },
      { key: 'make', label: 'Make', placeholder: 'Ford' },
      { key: 'model', label: 'Model', placeholder: 'F-150' },
      { key: 'engine', label: 'Engine / Trim', placeholder: '3.5L EcoBoost' },
      { key: 'vin', label: 'VIN', placeholder: '1FTEW1EP...' },
      { key: 'license_plate', label: 'License Plate', placeholder: 'ABC-1234' },
      { key: 'mileage', label: 'Mileage', placeholder: '84200' },
    ],
  },
  property: {
    label: 'Property / Home',
    icon: Home,
    defaultFields: [
      { key: 'property_type', label: 'Property Type', placeholder: 'Single Family' },
      { key: 'sqft', label: 'Sq Ft', placeholder: '2400' },
      { key: 'year_built', label: 'Year Built', placeholder: '1998' },
      { key: 'panel_location', label: 'Utility / Panel Location', placeholder: 'Garage north wall' },
      { key: 'access_code', label: 'Gate / Access Notes', placeholder: 'Side gate code' },
    ],
  },
  workplace: {
    label: 'Workplace / Site',
    icon: Building2,
    defaultFields: [
      { key: 'building', label: 'Building / Suite', placeholder: 'Suite 210' },
      { key: 'site_contact', label: 'On-Site Contact', placeholder: 'Front desk' },
      { key: 'access_hours', label: 'Access Hours', placeholder: '8am–5pm M–F' },
    ],
  },
  equipment: {
    label: 'Equipment / Unit',
    icon: Wrench,
    defaultFields: [
      { key: 'brand', label: 'Brand', placeholder: 'Carrier' },
      { key: 'model', label: 'Model', placeholder: '24ACC636A003' },
      { key: 'serial_number', label: 'Serial #', placeholder: 'SN-48912' },
      { key: 'location', label: 'Location', placeholder: 'Attic / Backyard' },
    ],
  },
  project: {
    label: 'Project',
    icon: FolderKanban,
    defaultFields: [
      { key: 'name', label: 'Project Name', placeholder: 'Kitchen Remodel' },
      { key: 'scope', label: 'Scope', placeholder: 'Cabinets & electrical' },
    ],
  },
  custom: {
    label: 'Custom Asset',
    icon: Tag,
    defaultFields: [
      { key: 'name', label: 'Name / Title', placeholder: 'Saved Item' },
      { key: 'details', label: 'Details', placeholder: 'Specs or reference' },
    ],
  },
};

export default function Customers() {
  const [customers, setCustomers] = useState<CustomerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<'profile' | 'subjects' | 'history'>('profile');
  const [history, setHistory] = useState<CustomerJobHistoryItem[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Profile editor state
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [company, setCompany] = useState('');
  const [addressRaw, setAddressRaw] = useState('');
  const [privateNotes, setPrivateNotes] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  // Subject editor state
  const [showSubjectForm, setShowSubjectForm] = useState(false);
  const [editingSubjectId, setEditingSubjectId] = useState<string | null>(null);
  const [subjKind, setSubjKind] = useState<SubjectKind>('vehicle');
  const [subjLabel, setSubjLabel] = useState('');
  const [subjNotes, setSubjNotes] = useState('');
  const [subjFields, setSubjFields] = useState<Record<string, string>>({});
  const [customFieldKey, setCustomFieldKey] = useState('');
  const [customFieldVal, setCustomFieldVal] = useState('');
  const [savingSubject, setSavingSubject] = useState(false);

  // Create customer modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [creating, setCreating] = useState(false);

  const loadAll = async (selectAfter?: string) => {
    setLoading(true);
    try {
      const list = await listCustomers();
      setCustomers(list);
      const nextId = selectAfter ?? selectedId ?? list[0]?.id ?? null;
      setSelectedId(nextId && list.some(c => c.id === nextId) ? nextId : list[0]?.id ?? null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const selected = useMemo(
    () => customers.find(c => c.id === selectedId) || null,
    [customers, selectedId],
  );

  useEffect(() => {
    if (!selected) return;
    setDisplayName(selected.displayName || '');
    setEmail(selected.email || '');
    setPhone(selected.phone || '');
    setCompany(selected.company || '');
    setAddressRaw(selected.addresses.find(a => a.isDefault)?.raw || selected.addresses[0]?.raw || '');
    setPrivateNotes(selected.privateNotes || '');
    setShowSubjectForm(false);
    setEditingSubjectId(null);
  }, [selected?.id, selected?.updatedAt]);

  useEffect(() => {
    if (!selected || tab !== 'history') return;
    setLoadingHistory(true);
    listCustomerJobHistory(selected.id)
      .then(setHistory)
      .catch(() => setHistory([]))
      .finally(() => setLoadingHistory(false));
  }, [selected?.id, tab]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter(c => {
      if (c.displayName.toLowerCase().includes(q)) return true;
      if ((c.email || '').toLowerCase().includes(q)) return true;
      if ((c.phone || '').toLowerCase().includes(q)) return true;
      if ((c.company || '').toLowerCase().includes(q)) return true;
      return c.subjects.some(s =>
        s.label.toLowerCase().includes(q)
        || Object.values(s.fields).some(v => String(v || '').toLowerCase().includes(q)),
      );
    });
  }, [customers, search]);

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || creating) return;
    setCreating(true);
    try {
      const created = await upsertCustomer({
        displayName: newName.trim(),
        email: newEmail.trim() || undefined,
        phone: newPhone.trim() || undefined,
        addresses: newAddress.trim() ? [{ id: 'addr-1', label: 'Primary', raw: newAddress.trim(), isDefault: true }] : [],
      });
      setNewName('');
      setNewEmail('');
      setNewPhone('');
      setNewAddress('');
      setShowNewModal(false);
      await loadAll(created.id);
    } finally {
      setCreating(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || savingProfile) return;
    setSavingProfile(true);
    try {
      const addresses = addressRaw.trim()
        ? [{ ...(selected.addresses[0] || { id: 'addr-1', label: 'Primary', isDefault: true }), raw: addressRaw.trim(), isDefault: true }, ...selected.addresses.slice(1)]
        : [];
      await upsertCustomer({
        id: selected.id,
        displayName: displayName.trim() || 'Customer',
        email: email.trim() || undefined,
        phone: phone.trim() || undefined,
        company: company.trim() || undefined,
        addresses,
        privateNotes: privateNotes.trim() || undefined,
      });
      await loadAll(selected.id);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } finally {
      setSavingProfile(false);
    }
  };

  const handleDeleteCustomer = async () => {
    if (!selected) return;
    if (!confirm(`Delete customer "${selected.displayName}" and all saved assets? Existing jobs remain intact.`)) return;
    await deleteCustomer(selected.id);
    await loadAll();
  };

  const openNewSubject = (kind: SubjectKind = 'vehicle') => {
    setEditingSubjectId(null);
    setSubjKind(kind);
    setSubjLabel('');
    setSubjNotes('');
    setSubjFields({});
    setShowSubjectForm(true);
  };

  const openEditSubject = (s: CustomerSubject) => {
    setEditingSubjectId(s.id);
    setSubjKind(s.kind);
    setSubjLabel(s.label);
    setSubjNotes(s.notes || '');
    setSubjFields({ ...s.fields });
    setShowSubjectForm(true);
  };

  const handleSaveSubject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || savingSubject) return;
    setSavingSubject(true);
    try {
      await upsertCustomerSubject(selected.id, {
        ...(editingSubjectId ? { id: editingSubjectId } : {}),
        kind: subjKind,
        schemaKey: subjKind === 'vehicle' ? 'automotive' : subjKind,
        label: subjLabel.trim() || undefined,
        fields: subjFields,
        notes: subjNotes.trim() || undefined,
      });
      setShowSubjectForm(false);
      setEditingSubjectId(null);
      await loadAll(selected.id);
    } finally {
      setSavingSubject(false);
    }
  };

  const handleArchiveSubject = async (subjectId: string) => {
    if (!selected) return;
    if (!confirm('Remove this saved asset from the customer profile?')) return;
    await deleteCustomerSubject(selected.id, subjectId);
    await loadAll(selected.id);
  };

  const addCustomField = () => {
    const k = customFieldKey.trim().toLowerCase().replace(/\s+/g, '_');
    const v = customFieldVal.trim();
    if (!k || !v) return;
    setSubjFields(prev => ({ ...prev, [k]: v }));
    setCustomFieldKey('');
    setCustomFieldVal('');
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-white flex items-center gap-3">
            <Users className="w-7 h-7 text-[#7c3bed]" />
            Customers &amp; Saved Assets
          </h1>
          <p className="text-gray-400 mt-1 text-sm">
            End-to-end encrypted directory of recurring customers and their saved vehicles, properties, workplaces, or equipment.
          </p>
        </div>
        <button
          onClick={() => setShowNewModal(true)}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-white font-medium text-sm transition-colors shadow-lg shadow-[#7c3bed]/20 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          New Customer
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left column: Searchable directory */}
        <div className="lg:col-span-4 bg-[#1c172d]/60 border border-white/5 rounded-3xl p-4 backdrop-blur-md space-y-3">
          <div className="relative">
            <Search className="w-4 h-4 text-gray-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search name, email, VIN, asset…"
              className="w-full bg-black/30 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#7c3bed]/50"
            />
          </div>

          {loading ? (
            <div className="py-12 text-center text-sm text-gray-500">Decrypting customers…</div>
          ) : filtered.length === 0 ? (
            <div className="py-12 text-center text-sm text-gray-500 space-y-2">
              <p>{customers.length === 0 ? 'No saved customers yet.' : 'No matching customers.'}</p>
              {customers.length === 0 && (
                <p className="text-xs text-gray-500 max-w-xs mx-auto">
                  Add a customer manually or enable Customer CRM / Portal on an API key so returning clients auto-sync here.
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-1.5 max-h-[65vh] overflow-y-auto pr-1">
              {filtered.map(c => {
                const active = c.id === selectedId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedId(c.id)}
                    className={`w-full text-left p-3.5 rounded-2xl border transition-all cursor-pointer ${
                      active
                        ? 'bg-[#7c3bed]/20 border-[#7c3bed]/50 text-white'
                        : 'bg-black/20 border-white/5 hover:bg-black/35 text-gray-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-white truncate">{c.displayName}</span>
                      {c.hasPortalAccount && (
                        <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">
                          <KeyRound className="w-2.5 h-2.5" /> Portal
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-gray-400 truncate mt-0.5">
                      {c.email || c.phone || c.company || 'No contact info'}
                    </div>
                    {c.subjects.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-2">
                        {c.subjects.slice(0, 3).map(s => (
                          <span key={s.id} className="text-[10px] px-2 py-0.5 rounded-lg bg-white/5 border border-white/10 text-gray-300 truncate max-w-[160px]">
                            {s.label}
                          </span>
                        ))}
                        {c.subjects.length > 3 && (
                          <span className="text-[10px] px-1.5 py-0.5 text-gray-400">+{c.subjects.length - 3}</span>
                        )}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right column: Selected Customer detail */}
        <div className="lg:col-span-8 bg-[#1c172d]/60 border border-white/5 rounded-3xl p-6 backdrop-blur-md">
          {!selected ? (
            <div className="py-20 text-center text-gray-500 text-sm">
              Select a customer on the left or create a new customer profile.
            </div>
          ) : (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
                <div>
                  <h2 className="text-xl font-bold text-white flex items-center gap-2">
                    {selected.displayName}
                    {selected.hasPortalAccount && (
                      <span className="text-xs font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        Portal Account Active
                      </span>
                    )}
                  </h2>
                  <p className="text-xs text-gray-400 mt-0.5">
                    {selected.subjects.length} saved asset{selected.subjects.length === 1 ? '' : 's'}
                    {selected.company ? ` · ${selected.company}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 p-1 rounded-xl bg-black/30 border border-white/5 text-xs">
                  {([
                    { id: 'profile', label: 'Profile' },
                    { id: 'subjects', label: `Saved Assets (${selected.subjects.length})` },
                    { id: 'history', label: 'Service History' },
                  ] as const).map(t => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTab(t.id)}
                      className={`px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer ${
                        tab === t.id ? 'bg-[#7c3bed] text-white' : 'text-gray-400 hover:text-white'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* TAB 1: PROFILE */}
              {tab === 'profile' && (
                <form onSubmit={handleSaveProfile} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Display Name</label>
                      <input value={displayName} onChange={e => setDisplayName(e.target.value)} required className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white" />
                    </div>
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Company (optional)</label>
                      <input value={company} onChange={e => setCompany(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white" />
                    </div>
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Email</label>
                      <input type="email" value={email} onChange={e => setEmail(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white" />
                    </div>
                    <div>
                      <label className="block text-xs text-gray-400 mb-1">Phone</label>
                      <input value={phone} onChange={e => setPhone(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white" />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs text-gray-400 mb-1">Primary Service Address</label>
                      <input value={addressRaw} onChange={e => setAddressRaw(e.target.value)} placeholder="123 Main St, City, ST 12345" className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white" />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="flex items-center gap-1.5 text-xs text-gray-400 mb-1">
                        <Lock className="w-3 h-3 text-amber-400" /> Private Shop Notes (never exposed to Customer Portal)
                      </label>
                      <textarea rows={3} value={privateNotes} onChange={e => setPrivateNotes(e.target.value)} placeholder="Internal notes, preferences, gate warnings…" className="w-full bg-black/30 border border-white/10 rounded-xl px-3.5 py-2.5 text-sm text-white resize-none" />
                    </div>
                  </div>
                  <div className="flex items-center justify-between pt-2">
                    <button type="button" onClick={handleDeleteCustomer} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs text-rose-400 hover:bg-rose-500/10 cursor-pointer">
                      <Trash2 className="w-3.5 h-3.5" /> Delete Customer
                    </button>
                    <button type="submit" disabled={savingProfile} className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-white text-sm font-medium cursor-pointer disabled:opacity-50">
                      {savedNotice ? <><Check className="w-4 h-4" /> Saved</> : <><Save className="w-4 h-4" /> {savingProfile ? 'Saving…' : 'Save Profile'}</>}
                    </button>
                  </div>
                </form>
              )}

              {/* TAB 2: SAVED SUBJECTS / ASSETS */}
              {tab === 'subjects' && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-gray-400">
                      Saved variables follow this customer across bookings, invoices, and field addons.
                    </p>
                    <button
                      type="button"
                      onClick={() => openNewSubject('vehicle')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#7c3bed]/20 hover:bg-[#7c3bed]/30 border border-[#7c3bed]/40 text-xs font-medium text-white cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Saved Asset
                    </button>
                  </div>

                  {showSubjectForm && (
                    <form onSubmit={handleSaveSubject} className="rounded-2xl bg-black/35 border border-[#7c3bed]/30 p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-white">{editingSubjectId ? 'Edit Saved Asset' : 'New Saved Asset'}</h3>
                        <button type="button" onClick={() => setShowSubjectForm(false)} className="text-gray-400 hover:text-white"><X className="w-4 h-4" /></button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-gray-400 mb-1">Asset Type</label>
                          <select
                            value={subjKind}
                            onChange={e => setSubjKind(e.target.value as SubjectKind)}
                            className="w-full bg-[#15131f] border border-white/10 rounded-xl px-3 py-2 text-sm text-white"
                          >
                            {SUBJECT_KINDS.map(k => (
                              <option key={k} value={k}>{KIND_META[k].label}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] text-gray-400 mb-1">Label (auto-generated if blank)</label>
                          <input value={subjLabel} onChange={e => setSubjLabel(e.target.value)} placeholder="e.g. 2020 Ford F-150 or Main House" className="w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-sm text-white" />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                        {KIND_META[subjKind].defaultFields.map(f => (
                          <div key={f.key}>
                            <label className="block text-[11px] text-gray-400 mb-1">{f.label}</label>
                            <input
                              value={subjFields[f.key] || ''}
                              onChange={e => setSubjFields(prev => ({ ...prev, [f.key]: e.target.value }))}
                              placeholder={f.placeholder}
                              className="w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white"
                            />
                          </div>
                        ))}
                        {Object.entries(subjFields)
                          .filter(([k]) => !KIND_META[subjKind].defaultFields.some(f => f.key === k))
                          .map(([k, v]) => (
                            <div key={k}>
                              <label className="block text-[11px] text-gray-400 mb-1">{k}</label>
                              <input
                                value={v}
                                onChange={e => setSubjFields(prev => ({ ...prev, [k]: e.target.value }))}
                                className="w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white"
                              />
                            </div>
                          ))}
                      </div>

                      <div className="flex flex-wrap gap-2 items-center pt-1">
                        <input value={customFieldKey} onChange={e => setCustomFieldKey(e.target.value)} placeholder="Custom variable name" className="flex-1 min-w-[140px] bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white" />
                        <input value={customFieldVal} onChange={e => setCustomFieldVal(e.target.value)} placeholder="Value" className="flex-1 min-w-[140px] bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white" />
                        <button type="button" onClick={addCustomField} className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-white cursor-pointer">+ Field</button>
                      </div>

                      <div>
                        <label className="block text-[11px] text-gray-400 mb-1">Notes</label>
                        <input value={subjNotes} onChange={e => setSubjNotes(e.target.value)} placeholder="Optional notes about this vehicle/property/unit" className="w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white" />
                      </div>

                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setShowSubjectForm(false)} className="px-3.5 py-2 rounded-xl bg-white/5 text-xs text-gray-300 cursor-pointer">Cancel</button>
                        <button type="submit" disabled={savingSubject} className="px-4 py-2 rounded-xl bg-[#7c3bed] text-xs font-medium text-white cursor-pointer disabled:opacity-50">
                          {savingSubject ? 'Saving…' : 'Save Asset'}
                        </button>
                      </div>
                    </form>
                  )}

                  {selected.subjects.length === 0 ? (
                    <div className="py-10 text-center text-sm text-gray-500 bg-black/20 rounded-2xl border border-white/5">
                      No saved assets yet. Add a vehicle, house, workplace, or piece of equipment.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {selected.subjects.map(s => {
                        const meta = KIND_META[s.kind] || KIND_META.custom;
                        const Icon = meta.icon;
                        return (
                          <div key={s.id} className="rounded-2xl bg-black/25 border border-white/10 p-4 space-y-2.5">
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="w-8 h-8 rounded-lg bg-[#7c3bed]/15 text-[#c4b5fd] flex items-center justify-center shrink-0">
                                  <Icon className="w-4 h-4" />
                                </div>
                                <div className="min-w-0">
                                  <div className="text-sm font-semibold text-white truncate">{s.label}</div>
                                  <div className="text-[10px] uppercase tracking-wider text-gray-400">{meta.label}</div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1">
                                <button type="button" onClick={() => openEditSubject(s)} className="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-gray-300 cursor-pointer">Edit</button>
                                <button type="button" onClick={() => void handleArchiveSubject(s.id)} className="p-1 rounded-lg text-gray-500 hover:text-rose-400 cursor-pointer" title="Remove">
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                              {Object.entries(s.fields).map(([k, v]) => (
                                <div key={k} className="truncate">
                                  <span className="text-gray-500">{k.replace(/_/g, ' ')}: </span>
                                  <span className="text-gray-200 font-medium">{v}</span>
                                </div>
                              ))}
                            </div>
                            {s.notes && <p className="text-xs text-gray-400 italic">{s.notes}</p>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: SERVICE HISTORY */}
              {tab === 'history' && (
                <div className="space-y-3">
                  {loadingHistory ? (
                    <div className="py-10 text-center text-sm text-gray-500">Loading linked jobs…</div>
                  ) : history.length === 0 ? (
                    <div className="py-10 text-center text-sm text-gray-500 bg-black/20 rounded-2xl border border-white/5 flex flex-col items-center gap-2">
                      <History className="w-6 h-6 text-gray-600" />
                      <span>No jobs linked to this customer yet.</span>
                    </div>
                  ) : (
                    history.map(item => (
                      <Link
                        key={item.jobId}
                        to={`/jobs/${item.jobId}`}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-4 rounded-2xl bg-black/25 hover:bg-black/40 border border-white/10 transition-colors"
                      >
                        <div className="space-y-1">
                          <div className="text-sm font-semibold text-white flex items-center gap-2">
                            <span>{item.title}</span>
                            {item.stage && (
                              <span className="text-[10px] uppercase px-2 py-0.5 rounded-full bg-[#7c3bed]/20 text-[#c4b5fd]">
                                {item.stage.replace('_', ' ')}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-gray-400">
                            {item.date || item.createdAt.slice(0, 10)}
                            {item.services.length > 0 ? ` · ${item.services.join(', ')}` : ''}
                            {item.mileage ? ` · ${item.mileage} mi` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          {item.invoiceTotal !== undefined && (
                            <span className={`text-xs font-semibold px-2.5 py-1 rounded-lg ${item.invoiceStatus === 'Paid' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-white/5 text-gray-300'}`}>
                              ${item.invoiceTotal.toFixed(2)}{item.invoiceStatus ? ` · ${item.invoiceStatus}` : ''}
                            </span>
                          )}
                          <ExternalLink className="w-4 h-4 text-gray-500" />
                        </div>
                      </Link>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Create Customer Modal */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-3xl bg-[#181526] border border-white/10 p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">New Customer</h3>
              <button type="button" onClick={() => setShowNewModal(false)} className="text-gray-400 hover:text-white"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleCreateCustomer} className="space-y-3">
              <input required placeholder="Full Name *" value={newName} onChange={e => setNewName(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white" />
              <input type="email" placeholder="Email Address" value={newEmail} onChange={e => setNewEmail(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white" />
              <input placeholder="Phone Number" value={newPhone} onChange={e => setNewPhone(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white" />
              <input placeholder="Primary Address" value={newAddress} onChange={e => setNewAddress(e.target.value)} className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white" />
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowNewModal(false)} className="px-4 py-2 rounded-xl bg-white/5 text-sm text-gray-300 cursor-pointer">Cancel</button>
                <button type="submit" disabled={creating} className="px-5 py-2 rounded-xl bg-[#7c3bed] hover:bg-[#6b33cc] text-sm font-medium text-white cursor-pointer disabled:opacity-50">
                  {creating ? 'Creating…' : 'Create Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
