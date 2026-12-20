import { Express } from 'express';

export const DOCUMENT_TYPES = ['invoice', 'quote', 'order', 'delivery', 'receipt', 'payment', 'purchase-enquiry', 'purchase-order', 'purchase-invoice', 'inventory-transfer', 'inventory-write-off', 'goods-received-note', 'inter-account-transfer', 'journal-entry', 'debit-note', 'credit-note', 'expense-claim', 'payslip'];
export const DEFAULT_POSTING_SETTINGS = { dateFormat: 'dd.mm.yyyy', series: {}, customFields: [], recurring: [] };

export async function readPostingSettings(db: any) {
  const rows = await db.$queryRawUnsafe(`SELECT value FROM master.system_settings WHERE key = 'posting_preferences'`);
  return { ...DEFAULT_POSTING_SETTINGS, ...(rows[0]?.value || {}) };
}

export async function validateCustomFields(db: any, documentType: string, options: any) {
  const settings = await readPostingSettings(db);
  for (const field of settings.customFields) {
    if (field.documentType === documentType && field.required && !String(options?.customFields?.[field.name] || '').trim()) {
      throw Object.assign(new Error(`${field.name} is required`), { statusCode: 400 });
    }
  }
}

export function registerPostingSettings(app: Express, db: any) {
  app.get('/api/settings/posting', async (_req, res) => {
    try { res.json(await readPostingSettings(db)); } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  app.put('/api/settings/posting', async (req, res) => {
    try {
      const { series = {}, customFields = [], recurring = [] } = req.body;
      for (const [type, value] of Object.entries(series) as [string, any][]) {
        if (!DOCUMENT_TYPES.includes(type) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/.test(value.prefix || '') || !Number.isInteger(value.digits) || value.digits < 1 || value.digits > 12 || !Number.isInteger(value.startAt) || value.startAt < 1) throw new Error('Use a valid document type, prefix, digit count (1–12) and starting number');
      }
      if (!Array.isArray(customFields) || customFields.some(f => !f.name?.trim() || !['invoice', 'purchase-invoice'].includes(f.documentType))) throw new Error('Custom fields need a name and a supported invoice type');
      if (!Array.isArray(recurring) || recurring.some(r => !['invoice', 'purchase-invoice'].includes(r.documentType) || !/^[0-9a-f-]{36}$/i.test(r.sourceId || '') || !Number.isInteger(r.months) || r.months < 1 || isNaN(new Date(r.nextDate).getTime()))) throw new Error('Recurring templates need a source invoice, a valid next date and a positive interval in months');
      const value = { dateFormat: 'dd.mm.yyyy', series, customFields, recurring };
      await db.$executeRawUnsafe(`INSERT INTO master.system_settings (key, value) VALUES ('posting_preferences', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, JSON.stringify(value));
      res.json(value);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });
  // Explicitly generate drafts for review. Recurrence never silently posts accounting entries.
  app.post('/api/settings/posting/recurring/run', async (_req, res) => {
    try {
      const created = await db.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT key FROM master.system_settings WHERE key = 'posting_preferences' FOR UPDATE`);
        const settings = await readPostingSettings(tx);
        const output: any[] = [];
        const today = new Date().toISOString().slice(0, 10);
        for (const template of settings.recurring) {
          if (!template.enabled || template.nextDate > today) continue;
          const model = template.documentType === 'invoice' ? tx.invoice : tx.invoices;
          const source = await model.findUnique({ where: { id: template.sourceId }, include: { items: true } });
          if (!source) throw new Error('A recurring source invoice no longer exists');
          const { id, items, createdAt, created_at, ...data } = source;
          const sequence = `${Date.now()}-${output.length}`;
          data.reference = `DRAFT-${sequence}`;
          data.status = 'Draft';
          if (template.documentType === 'invoice') { data.issueDate = new Date(template.nextDate); data.balanceDue = data.grandTotal; }
          else data.created_at = new Date(template.nextDate);
          data.docOptions = { ...(data.docOptions || {}), recurringSourceId: source.id };
          const lineData = items.map((line: any) => { const { id, invoiceId, ...values } = line; return values; });
          const draft = await model.create({ data: { ...data, items: { create: lineData } } });
          output.push({ id: draft.id, documentType: template.documentType, reference: draft.reference });
          const next = new Date(`${template.nextDate}T00:00:00Z`);
          const day = next.getUTCDate(); next.setUTCDate(1); next.setUTCMonth(next.getUTCMonth() + template.months);
          const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
          next.setUTCDate(Math.min(day, lastDay));
          template.nextDate = next.toISOString().slice(0, 10);
        }
        await tx.$executeRawUnsafe(`UPDATE master.system_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'posting_preferences'`, JSON.stringify(settings));
        return output;
      });
      res.json({ created });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });
}
