import React, { useContext, useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Download, RefreshCw, ShieldCheck } from 'lucide-react';
import { AuthContext } from '../context/AuthContext';
import api from '../services/api';

const formatTimestamp = (value) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown time';
};

const formatDetails = (details) => {
  if (!details || typeof details !== 'object') return String(details || '—');
  return Object.entries(details)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ');
};

const AuditLogs = () => {
  const { user } = useContext(AuthContext);
  const [filters, setFilters] = useState({ from: '', to: '', actor: '', action: '' });
  const [appliedFilters, setAppliedFilters] = useState({});
  const [logs, setLogs] = useState([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [exportNotice, setExportNotice] = useState('');

  const fetchLogs = async (targetPage = page, query = appliedFilters, showLoading = true) => {
    if (showLoading) setLoading(true);
    setError('');
    try {
      const { data } = await api.get('/audit-logs', { params: { ...query, page: targetPage, limit: 50 } });
      setLogs(data.logs);
      setTotal(data.total);
      setTotalPages(data.totalPages);
      setPage(data.page);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Unable to load administrator audit logs.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (user?.role === 'admin') {
      Promise.resolve().then(() => fetchLogs(1, {}, false));
    }
  }, [user?.role]);

  if (user?.role !== 'admin') return <Navigate to="/" replace />;

  const applyFilters = (event) => {
    event.preventDefault();
    const query = Object.fromEntries(
      Object.entries(filters).filter(([, value]) => value.trim()),
    );
    setAppliedFilters(query);
    fetchLogs(1, query);
  };

  const exportLogs = async () => {
    setExporting(true);
    setError('');
    try {
      const { data } = await api.get('/audit-logs/export', {
        params: appliedFilters,
        responseType: 'blob',
      });
      setExportNotice('The CSV includes up to the 50,000 newest matching records.');
      const url = URL.createObjectURL(data);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'netpulse-admin-audit-logs.csv';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Unable to download audit logs.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-900">
            <ShieldCheck className="h-5 w-5 text-sky-700" />
            Administrator audit logs
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Administrative changes and discovery requests, with the account and time that performed them.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => fetchLogs()}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 disabled:opacity-50"
          >
            <RefreshCw className="h-4 w-4" /> Refresh
          </button>
          <button
            type="button"
            onClick={exportLogs}
            disabled={exporting}
            className="inline-flex items-center gap-2 rounded-lg bg-sky-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Download className="h-4 w-4" /> {exporting ? 'Preparing CSV…' : 'Download CSV'}
          </button>
        </div>
      </div>

      <form onSubmit={applyFilters} className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-5">
        <label className="text-xs font-medium text-slate-600">
          From
          <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-2" />
        </label>
        <label className="text-xs font-medium text-slate-600">
          To
          <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-2" />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Admin
          <input value={filters.actor} onChange={(event) => setFilters({ ...filters, actor: event.target.value })} placeholder="Name or email" className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-2" />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Action
          <input value={filters.action} onChange={(event) => setFilters({ ...filters, action: event.target.value })} placeholder="e.g. SETTING_UPDATED" className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-2" />
        </label>
        <button type="submit" className="self-end rounded-md bg-slate-800 px-3 py-2 text-xs font-semibold text-white">Apply filters</button>
      </form>

      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
      {exportNotice && <p role="status" className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-sky-800">{exportNotice}</p>}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {loading ? (
          <p className="p-6 text-sm text-slate-500">Loading audit logs…</p>
        ) : logs.length === 0 ? (
          <p className="p-6 text-sm text-slate-500">No administrative actions match these filters.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-xs">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Time</th>
                  <th className="px-4 py-3">Admin</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Target</th>
                  <th className="px-4 py-3">Details</th>
                  <th className="px-4 py-3">IP address</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((entry) => (
                  <tr key={entry._id} className="align-top text-slate-700">
                    <td className="whitespace-nowrap px-4 py-3">{formatTimestamp(entry.timestamp)}</td>
                    <td className="px-4 py-3">
                      <div className="font-semibold">{entry.performedBy?.name || entry.performedByName || 'Unknown admin'}</div>
                      <div className="text-slate-500">{entry.performedBy?.email || entry.performedByEmail}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded bg-sky-50 px-2 py-1 font-mono font-semibold text-sky-800">{entry.action}</span>
                      <div className="mt-1 text-slate-500">{entry.category}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div>{entry.targetName || '—'}</div>
                      {entry.targetId && <div className="font-mono text-slate-400">{entry.targetId}</div>}
                    </td>
                    <td className="max-w-md whitespace-normal px-4 py-3">{formatDetails(entry.details)}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono">{entry.ipAddress || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center justify-between border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
          <span>{total.toLocaleString()} total entries</span>
          <div className="flex items-center gap-3">
            <button type="button" disabled={page <= 1 || loading} onClick={() => fetchLogs(page - 1)} className="rounded border border-slate-300 px-2.5 py-1.5 disabled:opacity-40">Previous</button>
            <span>Page {page} of {Math.max(totalPages, 1)}</span>
            <button type="button" disabled={page >= totalPages || loading} onClick={() => fetchLogs(page + 1)} className="rounded border border-slate-300 px-2.5 py-1.5 disabled:opacity-40">Next</button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AuditLogs;
