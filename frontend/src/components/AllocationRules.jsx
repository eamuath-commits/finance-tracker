import React, { useState, useEffect, useMemo } from 'react';
import api, { API_URL } from '../utils/api';
import { Layers, ChevronRight, CheckCircle, AlertTriangle, Search, Wallet, CalendarClock } from 'lucide-react';
import { formatCurrency } from './UI';


// Envelopes tab = the "manager" for Allocation, keyed by ENVELOPE (account),
// mirroring how the Obligations manager is keyed by the obligation. Each envelope
// owns its planned transfer window (account.distribution_day_from/to); obligations
// routed to it are shown read-only (their dates live only in the Obligations
// manager — editing here must never touch an obligation).

const AllocationRules = ({ accounts }) => {
    const [obligations, setObligations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(null);           // key being saved (obl id or 'acct:<id>')
    const [searchTerm, setSearchTerm] = useState('');
    const [collapsed, setCollapsed] = useState(new Set());
    const [categoryRules, setCategoryRules] = useState({});  // category -> rule object
    const [acctWin, setAcctWin] = useState({});           // accountId -> {from, to} (local edit buffer)

    const fetchData = async () => {
        try {
            const [oblRes, ruleRes] = await Promise.all([
                api.get(`${API_URL}/obligations/`),
                api.get(`${API_URL}/allocation/rules`),
            ]);
            setObligations(oblRes.data);
            const map = {};
            (ruleRes.data || []).forEach(r => { if (r.rule_type === 'CATEGORY') map[r.identifier] = r; });
            setCategoryRules(map);
        } catch (error) {
            console.error("Error fetching allocation data", error);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { fetchData(); }, []);

    // Seed the envelope-window edit buffer from the accounts prop.
    useEffect(() => {
        const m = {};
        (accounts || []).forEach(a => {
            m[a.id] = { from: a.distribution_day_from ?? '', to: a.distribution_day_to ?? '' };
        });
        setAcctWin(m);
    }, [accounts]);

    const acctById = useMemo(() => {
        const m = {};
        (accounts || []).forEach(a => { m[a.id] = a; });
        return m;
    }, [accounts]);

    // An obligation's EFFECTIVE envelope: its own target, else its category rule's.
    const effEnv = (o) => o.target_account_id || categoryRules[o.category]?.target_account_id || null;

    // Reassign one obligation to a different envelope (sets its OWN target only).
    const handleAssignAccount = async (obligationId, targetAccountId) => {
        setSaving(obligationId);
        try {
            await api.put(`${API_URL}/obligations/${obligationId}`, { target_account_id: targetAccountId || null });
            setObligations(prev => prev.map(o => o.id === obligationId ? { ...o, target_account_id: targetAccountId || null } : o));
        } catch (error) {
            console.error("Error assigning account:", error);
            alert("Failed to assign envelope");
        } finally {
            setSaving(null);
        }
    };

    // Set / clear the category-level envelope rule (bulk default for a category).
    const handleSetCategoryRule = async (category, targetAccountId) => {
        try {
            if (!targetAccountId) {
                const existing = categoryRules[category];
                if (existing) {
                    await api.delete(`${API_URL}/allocation/rules/${existing.id}`);
                    setCategoryRules(prev => { const n = { ...prev }; delete n[category]; return n; });
                }
                return;
            }
            const res = await api.post(`${API_URL}/allocation/rules`, {
                rule_type: 'CATEGORY', identifier: category, target_account_id: targetAccountId
            });
            setCategoryRules(prev => ({ ...prev, [category]: res.data }));
        } catch (error) {
            console.error("Error setting category envelope:", error);
            alert(error.response?.data?.detail || "Failed to set category envelope");
        }
    };

    // --- Envelope planned-transfer-window edit (writes to the ACCOUNT) ---
    const setWinInput = (id, field, val) => setAcctWin(p => ({ ...p, [id]: { ...(p[id] || {}), [field]: val } }));
    const commitWin = async (id, field, rawVal) => {
        const v = (rawVal === '' || rawVal == null) ? null : Math.min(31, Math.max(1, parseInt(rawVal) || 1));
        setAcctWin(p => ({ ...p, [id]: { ...(p[id] || {}), [field]: v ?? '' } }));
        setSaving('acct:' + id);
        try {
            await api.put(`${API_URL}/accounts/${id}`, {
                [field === 'from' ? 'distribution_day_from' : 'distribution_day_to']: v,
            });
        } catch (error) {
            console.error("Error saving envelope window:", error);
            alert("Failed to save envelope transfer window");
        } finally {
            setSaving(null);
        }
    };

    const filteredObligations = useMemo(() => {
        if (!searchTerm) return obligations;
        const q = searchTerm.toLowerCase();
        return obligations.filter(o =>
            o.name.toLowerCase().includes(q) ||
            (o.provider && o.provider.toLowerCase().includes(q)) ||
            (o.category && o.category.toLowerCase().includes(q))
        );
    }, [obligations, searchTerm]);

    // Group by EFFECTIVE envelope (+ an Unassigned bucket).
    const { groups, unassigned } = useMemo(() => {
        const groups = {}; const unassigned = [];
        filteredObligations.forEach(o => {
            const e = effEnv(o);
            if (!e) { unassigned.push(o); return; }
            (groups[e] = groups[e] || []).push(o);
        });
        return { groups, unassigned };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [filteredObligations, categoryRules]);

    const envelopeIds = useMemo(
        () => Object.keys(groups).sort((a, b) => (acctById[a]?.name || '').localeCompare(acctById[b]?.name || '')),
        [groups, acctById]
    );

    const totalCount = obligations.length;
    const assignedCount = obligations.filter(o => effEnv(o)).length;

    const toggle = (key) => setCollapsed(prev => {
        const next = new Set(prev);
        next.has(key) ? next.delete(key) : next.add(key);
        return next;
    });

    const envelopeOptions = accounts || [];

    const winLabel = (id) => {
        const w = acctWin[id] || {};
        if (w.from && w.to) return `${w.from}→${w.to}`;
        if (w.from) return `${w.from}`;
        return null;
    };

    if (loading) return <div className="text-gray-400 p-8 text-center">Loading...</div>;

    // One obligation row (read-only dates; envelope reassignment only).
    const oblRow = (obl, { inherited }) => (
        <tr key={obl.id} className="border-b border-slate-700/20 hover:bg-slate-800/40 transition-colors">
            <td className="px-4 py-2">
                <div className="flex items-center gap-1.5 min-w-0">
                    {obl.provider && <span className="text-[9px] text-slate-500 font-semibold uppercase shrink-0">{obl.provider}</span>}
                    {obl.provider && <span className="text-slate-600 text-[8px]">·</span>}
                    <span className="font-medium text-white text-[12px] truncate">{obl.name}</span>
                    {obl.category && <span className="text-[8px] text-slate-500 bg-slate-700/50 px-1.5 py-0.5 rounded shrink-0">{obl.category}</span>}
                </div>
            </td>
            <td className="px-3 py-2 text-center">
                <span className="text-[11px] font-mono text-slate-400" title="Due day — edit in the Obligations manager">{obl.due_day ?? '—'}</span>
            </td>
            <td className="px-3 py-2">
                <div className="flex items-center gap-1.5">
                    <select
                        value={obl.target_account_id || ''}
                        onChange={(e) => handleAssignAccount(obl.id, e.target.value)}
                        disabled={saving === obl.id}
                        title={inherited ? 'Inherited from the category rule — pick to override for this bill' : 'Move this bill to a different envelope'}
                        className={`flex-1 text-[11px] rounded-lg px-2 py-1 border outline-none transition disabled:opacity-50 ${obl.target_account_id ? 'bg-slate-700/60 text-white border-slate-600/50' : 'bg-blue-600/10 text-blue-200/70 border-blue-500/30'} focus:border-blue-500`}
                    >
                        <option value="">{inherited ? '⤷ via category rule' : '— move to envelope —'}</option>
                        {envelopeOptions.map(acc => <option key={acc.id} value={acc.id}>{acc.name}</option>)}
                    </select>
                </div>
            </td>
            <td className="px-3 py-2 text-center">
                {saving === obl.id
                    ? <div className="animate-spin rounded-full h-4 w-4 border-2 border-blue-500 border-t-transparent mx-auto" />
                    : <CheckCircle size={14} className="text-emerald-400 mx-auto" />}
            </td>
        </tr>
    );

    return (
        <div className="space-y-5 animate-fade-in">
            {/* Stats */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-gradient-to-br from-blue-900/30 to-slate-900/90 border border-blue-500/20 rounded-xl p-4 shadow-lg">
                    <p className="text-[10px] text-blue-400 uppercase tracking-wider font-semibold mb-1">Envelopes</p>
                    <p className="text-2xl font-bold text-white font-mono">{envelopeIds.length}</p>
                    <p className="text-[10px] text-blue-400/60 mt-1">Accounts you fund</p>
                </div>
                <div className="bg-gradient-to-br from-emerald-900/30 to-slate-900/90 border border-emerald-500/20 rounded-xl p-4 shadow-lg">
                    <p className="text-[10px] text-emerald-400 uppercase tracking-wider font-semibold mb-1">Assigned</p>
                    <p className="text-2xl font-bold text-white font-mono">{assignedCount}</p>
                    <p className="text-[10px] text-emerald-400/60 mt-1">of {totalCount} obligations</p>
                </div>
                <div className={`bg-gradient-to-br ${unassigned.length > 0 ? 'from-amber-900/30 to-slate-900/90 border-amber-500/20' : 'from-slate-800/90 to-slate-900/90 border-slate-700/50'} border rounded-xl p-4 shadow-lg`}>
                    <p className={`text-[10px] ${unassigned.length > 0 ? 'text-amber-400' : 'text-slate-400'} uppercase tracking-wider font-semibold mb-1`}>Unassigned</p>
                    <p className="text-2xl font-bold text-white font-mono">{totalCount - assignedCount}</p>
                    {unassigned.length > 0 && <p className="text-[10px] text-amber-400/60 mt-1">Need an envelope</p>}
                </div>
            </div>

            {/* Search */}
            <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                    type="text"
                    placeholder="Search obligations..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="w-full bg-slate-800/80 border border-slate-700/50 rounded-lg pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-blue-500/50 transition"
                />
            </div>

            {/* Envelope sections (keyed by account) */}
            <div className="space-y-3">
                {envelopeIds.map(envId => {
                    const acc = acctById[envId];
                    const items = groups[envId];
                    const isCollapsed = collapsed.has(envId);
                    const total = items.reduce((s, o) => s + (o.amount || 0), 0);
                    const w = acctWin[envId] || {};
                    const savingWin = saving === 'acct:' + envId;
                    return (
                        <div key={envId} className="bg-slate-900/70 backdrop-blur-sm border border-slate-700/50 rounded-xl overflow-hidden shadow-lg border-l-2 border-emerald-500/40">
                            {/* Envelope header */}
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-2.5 bg-slate-800/50">
                                <button onClick={() => toggle(envId)} className="flex items-center gap-2 hover:opacity-80 transition min-w-0">
                                    <div style={{ transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }} className="transition-transform duration-200">
                                        <ChevronRight size={12} className="text-slate-500" />
                                    </div>
                                    <Wallet size={13} className="text-emerald-400 shrink-0" />
                                    <h3 className="text-white font-semibold text-[12px] truncate">{acc?.name || 'Unknown account'}</h3>
                                    <span className="px-1.5 py-0.5 bg-slate-700/80 text-slate-400 rounded-full text-[9px] font-mono shrink-0">{items.length}</span>
                                    <span className="text-[10px] text-slate-500 font-mono shrink-0">{formatCurrency(total)}</span>
                                </button>
                                {/* Planned transfer window — owned by the envelope (account) */}
                                <div className="flex items-center gap-1.5" title="When you fund this envelope from salary each cycle (day of month). Saved to the account — not to any obligation.">
                                    <CalendarClock size={12} className="text-slate-500" />
                                    <span className="text-[9px] text-slate-500 uppercase tracking-wider">Fund</span>
                                    <input
                                        type="number" min="1" max="31" placeholder="–"
                                        value={w.from ?? ''}
                                        onChange={(e) => setWinInput(envId, 'from', e.target.value)}
                                        onBlur={(e) => commitWin(envId, 'from', e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                        disabled={savingWin}
                                        className="w-10 bg-slate-700/60 text-[11px] font-mono text-slate-200 text-center rounded-md px-1 py-1 border border-slate-600/50 outline-none focus:border-emerald-500 disabled:opacity-50 placeholder-slate-600"
                                    />
                                    <span className="text-slate-600 text-[10px]">→</span>
                                    <input
                                        type="number" min="1" max="31" placeholder="–"
                                        value={w.to ?? ''}
                                        onChange={(e) => setWinInput(envId, 'to', e.target.value)}
                                        onBlur={(e) => commitWin(envId, 'to', e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                        disabled={savingWin}
                                        className="w-10 bg-slate-700/60 text-[11px] font-mono text-slate-200 text-center rounded-md px-1 py-1 border border-slate-600/50 outline-none focus:border-emerald-500 disabled:opacity-50 placeholder-slate-600"
                                    />
                                    {savingWin && <div className="animate-spin rounded-full h-3 w-3 border-2 border-emerald-500 border-t-transparent" />}
                                </div>
                            </div>
                            {!isCollapsed && (
                                <table className="w-full text-left table-fixed">
                                    <thead className="bg-slate-800/30">
                                        <tr className="text-[8px] uppercase font-bold text-slate-500">
                                            <th className="px-4 py-1.5 w-[45%]">Obligation</th>
                                            <th className="px-3 py-1.5 text-center w-[8%]">Due</th>
                                            <th className="px-3 py-1.5 w-[40%]">Envelope</th>
                                            <th className="px-3 py-1.5 text-center w-[7%]"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {items.map(o => oblRow(o, { inherited: !o.target_account_id }))}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    );
                })}

                {/* Unassigned */}
                {unassigned.length > 0 && (
                    <div className="bg-slate-900/70 border border-amber-500/30 rounded-xl overflow-hidden shadow-lg border-l-2 border-amber-500/50">
                        <div className="flex items-center gap-2 px-4 py-2.5 bg-slate-800/50">
                            <button onClick={() => toggle('unassigned')} className="flex items-center gap-2 hover:opacity-80 transition">
                                <div style={{ transform: collapsed.has('unassigned') ? 'rotate(0deg)' : 'rotate(90deg)' }} className="transition-transform duration-200">
                                    <ChevronRight size={12} className="text-slate-500" />
                                </div>
                                <AlertTriangle size={13} className="text-amber-400" />
                                <h3 className="text-white font-semibold text-[12px]">Unassigned</h3>
                                <span className="px-1.5 py-0.5 bg-slate-700/80 text-slate-400 rounded-full text-[9px] font-mono">{unassigned.length}</span>
                            </button>
                        </div>
                        {!collapsed.has('unassigned') && (
                            <table className="w-full text-left table-fixed">
                                <thead className="bg-slate-800/30">
                                    <tr className="text-[8px] uppercase font-bold text-slate-500">
                                        <th className="px-4 py-1.5 w-[45%]">Obligation</th>
                                        <th className="px-3 py-1.5 text-center w-[8%]">Due</th>
                                        <th className="px-3 py-1.5 w-[40%]">Assign envelope</th>
                                        <th className="px-3 py-1.5 text-center w-[7%]"></th>
                                    </tr>
                                </thead>
                                <tbody>{unassigned.map(o => oblRow(o, { inherited: false }))}</tbody>
                            </table>
                        )}
                    </div>
                )}

                {envelopeIds.length === 0 && unassigned.length === 0 && (
                    <div className="text-center py-16 text-slate-500">
                        <Layers size={40} className="mx-auto mb-3 opacity-30" />
                        <p className="text-sm">No obligations yet.</p>
                    </div>
                )}
            </div>

            {/* Category routing (bulk default envelope per category) */}
            <div className="bg-slate-900/70 border border-slate-700/50 rounded-xl overflow-hidden shadow-lg">
                <button onClick={() => toggle('__catrules')} className="w-full flex items-center gap-2 px-4 py-2.5 bg-slate-800/50 hover:opacity-80 transition">
                    <div style={{ transform: collapsed.has('__catrules') ? 'rotate(0deg)' : 'rotate(90deg)' }} className="transition-transform duration-200">
                        <ChevronRight size={12} className="text-slate-500" />
                    </div>
                    <h3 className="text-slate-300 font-semibold text-[11px] uppercase tracking-wider">Category routing (defaults)</h3>
                </button>
                {!collapsed.has('__catrules') && (
                    <div className="p-4 space-y-2">
                        <p className="text-[10px] text-slate-500 mb-1">A category's default envelope — obligations in it inherit this unless individually overridden above.</p>
                        {[...new Set(obligations.map(o => o.category || 'Other'))].sort().map(cat => (
                            <div key={cat} className="flex items-center justify-between gap-2">
                                <span className="text-[11px] text-slate-300">{cat}</span>
                                <select
                                    value={categoryRules[cat]?.target_account_id || ''}
                                    onChange={(e) => handleSetCategoryRule(cat, e.target.value)}
                                    className={`text-[10px] rounded-lg px-2 py-1 border outline-none focus:border-blue-500 transition ${categoryRules[cat] ? 'bg-blue-600/20 text-blue-200 border-blue-500/40' : 'bg-slate-700/60 text-slate-300 border-slate-600/50'}`}
                                >
                                    <option value="">— none —</option>
                                    {envelopeOptions.map(acc => <option key={acc.id} value={acc.id}>{acc.name}</option>)}
                                </select>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
};

export default AllocationRules;
