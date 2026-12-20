import { Express } from 'express';
import { round2, signedBalance } from './ledger';

export const postingReportTitles: Record<string, string> = {
  'general-ledger-transactions': 'General Ledger Transactions',
  'tax-transactions': 'Tax Transactions',
  'realized-fx': 'Realized Currency Gains and Losses',
  'profit-loss': 'Profit and Loss',
  'balance-sheet': 'Balance Sheet',
  'inventory-by-location': 'Inventory Quantity by Location',
  'employee-statements': 'Employee Statements',
  'sales-by-custom-field': 'Sales by Custom Field',
};

export function registerPostingReports(app: Express, db: any) {
  app.get('/api/reports/posting/:reportId', async (req, res) => {
    try {
      const kind = String(req.params.reportId);
      if (!postingReportTitles[kind]) return res.status(404).json({ error: 'Report not found' });
      const from = req.query.from ? new Date(String(req.query.from)) : new Date(new Date().getFullYear(), 0, 1);
      const to = req.query.to ? new Date(String(req.query.to)) : new Date();
      if (isNaN(from.getTime()) || isNaN(to.getTime()) || from > to) return res.status(400).json({ error: 'Choose a valid date range' });
      to.setUTCHours(23, 59, 59, 999);
      const previousTo = new Date(from.getTime() - 1);
      const previousFrom = new Date(from.getTime() - (to.getTime() - from.getTime() + 1));
      const inRange = (date: any) => new Date(date) >= from && new Date(date) <= to;
      let rows: any[] = [];
      if (kind === 'inventory-by-location') {
        const ledger = await db.stockLedger.findMany({ where: { dimension: { not: 'owned' }, createdAt: { lte: to } }, include: { item: true, location: true } });
        const totals = new Map<string, any>();
        for (const entry of ledger) {
          const key = `${entry.itemId}|${entry.locationId}`;
          const row = totals.get(key) || { itemCode: entry.item.itemCode, item: entry.item.itemName, location: entry.location.name, quantity: 0 };
          row.quantity = Math.round((row.quantity + Number(entry.qtyChange)) * 10000) / 10000;
          totals.set(key, row);
        }
        rows = [...totals.values()];
      } else if (kind === 'sales-by-custom-field') {
        const invoices = await db.invoice.findMany({ where: { issueDate: { gte: from, lte: to }, status: { notIn: ['Draft', 'Cancelled', 'Void'] } }, include: { customer: true } });
        const field = String(req.query.field || '');
        if (!field) return res.status(400).json({ error: 'Enter the custom field name to group sales' });
        const totals = new Map<string, any>();
        for (const invoice of invoices) {
          const value = String(invoice.docOptions?.customFields?.[field] ?? '(Unassigned)');
          const key = `${value}|${invoice.currency || 'ZMW'}`;
          const row = totals.get(key) || { field, value, currency: invoice.currency || 'ZMW', invoices: 0, sales: 0 };
          row.invoices++;
          row.sales = round2(row.sales + Number(invoice.grandTotal || 0));
          totals.set(key, row);
        }
        rows = [...totals.values()];
      } else if (kind === 'employee-statements') {
        const [slips, payments] = await Promise.all([
          db.payslip.findMany({ include: { employee: true } }), db.payment.findMany(),
        ]);
        const entries: any[] = [];
        for (const slip of slips) entries.push({ employee: slip.employee.name, date: slip.date, reference: slip.reference, description: slip.description || 'Net pay', debit: 0, credit: Number(slip.netPay || 0) });
        const names = new Set(slips.map((s: any) => s.employee.name));
        for (const payment of payments) {
          if (!names.has(payment.paidToContact)) continue;
          const clearing = (Array.isArray(payment.items) ? payment.items : []).filter((i: any) => /employee clearing/i.test(i.account || ''));
          const debit = clearing.reduce((sum: number, i: any) => sum + Number(i.total || i.amount || 0), 0);
          if (debit) entries.push({ employee: payment.paidToContact, date: payment.date, reference: payment.reference, description: payment.description || 'Net pay payment', debit, credit: 0 });
        }
        entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
        const balances = new Map<string, number>();
        for (const entry of entries) {
          if (new Date(entry.date) > to) continue;
          const balance = round2((balances.get(entry.employee) || 0) + entry.credit - entry.debit);
          balances.set(entry.employee, balance);
          if (inRange(entry.date)) rows.push({ ...entry, date: new Date(entry.date).toISOString().slice(0, 10), balance });
        }
      } else {
        const ledger = await db.ledgerEntry.findMany({ where: { transactionDate: { lte: to } }, include: { account: true }, orderBy: [{ transactionDate: 'asc' }, { id: 'asc' }] });
        if (['profit-loss', 'balance-sheet'].includes(kind)) {
          const totals = new Map<string, any>();
          const types = kind === 'profit-loss' ? ['Income', 'Expense'] : ['Asset', 'Liability', 'Equity'];
          let currentEarnings = 0;
          let previousEarnings = 0;
          for (const entry of ledger) {
            const account = entry.account;
            const date = new Date(entry.transactionDate);
            const balance = signedBalance(account.accountType, Number(entry.debit || 0), Number(entry.credit || 0));
            if (kind === 'balance-sheet' && ['Income', 'Expense'].includes(account.accountType)) {
              const earnings = balance * (account.accountType === 'Income' ? 1 : -1);
              currentEarnings += earnings;
              if (date <= previousTo) previousEarnings += earnings;
            }
            if (!types.includes(account.accountType)) continue;
            const row = totals.get(account.id) || { code: account.code, account: account.name, type: account.accountType, current: 0, comparative: 0 };
            if (kind === 'balance-sheet' || date >= from) row.current = round2(row.current + balance);
            if (date <= previousTo && (kind === 'balance-sheet' || date >= previousFrom)) row.comparative = round2(row.comparative + balance);
            totals.set(account.id, row);
          }
          rows = [...totals.values()];
          if (kind === 'balance-sheet') rows.push({ code: '', account: 'Current earnings', type: 'Equity', current: round2(currentEarnings), comparative: round2(previousEarnings) });
        } else {
          rows = ledger.filter((entry: any) => inRange(entry.transactionDate) &&
            (kind !== 'tax-transactions' || /vat|tax (input|output)/i.test(entry.account.name)) &&
            (kind !== 'realized-fx' || /exchange gain|exchange loss|currency gain|currency loss|foreign exchange|realized fx/i.test(entry.account.name)))
            .map((entry: any) => ({ date: new Date(entry.transactionDate).toISOString().slice(0, 10), account: entry.account.name, transaction: entry.transactionType,
              debit: Number(entry.debit || 0), credit: Number(entry.credit || 0), currency: entry.currency,
              foreignDebit: Number(entry.foreignDebit || 0), foreignCredit: Number(entry.foreignCredit || 0), sourceDocumentId: entry.source_document_id }));
        }
      }
      res.json({ title: postingReportTitles[kind], from, to, comparativeFrom: previousFrom, comparativeTo: previousTo, rows });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });
}
