import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import apiService from '../services/apiService';
import { formatDateDMY } from '../utils/dateUtils';

export const POSTING_REPORTS: Record<string, string> = {
  'general-ledger-transactions': 'General Ledger Transactions', 'tax-transactions': 'Tax Transactions',
  'realized-fx': 'Realized Currency Gains and Losses', 'profit-loss': 'Profit and Loss',
  'balance-sheet': 'Balance Sheet', 'inventory-by-location': 'Inventory Quantity by Location',
  'employee-statements': 'Employee Statements', 'sales-by-custom-field': 'Sales by Custom Field',
};

export default function PostingReportsView() {
  const { reportId = 'general-ledger-transactions' } = useParams();
  const [from, setFrom] = useState(`${new Date().getFullYear()}-01-01`);
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [field, setField] = useState('');
  const [report, setReport] = useState<any>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setReport(null);
    setError('');
    if (reportId === 'sales-by-custom-field' && !field.trim()) return;
    setBusy(true);
    apiService.getPostingReport(reportId, { from, to, field }).then(data => {
      if (active) setReport(data);
    }).catch(err => { if (active) setError(err?.response?.data?.error || err.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [reportId, refresh]);
  const rows: Record<string, any>[] = report?.rows || [];
  const columns = rows[0] ? Object.keys(rows[0]).filter(c => c !== 'sourceDocumentId') : [];
  const label = (key: string) => key.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase());
  const csv = () => {
    const cell = (value: any) => {
      let text = String(value ?? '');
      if (typeof value !== 'number' && /^[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replace(/"/g, '""')}"`;
    };
    const content = [columns.map(label), ...rows.map(row => columns.map(c => row[c]))].map(row => row.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = `${reportId}.csv`; a.click(); URL.revokeObjectURL(url);
  };
  return <main className="p-8 space-y-6">
    <Link to="/reports" className="text-blue-700">Reports</Link>
    <h1 className="text-2xl font-bold">{POSTING_REPORTS[reportId] || 'Report'}</h1>
    <form className="flex flex-wrap items-end gap-4 print:hidden" onSubmit={e => { e.preventDefault(); setRefresh(v => v + 1); }}>
      <label>From<input className="block border rounded p-2" type="date" value={from} onChange={e => setFrom(e.target.value)} required /></label>
      <label>To<input className="block border rounded p-2" type="date" value={to} onChange={e => setTo(e.target.value)} required /></label>
      {reportId === 'sales-by-custom-field' && <label>Custom field<input className="block border rounded p-2" value={field} onChange={e => setField(e.target.value)} required /></label>}
      <button className="border rounded px-4 py-2" disabled={busy}>Run report</button>
      <button className="border rounded px-4 py-2" type="button" onClick={csv} disabled={!rows.length}>Export CSV</button>
      <button className="border rounded px-4 py-2" type="button" onClick={() => window.print()}>Print</button>
    </form>
    {report && <p>{formatDateDMY(report.from)} to {formatDateDMY(report.to)}{['profit-loss', 'balance-sheet'].includes(reportId) && ` · Comparative ${formatDateDMY(report.comparativeFrom)} to ${formatDateDMY(report.comparativeTo)}`} · Amounts in ZMW unless a currency is shown.</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {busy ? <p>Loading report…</p> : report && !rows.length ? <p>No transactions for this period.</p> : <div className="overflow-x-auto"><table className="w-full border-collapse text-sm">
      <thead><tr>{columns.map(c => <th className="border p-3 text-left bg-slate-100" key={c}>{label(c)}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>{columns.map(c => <td className="border p-3" key={c}>{c === 'date' ? formatDateDMY(row[c]) : typeof row[c] === 'number' ? row[c].toLocaleString(undefined, { maximumFractionDigits: 4 }) : String(row[c] ?? '')}</td>)}</tr>)}</tbody>
    </table></div>}
  </main>;
}
