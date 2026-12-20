import React, { useEffect, useState } from 'react';
import apiService from '../../services/apiService';

export default function DocumentCustomFields({ documentType, values, onChange }: { documentType: string; values: Record<string, string>; onChange: (values: Record<string, string>) => void }) {
  const [fields, setFields] = useState<any[]>([]);
  const [error, setError] = useState('');
  useEffect(() => { apiService.getPostingSettings().then(s => setFields(s.customFields.filter((f: any) => f.documentType === documentType))).catch(() => setError('Unable to load custom fields.')); }, [documentType]);
  if (error) return <p role="alert" className="text-red-700">{error}</p>;
  if (!fields.length) return null;
  return <section className="bg-white border rounded-2xl p-6 space-y-4"><h2 className="font-bold">Custom Fields</h2><div className="grid md:grid-cols-2 gap-4">{fields.map(field => <label className="text-sm" key={field.name}>{field.name}{field.required ? ' *' : ''}<input required={field.required} className="block mt-1 w-full border rounded p-2" value={values[field.name] || ''} onChange={e => onChange({ ...values, [field.name]: e.target.value })} /></label>)}</div></section>;
}
