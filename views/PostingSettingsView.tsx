import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import apiService from '../services/apiService';

const types = ['invoice', 'quote', 'order', 'delivery', 'receipt', 'payment', 'purchase-enquiry', 'purchase-order', 'purchase-invoice', 'inventory-transfer', 'inventory-write-off', 'goods-received-note', 'inter-account-transfer', 'journal-entry', 'debit-note', 'credit-note', 'expense-claim', 'payslip'];
export default function PostingSettingsView() {
  const [settings, setSettings] = useState<any>(null);
  const [sales, setSales] = useState<any[]>([]);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { Promise.all([apiService.getPostingSettings(), apiService.getInvoices(), apiService.getPurchaseInvoices()]).then(([s, invoices, bills]) => { setSettings(s); setSales(invoices); setPurchases(bills); }).catch(e => setError(e.message)); }, []);
  const save = async () => {
    setBusy(true); setError(''); setMessage('');
    try { const data = await apiService.savePostingSettings(settings); setSettings(data); setMessage('Settings saved.'); }
    catch (e: any) { setError(e?.response?.data?.error || e.message); }
    finally { setBusy(false); }
  };
  const recurring = async () => {
    setBusy(true); setError(''); setMessage('');
    try { await apiService.savePostingSettings(settings); const result = await apiService.runRecurringInvoices(); setSettings(await apiService.getPostingSettings()); setMessage(`${result.created.length} draft invoices created for review.`); }
    catch (e: any) { setError(e?.response?.data?.error || e.message); }
    finally { setBusy(false); }
  };
  const updateRow = (key: string, index: number, patch: any) => setSettings((s: any) => ({ ...s, [key]: s[key].map((r: any, i: number) => i === index ? { ...r, ...patch } : r) }));
  const removeRow = (key: string, index: number) => setSettings((s: any) => ({ ...s, [key]: s[key].filter((_: any, i: number) => i !== index) }));
  return <main className="p-8 max-w-5xl space-y-6">
    <Link className="text-blue-700" to="/settings">Settings</Link><h1 className="text-2xl font-bold">Document Settings</h1>
    {error && <p role="alert" className="text-red-700">{error}</p>}{message && <p role="status">{message}</p>}
    {settings && <form className="space-y-8" onSubmit={e => { e.preventDefault(); save(); }}>
      <p>Date format: <strong>dd.mm.yyyy</strong></p>
      <section className="space-y-3"><h2 className="text-lg font-bold">Document Number Series</h2><p>Leave a prefix blank to use the existing series.</p>
        <div className="overflow-auto"><table className="w-full text-left"><thead><tr><th>Document type</th><th>Prefix</th><th>Digits</th><th>Starting number</th></tr></thead><tbody>{types.map(type => {
          const row = settings.series[type] || { prefix: '', digits: 4, startAt: 1 };
          const update = (patch: any) => setSettings((s: any) => { const series = { ...s.series, [type]: { ...row, ...patch } }; if (!series[type].prefix) delete series[type]; return { ...s, series }; });
          return <tr key={type}><td className="p-2">{type}</td><td><input aria-label={`${type} prefix`} className="border rounded p-2" value={row.prefix} onChange={e => update({ prefix: e.target.value })} /></td><td><input aria-label={`${type} digits`} className="border rounded p-2 w-20" type="number" min="1" max="12" value={row.digits} onChange={e => update({ digits: Number(e.target.value) })} /></td><td><input aria-label={`${type} starting number`} className="border rounded p-2 w-28" type="number" min="1" value={row.startAt} onChange={e => update({ startAt: Number(e.target.value) })} /></td></tr>;
        })}</tbody></table></div></section>
      <section className="space-y-3"><h2 className="text-lg font-bold">Custom Fields</h2>
        {settings.customFields.map((field: any, i: number) => <div className="flex flex-wrap gap-3" key={i}>
          <input aria-label="Custom field name" required className="border rounded p-2" placeholder="Field name" value={field.name} onChange={e => updateRow('customFields', i, { name: e.target.value })} />
          <select aria-label="Custom field document type" className="border rounded p-2" value={field.documentType} onChange={e => updateRow('customFields', i, { documentType: e.target.value })}><option value="invoice">Sales invoice</option><option value="purchase-invoice">Purchase invoice</option></select>
          <label><input type="checkbox" checked={!!field.required} onChange={e => updateRow('customFields', i, { required: e.target.checked })} /> Required</label>
          <button type="button" onClick={() => removeRow('customFields', i)}>Remove</button>
        </div>)}
        <button type="button" className="border rounded px-3 py-2" onClick={() => setSettings({ ...settings, customFields: [...settings.customFields, { name: '', documentType: 'invoice', required: false }] })}>Add custom field</button>
      </section>
      <section className="space-y-3"><h2 className="text-lg font-bold">Recurring Transactions</h2><p>Generate due invoices as drafts for review before posting.</p>
        {settings.recurring.map((row: any, i: number) => <div key={i} className="flex flex-wrap gap-3">
          <select aria-label="Recurring document type" className="border rounded p-2" value={row.documentType} onChange={e => updateRow('recurring', i, { documentType: e.target.value, sourceId: '' })}><option value="invoice">Sales invoice</option><option value="purchase-invoice">Purchase invoice</option></select>
          <select aria-label="Source invoice" required className="border rounded p-2" value={row.sourceId} onChange={e => updateRow('recurring', i, { sourceId: e.target.value })}><option value="">Source invoice</option>{(row.documentType === 'invoice' ? sales : purchases).map(inv => <option key={inv.id} value={inv.id}>{inv.reference}</option>)}</select>
          <label>Every months<input required className="block border rounded p-2 w-24" type="number" min="1" value={row.months} onChange={e => updateRow('recurring', i, { months: Number(e.target.value) })} /></label>
          <label>Next date<input required className="block border rounded p-2" type="date" value={row.nextDate} onChange={e => updateRow('recurring', i, { nextDate: e.target.value })} /></label>
          <label><input type="checkbox" checked={!!row.enabled} onChange={e => updateRow('recurring', i, { enabled: e.target.checked })} /> Enabled</label><button type="button" onClick={() => removeRow('recurring', i)}>Remove</button>
        </div>)}
        <button type="button" className="border rounded px-3 py-2 mr-3" onClick={() => setSettings({ ...settings, recurring: [...settings.recurring, { documentType: 'invoice', sourceId: '', months: 1, nextDate: new Date().toISOString().slice(0, 10), enabled: true }] })}>Add recurring transaction</button>
        <button disabled={busy} type="button" className="border rounded px-3 py-2" onClick={recurring}>Generate due drafts</button>
      </section><button disabled={busy} className="rounded bg-blue-700 text-white px-5 py-2">Save settings</button>
    </form>}
  </main>;
}
