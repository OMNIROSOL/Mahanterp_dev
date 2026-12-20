/**
 * General ledger posting for the ERP.
 * Documents write balanced Debit + Credit rows; Summary / Trial Balance
 * recalculate from these lines. Edit/delete clears by source_document_id then re-posts.
 * Debit/Credit are always base currency (ZMW). Foreign amounts stay on the line.
 */

import { BASE_CURRENCY, currencyCode, documentFx, ensureMultiCurrencyColumns } from './currency';

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

let allocationTablesReady = false;

export async function ensureAllocationTables(db: any) {
  if (allocationTablesReady) return;
  try {
    await db.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sales.receipt_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_id UUID NOT NULL,
        invoice_id UUID NOT NULL,
        amount DECIMAL(15, 2) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await db.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS finance.payment_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payment_id UUID NOT NULL,
        invoice_id UUID NOT NULL,
        amount DECIMAL(15, 2) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await db.$executeRawUnsafe(`ALTER TABLE finance.payment_allocations ADD COLUMN IF NOT EXISTS invoice_id UUID`);
    await db.$executeRawUnsafe(`ALTER TABLE finance.payment_allocations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now()`);
    await db.$executeRawUnsafe(`
      UPDATE finance.payment_allocations
      SET invoice_id = purchase_invoice_id
      WHERE invoice_id IS NULL AND purchase_invoice_id IS NOT NULL
    `).catch(() => null);
    await db.$executeRawUnsafe(`
      ALTER TABLE finance.payment_allocations DROP CONSTRAINT IF EXISTS payment_allocations_payment_id_fkey
    `).catch(() => null);
    await db.$executeRawUnsafe(`
      ALTER TABLE sales.credit_note_items ADD COLUMN IF NOT EXISTS discount DECIMAL(15, 2) DEFAULT 0
    `).catch(() => null);
    allocationTablesReady = true;
  } catch (err) {
    console.error('[ledger] could not ensure allocation tables', err);
  }
  await ensureMultiCurrencyColumns(db);
}

export async function listReceiptAllocations(db: any, receiptId?: string, invoiceId?: string) {
  await ensureAllocationTables(db);
  if (receiptId) {
    return db.$queryRawUnsafe(
      `SELECT id, receipt_id AS "receiptId", invoice_id AS "invoiceId", amount, created_at AS "createdAt"
       FROM sales.receipt_allocations WHERE receipt_id = $1::uuid`,
      receiptId
    );
  }
  if (invoiceId) {
    return db.$queryRawUnsafe(
      `SELECT id, receipt_id AS "receiptId", invoice_id AS "invoiceId", amount, created_at AS "createdAt"
       FROM sales.receipt_allocations WHERE invoice_id = $1::uuid ORDER BY created_at ASC`,
      invoiceId
    );
  }
  return [];
}

export async function listPaymentAllocations(db: any, paymentId?: string) {
  await ensureAllocationTables(db);
  if (!paymentId) {
    return db.$queryRawUnsafe(
      `SELECT invoice_id AS "invoiceId", COALESCE(SUM(amount), 0) AS amount
       FROM finance.payment_allocations GROUP BY invoice_id`
    );
  }
  return db.$queryRawUnsafe(
    `SELECT id, payment_id AS "paymentId", invoice_id AS "invoiceId", amount, created_at AS "createdAt"
     FROM finance.payment_allocations WHERE payment_id = $1::uuid`,
    paymentId
  );
}

export async function purchaseDebitCredits(db: any): Promise<Record<string, number>> {
  const notes = await db.debitNote.findMany({ where: { status: { not: 'Draft' } } });
  const credits: Record<string, number> = {};
  for (const note of notes) {
    if (['Cancelled', 'Void'].includes(note.status)) continue;
    const id = note.docOptions?.purchaseInvoiceId;
    if (id && /^[0-9a-f-]{36}$/i.test(id)) credits[id] = round2((credits[id] || 0) + Number(note.amount || 0));
  }
  return credits;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type JournalLine = {
  accountId: string;
  customerId?: string | null;
  supplierId?: string | null;
  debit?: number;
  credit?: number;
  foreignDebit?: number;
  foreignCredit?: number;
  currency?: string;
  exchangeRate?: number;
  description?: string;
};

export type ControlKey =
  | 'AR'
  | 'AP'
  | 'SALES'
  | 'INVENTORY'
  | 'SUSPENSE'
  | 'EXPENSE_CLAIMS'
  | 'CUSTOMER_ADVANCES'
  | 'SUPPLIER_PREPAYMENTS'
  | 'FX'
  | 'EMPLOYEE_CLEARING'
  | 'VAT_OUTPUT'
  | 'VAT_INPUT'
  | 'COGS'
  | 'BANK_CHARGES'
  | 'EQUITY';

const CONTROL: Record<ControlKey, { names: string[]; code: string; type: string; payment?: boolean }> = {
  AR: { names: ['Accounts Receivable', 'Trade Receivables'], code: '1100', type: 'Asset' },
  AP: { names: ['Accounts Payable', 'Trade Payables'], code: '2100', type: 'Liability' },
  SALES: { names: ['Sales', 'Sales Income', 'Inventory Sales', 'Revenue'], code: '4100', type: 'Income' },
  INVENTORY: { names: ['Inventory on hand', 'Inventory on Hand', 'Inventory'], code: '1200', type: 'Asset' },
  SUSPENSE: { names: ['Suspense'], code: '1900', type: 'Asset' },
  EXPENSE_CLAIMS: { names: ['Expense Claims Payable'], code: 'LIAB-EXP-CLAIMS', type: 'Liability' },
  CUSTOMER_ADVANCES: { names: ['Customer advances', 'Customer Advances', 'Customer deposits'], code: '2200', type: 'Liability' },
  SUPPLIER_PREPAYMENTS: { names: ['Supplier prepayments', 'Prepaid to suppliers'], code: '1300', type: 'Asset' },
  FX: { names: ['Foreign Exchange Gains and Losses', 'Realized FX Gain/Loss', 'Exchange Gains/Losses'], code: 'FXGL', type: 'Expense' },
  EMPLOYEE_CLEARING: { names: ['Employee clearing account', 'Employee Clearing'], code: '2150', type: 'Liability' },
  VAT_OUTPUT: { names: ['VAT Output', 'VAT output liability', 'Tax payable', 'VAT Payable'], code: '2110', type: 'Liability' },
  VAT_INPUT: { names: ['VAT Input', 'VAT input asset', 'Tax receivable', 'VAT on Purchases'], code: '1210', type: 'Asset' },
  COGS: { names: ['Cost of Goods Sold', 'Cost of sales', 'Cost of Sales'], code: '5000', type: 'Expense' },
  BANK_CHARGES: { names: ['Bank Charges', 'Bank charges expense', 'Bank Fees'], code: '5400', type: 'Expense' },
  EQUITY: { names: ['Retained Earnings', 'Owner\'s Equity', 'Capital Accounts'], code: '3000', type: 'Equity' },
};

export function fxLine(
  accountId: string,
  side: 'debit' | 'credit',
  foreignAmount: number,
  currency: string,
  rate: number
): JournalLine {
  const foreign = round2(foreignAmount);
  const base = round2(foreign * (currency === BASE_CURRENCY ? 1 : rate));
  if (side === 'debit') {
    return { accountId, debit: base, credit: 0, foreignDebit: foreign, foreignCredit: 0, currency, exchangeRate: rate };
  }
  return { accountId, debit: 0, credit: base, foreignDebit: 0, foreignCredit: foreign, currency, exchangeRate: rate };
}

async function realizedFxForAllocations(
  db: any,
  allocations: { invoiceId: string; amount: number }[] | undefined,
  settlementRate: number,
  kind: 'payment' | 'receipt'
) {
  let bookedBase = 0;
  let settlementBase = 0;
  let fc = 0;
  for (const a of allocations || []) {
    const amt = round2(Number(a.amount || 0));
    if (!a.invoiceId || amt <= 0) continue;
    const inv = kind === 'payment'
      ? await db.invoices.findUnique({ where: { id: a.invoiceId } }).catch(() => null)
      : await db.invoice.findUnique({ where: { id: a.invoiceId } }).catch(() => null);
    if (!inv) continue;
    const { rate } = documentFx(inv);
    bookedBase = round2(bookedBase + amt * rate);
    settlementBase = round2(settlementBase + amt * settlementRate);
    fc = round2(fc + amt);
  }
  return { bookedBase, settlementBase, fc, fxBase: round2(settlementBase - bookedBase) };
}

export function signedBalance(accountType: string, debit: number, credit: number) {
  if (['Asset', 'Expense'].includes(accountType)) return round2(debit - credit);
  return round2(credit - debit);
}

async function partyJournalPositions(db: any, field: 'customerId' | 'supplierId') {
  const entries = await db.ledgerEntry.findMany({ where: { [field]: { not: null }, transactionType: { startsWith: 'Journal Entry' } } });
  const positions: Record<string, { foreign: number; base: number }> = {};
  for (const entry of entries) {
    const id = entry[field];
    const sign = field === 'customerId' ? 1 : -1;
    const foreign = currencyCode(entry.currency) === BASE_CURRENCY
      ? Number(entry.debit || 0) - Number(entry.credit || 0)
      : Number(entry.foreignDebit || 0) - Number(entry.foreignCredit || 0);
    const current = positions[id] || { foreign: 0, base: 0 };
    current.foreign = round2(current.foreign + foreign * sign);
    current.base = round2(current.base + (Number(entry.debit || 0) - Number(entry.credit || 0)) * sign);
    positions[id] = current;
  }
  return positions;
}

export async function customersMoneyPositions(db: any, customers: { id: string; name: string }[]) {
  await ensureAllocationTables(db);
  const journals = await partyJournalPositions(db, 'customerId');
  const [invoices, receipts, allocRows] = await Promise.all([
    db.invoice.findMany({ where: { status: { notIn: ['Draft', 'Cancelled', 'Void'] } }, select: { customerId: true, balanceDue: true, grandTotal: true, currency: true, exchangeRate: true, docOptions: true } }),
    db.receipt.findMany({ select: { id: true, paidByContact: true, amount: true, currency: true, exchangeRate: true } }),
    db.$queryRawUnsafe(`SELECT receipt_id AS "receiptId", amount FROM sales.receipt_allocations`).catch(() => []),
  ]);

  const allocatedByReceipt: Record<string, number> = {};
  for (const row of allocRows || []) {
    const id = String(row.receiptId);
    allocatedByReceipt[id] = round2((allocatedByReceipt[id] || 0) + Number(row.amount || 0));
  }

  const debitByCustomer: Record<string, number> = {};
  const debitBaseByCustomer: Record<string, number> = {};
  for (const invoice of invoices || []) {
    const due = Math.max(0, Number(invoice.balanceDue ?? invoice.grandTotal ?? 0));
    const { rate } = documentFx(invoice);
    debitByCustomer[invoice.customerId] = round2((debitByCustomer[invoice.customerId] || 0) + due);
    debitBaseByCustomer[invoice.customerId] = round2((debitBaseByCustomer[invoice.customerId] || 0) + due * rate);
  }

  const byId: Record<string, { debit: number; debitBase: number; advance: number; advanceBase: number; balance: number; balanceBase: number }> = {};
  for (const customer of customers) {
    const debit = (debitByCustomer[customer.id] || 0) + (journals[customer.id]?.foreign || 0);
    const debitBase = (debitBaseByCustomer[customer.id] || 0) + (journals[customer.id]?.base || 0);
    const theirs = (receipts || []).filter((r: any) => r.paidByContact === customer.name);
    const received = theirs.reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0);
    const allocated = theirs.reduce((sum: number, r: any) => sum + (allocatedByReceipt[r.id] || 0), 0);
    const advance = round2(Math.max(0, received - allocated));
    const advanceBase = round2(theirs.reduce((sum: number, r: any) => {
      const { rate } = documentFx(r);
      const free = Math.max(0, Number(r.amount || 0) - (allocatedByReceipt[r.id] || 0));
      return sum + free * rate;
    }, 0));
    byId[customer.id] = {
      debit,
      debitBase,
      advance,
      advanceBase,
      balance: round2(debit - advance),
      balanceBase: round2(debitBase - advanceBase),
    };
  }
  return byId;
}

export async function customerMoneyPosition(db: any, customer: { id: string; name: string }) {
  const map = await customersMoneyPositions(db, [customer]);
  return map[customer.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };
}

export async function suppliersMoneyPositions(db: any, suppliers: { id: string; name: string }[]) {
  await ensureAllocationTables(db);
  const debitCredits = await purchaseDebitCredits(db);
  const journals = await partyJournalPositions(db, 'supplierId');
  const [invoices, payments, allocByInvoice, allocByPayment] = await Promise.all([
    db.invoices.findMany({ where: { status: { notIn: ['Draft', 'Cancelled', 'Void'] } }, select: { id: true, supplier_id: true, grand_total: true, currency: true, exchangeRate: true, docOptions: true } }),
    db.payment.findMany({ select: { id: true, paidToContact: true, amount: true, currency: true, exchangeRate: true } }),
    db.$queryRawUnsafe(
      `SELECT invoice_id AS "invoiceId", COALESCE(SUM(amount), 0) AS amount
       FROM finance.payment_allocations GROUP BY invoice_id`
    ).catch(() => []),
    db.$queryRawUnsafe(
      `SELECT payment_id AS "paymentId", COALESCE(SUM(amount), 0) AS amount
       FROM finance.payment_allocations GROUP BY payment_id`
    ).catch(() => []),
  ]);

  const paidByInvoice: Record<string, number> = {};
  for (const row of allocByInvoice || []) {
    paidByInvoice[String(row.invoiceId)] = Number(row.amount || 0);
  }
  const allocatedByPayment: Record<string, number> = {};
  for (const row of allocByPayment || []) {
    allocatedByPayment[String(row.paymentId)] = Number(row.amount || 0);
  }

  const debitBySupplier: Record<string, number> = {};
  const debitBaseBySupplier: Record<string, number> = {};
  for (const invoice of invoices || []) {
    const due = Math.max(0, Number(invoice.grand_total || 0) - (paidByInvoice[invoice.id] || 0) - (debitCredits[invoice.id] || 0));
    const { rate } = documentFx(invoice);
    debitBySupplier[invoice.supplier_id] = round2((debitBySupplier[invoice.supplier_id] || 0) + due);
    debitBaseBySupplier[invoice.supplier_id] = round2((debitBaseBySupplier[invoice.supplier_id] || 0) + due * rate);
  }

  const byId: Record<string, { debit: number; debitBase: number; advance: number; advanceBase: number; balance: number; balanceBase: number }> = {};
  for (const supplier of suppliers) {
    const debit = (debitBySupplier[supplier.id] || 0) + (journals[supplier.id]?.foreign || 0);
    const debitBase = (debitBaseBySupplier[supplier.id] || 0) + (journals[supplier.id]?.base || 0);
    const theirs = (payments || []).filter((p: any) => p.paidToContact === supplier.name);
    const paidOut = theirs.reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);
    const allocated = theirs.reduce((sum: number, p: any) => sum + (allocatedByPayment[p.id] || 0), 0);
    const advance = round2(Math.max(0, paidOut - allocated));
    const advanceBase = round2(theirs.reduce((sum: number, p: any) => {
      const { rate } = documentFx(p);
      const free = Math.max(0, Number(p.amount || 0) - (allocatedByPayment[p.id] || 0));
      return sum + free * rate;
    }, 0));
    byId[supplier.id] = {
      debit,
      debitBase,
      advance,
      advanceBase,
      balance: round2(debit - advance),
      balanceBase: round2(debitBase - advanceBase),
    };
  }
  return byId;
}

export async function supplierMoneyPosition(db: any, supplier: { id: string; name: string }) {
  const map = await suppliersMoneyPositions(db, [supplier]);
  return map[supplier.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };
}

export async function getControlAccount(db: any, key: ControlKey) {
  const spec = CONTROL[key];
  const found = await db.chartOfAccount.findFirst({
    where: {
      OR: [
        ...spec.names.map((name) => ({ name: { equals: name, mode: 'insensitive' } })),
        { code: spec.code },
      ],
    },
  });
  if (found) return found;
  return db.chartOfAccount.create({
    data: {
      name: spec.names[0],
      code: spec.code,
      accountType: spec.type,
      isPaymentAccount: spec.payment || false,
      currency: BASE_CURRENCY,
    },
  });
}

export async function resolveAccount(db: any, identifier?: string | null) {
  const raw = (identifier || '').trim();
  if (!raw) return getControlAccount(db, 'SUSPENSE');

  if (UUID_RE.test(raw)) {
    const byId = await db.chartOfAccount.findUnique({ where: { id: raw } });
    if (byId) return byId;
  }

  const lower = raw.toLowerCase();
  if (lower.includes('inventory')) return getControlAccount(db, 'INVENTORY');
  if (lower.includes('cost of sales') || lower.includes('cost of goods sold')) return getControlAccount(db, 'COGS');
  if (lower.includes('vat output') || lower.includes('vat payable')) return getControlAccount(db, 'VAT_OUTPUT');
  if (lower.includes('vat input')) return getControlAccount(db, 'VAT_INPUT');
  if (lower.includes('bank charge') || lower.includes('bank fee')) return getControlAccount(db, 'BANK_CHARGES');
  if (lower.includes('employee clearing')) return getControlAccount(db, 'EMPLOYEE_CLEARING');
  if (lower.includes('receivable')) return getControlAccount(db, 'AR');
  if (lower.includes('payable')) return getControlAccount(db, 'AP');
  if (lower.includes('advance') || lower.includes('deposit')) return getControlAccount(db, 'CUSTOMER_ADVANCES');
  if (lower.includes('prepay')) return getControlAccount(db, 'SUPPLIER_PREPAYMENTS');
  if (lower.includes('sales') || lower.includes('revenue')) return getControlAccount(db, 'SALES');

  const match = await db.chartOfAccount.findFirst({
    where: {
      OR: [
        { name: { equals: raw, mode: 'insensitive' } },
        { code: { equals: raw, mode: 'insensitive' } },
      ],
    },
  });
  if (match) return match;

  return getControlAccount(db, 'SUSPENSE');
}

export async function reverseJournal(db: any, sourceDocumentId: string) {
  if (!sourceDocumentId) return;
  await db.ledgerEntry.deleteMany({ where: { source_document_id: sourceDocumentId } });
}

export async function postJournal(
  db: any,
  opts: {
    sourceDocumentId: string;
    transactionType: string;
    date?: Date | null;
    lines: JournalLine[];
  }
) {
  await ensureMultiCurrencyColumns(db);
  await reverseJournal(db, opts.sourceDocumentId);

  const lines = (opts.lines || [])
    .map((l) => ({
      accountId: l.accountId,
      customerId: l.customerId || null,
      supplierId: l.supplierId || null,
      debit: round2(l.debit || 0),
      credit: round2(l.credit || 0),
      foreignDebit: round2(l.foreignDebit || 0),
      foreignCredit: round2(l.foreignCredit || 0),
      currency: l.currency || BASE_CURRENCY,
      exchangeRate: Number(l.exchangeRate) || 1,
    }))
    .filter((l) => l.accountId && (l.debit > 0.0001 || l.credit > 0.0001));

  if (!lines.length) return;

  const debit = round2(lines.reduce((s, l) => s + l.debit, 0));
  const credit = round2(lines.reduce((s, l) => s + l.credit, 0));
  if (Math.abs(debit - credit) > 0.05) {
    throw new Error(`Unbalanced journal (${opts.transactionType}): Dr ${debit.toFixed(2)} Cr ${credit.toFixed(2)}`);
  }

  const drift = round2(debit - credit);
  if (Math.abs(drift) > 0 && Math.abs(drift) <= 0.05) {
    const last = lines[lines.length - 1];
    if (drift > 0) last.credit = round2(last.credit + drift);
    else last.debit = round2(last.debit - drift);
  }

  await db.ledgerEntry.createMany({
    data: lines.map((l) => ({
      accountId: l.accountId,
      customerId: l.customerId,
      supplierId: l.supplierId,
      transactionDate: opts.date || new Date(),
      debit: l.debit,
      credit: l.credit,
      currency: l.currency,
      exchangeRate: l.exchangeRate,
      foreignDebit: l.foreignDebit,
      foreignCredit: l.foreignCredit,
      transactionType: opts.transactionType,
      source_document_id: opts.sourceDocumentId,
    })),
  });
}

function lineAmount(item: any) {
  const total = Number(item?.total ?? item?.totalAmount ?? 0);
  if (total) return round2(total);
  const qty = Number(item?.qty || 1);
  const price = Number(item?.amount ?? item?.unitPrice ?? 0);
  const discount = Number(item?.discount || 0);
  const gross = qty * price;
  const discounted = discount > 0 && discount <= 100 ? gross * (1 - discount / 100) : gross - (discount > 100 ? 0 : 0);
  return round2(discounted);
}

function invoiceStatus(grandTotal: number, balanceDue: number) {
  if (balanceDue <= 0.01) return 'Paid';
  if (balanceDue < grandTotal - 0.01) return 'Partial';
  return 'Unpaid';
}

export async function syncPurchaseInvoiceStock(db: any, invoiceId: string, items: any[], rate: number, isDelete = false) {
  try {
    const existingLedgers = await db.stockLedger.findMany({
      where: { sourceDocumentId: invoiceId, transactionType: 'Purchase Invoice' }
    });
    for (const leg of existingLedgers) {
      if (leg.itemId && Number(leg.qtyChange) !== 0) {
        const current = await db.item.findUnique({ where: { id: leg.itemId } });
        const remaining = Number(current.qtyOwned || 0) - Number(leg.qtyChange);
        const remainingValue = Number(current.qtyOwned || 0) * Number(current.purchasePrice || 0)
          - Number(leg.qtyChange) * Number(leg.unitCostBase ?? current.purchasePrice ?? 0);
        if (remaining > 0 && remainingValue < -0.05) throw new Error('Invoice correction requires inventory cost reconciliation');
        await db.item.update({
          where: { id: leg.itemId },
          data: { qtyOwned: { decrement: Number(leg.qtyChange) }, purchasePrice: remaining > 0 ? Math.round(remainingValue / remaining * 1e6) / 1e6 : 0 }
        });
        await db.inventoryUnitCost.create({ data: {
          itemId: leg.itemId, itemName: current.itemName, unitCost: remaining > 0 ? Math.round(remainingValue / remaining * 1e6) / 1e6 : 0,
          minSellingPrice: Number(current.sellingPrice || 0), division: 'WAREHOUSE', date: new Date()
        } });
      }
    }
    await db.stockLedger.deleteMany({
      where: { sourceDocumentId: invoiceId, transactionType: 'Purchase Invoice' }
    });

    if (!isDelete && items && items.length) {
      let totalLandedCost = 0;
      const inv = await db.invoices.findUnique({ where: { id: invoiceId } });
      if (inv && inv.docOptions) {
        const opts = (typeof inv.docOptions === 'string' ? JSON.parse(inv.docOptions) : inv.docOptions) as any;
        const ic = opts.importCosts || {};
        totalLandedCost = round2(
          (parseFloat(ic.freight) || 0) +
          (parseFloat(ic.transport) || 0) +
          (parseFloat(ic.handling) || 0) +
          (parseFloat(ic.bankCharges) || 0) +
          (parseFloat(ic.customsDuty) || 0) +
          (parseFloat(ic.doubling) || 0) +
          (parseFloat(ic.insurance) || 0)
        );
      }

      const totalInvoiceItemsValue = items.reduce((sum: number, it: any) => {
        return sum + (it.itemId ? (Number(it.qty || 0) * Number(it.unitPrice || 0)) : 0);
      }, 0);

      for (const item of items) {
        if (!item.itemId) continue;
        const qty = Number(item.qty || 0);
        if (qty <= 0) continue;
        const unitPrice = Number(item.unitPrice || 0);
        const itemSubtotal = qty * unitPrice;
        let allocatedLandedCost = 0;
        if (totalLandedCost > 0 && totalInvoiceItemsValue > 0) {
          allocatedLandedCost = round2((itemSubtotal / totalInvoiceItemsValue) * totalLandedCost);
        }
        const unitLandedCost = qty > 0 ? (allocatedLandedCost / qty) : 0;
        const taxCode = String(item.taxCode || '').toLowerCase();
        const hasVat = taxCode.includes('16') || taxCode.includes('vat');
        const lineNet = inv?.docOptions?.amountsAreTaxInclusive && hasVat ? lineAmount(item) / 1.16 : lineAmount(item);
        const unitCostBase = Math.round(((lineNet / qty) * (rate || 1) + unitLandedCost) * 1e6) / 1e6;
        const invItem = await db.item.findUnique({ where: { id: item.itemId } });
        const prevQty = Math.max(0, Number(invItem?.qtyOwned || 0));
        const prevCost = Number(invItem?.purchasePrice || 0);
        const newQty = prevQty + qty;
        const newAvgCost = newQty > 0 ? Math.round(((prevQty * prevCost) + (qty * unitCostBase)) / newQty * 1e6) / 1e6 : unitCostBase;

        await db.item.update({
          where: { id: item.itemId },
          data: {
            qtyOwned: { increment: qty },
            purchasePrice: newAvgCost > 0 ? newAvgCost : undefined
          }
        });

        if (newAvgCost > 0) {
          await db.inventoryUnitCost.create({
            data: {
              itemId: item.itemId,
              itemName: invItem?.itemName || 'Item',
              unitCost: newAvgCost,
              minSellingPrice: Number(invItem?.sellingPrice || newAvgCost * 1.2),
              division: invItem?.category || 'General',
              date: new Date()
            }
          });
        }

        const defaultLoc = await db.location.findFirst({ where: { name: 'Main Warehouse' } });
        if (!defaultLoc) throw new Error('Main Warehouse is not configured');
        const locationId = defaultLoc.id;

        await db.stockLedger.create({
          data: {
            itemId: item.itemId,
            locationId,
            qtyChange: qty,
            transactionType: 'Purchase Invoice',
            dimension: 'owned',
            unitCostBase,
            sourceDocumentId: invoiceId
          }
        });
      }
    }
  } catch (err) {
    throw err;
  }
}

export async function syncSalesInvoiceStock(db: any, invoiceId: string, items: any[], isDelete = false) {
  try {
    const existingLedgers = await db.stockLedger.findMany({
      where: { sourceDocumentId: invoiceId, transactionType: 'Sales Invoice' }
    });
    for (const leg of existingLedgers) {
      if (leg.itemId && Number(leg.qtyChange) !== 0) {
        await db.item.update({
          where: { id: leg.itemId },
          data: { qtyOwned: { increment: Math.abs(Number(leg.qtyChange)) } }
        });
      }
    }
    await db.stockLedger.deleteMany({
      where: { sourceDocumentId: invoiceId, transactionType: 'Sales Invoice' }
    });

    if (!isDelete && items && items.length) {
      for (const item of items) {
        if (!item.itemId) continue;
        const qty = Number(item.qty || 0);
        if (qty <= 0) continue;
        await db.item.update({
          where: { id: item.itemId },
          data: { qtyOwned: { decrement: qty } }
        });

        const defaultLoc = await db.location.findFirst({ where: { name: 'Main Warehouse' } });
        if (!defaultLoc) throw new Error('Main Warehouse is not configured');
        const locationId = defaultLoc.id;

        await db.stockLedger.create({
          data: {
            itemId: item.itemId,
            locationId,
            qtyChange: -qty,
            transactionType: 'Sales Invoice',
            dimension: 'owned',
            sourceDocumentId: invoiceId
          }
        });
      }
    }
  } catch (err) {
    throw err;
  }
}

export async function postSalesInvoice(db: any, invoice: any) {
  if (['Draft', 'Cancelled', 'Void'].includes(invoice.status)) {
    await reverseJournal(db, invoice.id);
    await syncSalesInvoiceStock(db, invoice.id, [], true);
    return;
  }
  const amount = round2(Number(invoice.grandTotal || invoice.grand_total || 0));
  if (amount <= 0) {
    await reverseJournal(db, invoice.id);
    return;
  }
  const { currency, rate } = documentFx(invoice);
  const ar = await getControlAccount(db, 'AR');
  const sales = await getControlAccount(db, 'SALES');
  const vatOutput = await getControlAccount(db, 'VAT_OUTPUT');
  const cogs = await getControlAccount(db, 'COGS');
  const inventory = await getControlAccount(db, 'INVENTORY');

  const items = invoice.items && invoice.items.length
    ? invoice.items
    : await db.invoiceItem.findMany({ where: { invoiceId: invoice.id }, include: { tax_codes: true } }).catch(() => []);

  const isTaxInclusive = invoice.docOptions?.amountsAreTaxInclusive ?? true;
  let totalVat = 0;
  let totalSalesNet = 0;
  let totalCogs = 0;

  for (const item of items) {
    const qty = Number(item.qty || 1);
    const price = Number(item.unitPrice || 0);
    const discount = Number(item.discount || 0);
    let lineNet = qty * price;
    if (discount > 0 && discount <= 100) {
      lineNet = lineNet * (1 - discount / 100);
    } else if (discount > 100) {
      lineNet = Math.max(0, lineNet - discount);
    }

    let ratePercent = 0;
    if (item.tax_codes?.rate != null) {
      ratePercent = Number(item.tax_codes.rate);
    } else if (item.tax_code_id) {
      const tc = await db.tax_codes.findUnique({ where: { id: item.tax_code_id } }).catch(() => null);
      if (tc) ratePercent = Number(tc.rate || 0);
    } else if (item.taxCode) {
      const raw = String(item.taxCode).toLowerCase();
      if (raw.includes('16') || raw.includes('vat')) ratePercent = 16;
    }

    let lineTax = 0;
    let lineRevenue = lineNet;
    if (ratePercent > 0) {
      if (isTaxInclusive) {
        lineTax = round2(lineNet - (lineNet / (1 + ratePercent / 100)));
        lineRevenue = round2(lineNet - lineTax);
      } else {
        lineTax = round2(lineNet * (ratePercent / 100));
        lineRevenue = round2(lineNet);
      }
    }
    totalVat = round2(totalVat + lineTax);
    totalSalesNet = round2(totalSalesNet + lineRevenue);

    if (item.itemId) {
      const invItem = await db.item.findUnique({ where: { id: item.itemId } }).catch(() => null);
      const avgCost = Number(invItem?.purchasePrice || 0);
      if (avgCost > 0) {
        totalCogs = round2(totalCogs + qty * avgCost);
      }
    }
  }

  if (!items.length || totalSalesNet <= 0) {
    totalSalesNet = amount;
    totalVat = 0;
  } else {
    if (Math.abs((totalSalesNet + totalVat) - amount) > 0.001) {
      totalSalesNet = round2(amount - totalVat);
    }
  }

  const lines: JournalLine[] = [
    fxLine(ar.id, 'debit', amount, currency, rate),
    fxLine(sales.id, 'credit', totalSalesNet, currency, rate),
  ];
  if (totalVat > 0) {
    lines.push(fxLine(vatOutput.id, 'credit', totalVat, currency, rate));
  }
  if (totalCogs > 0) {
    lines.push(fxLine(cogs.id, 'debit', totalCogs, BASE_CURRENCY, 1));
    lines.push(fxLine(inventory.id, 'credit', totalCogs, BASE_CURRENCY, 1));
  }

  let customer = invoice.customer;
  if (!customer && invoice.customerId) {
    customer = await db.customer.findUnique({ where: { id: invoice.customerId } }).catch(() => null);
  }

  let appliedAdvance = 0;
  const existingAllocs = invoice.id ? await listReceiptAllocations(db, undefined, invoice.id) : [];
  if ((!existingAllocs || !existingAllocs.length) && customer?.name && invoice.id) {
    const receipts = await db.receipt.findMany({
      where: { paidByContact: customer.name },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });
    let remaining = amount;
    for (const receipt of receipts) {
      if (remaining <= 0.01) break;
      const allocs = await listReceiptAllocations(db, receipt.id);
      const already = allocs.reduce((sum: number, a: any) => sum + Number(a.amount || 0), 0);
      const free = round2(Number(receipt.amount || 0) - already);
      if (free <= 0.01) continue;
      const take = Math.min(free, remaining);
      await applyReceiptAllocations(db, receipt.id, [{ invoiceId: invoice.id, amount: take }]);
      remaining = round2(remaining - take);
      appliedAdvance = round2(appliedAdvance + take);
    }
    if (appliedAdvance > 0.01) {
      const advances = await getControlAccount(db, 'CUSTOMER_ADVANCES');
      lines.push(fxLine(advances.id, 'debit', appliedAdvance, currency, rate));
      lines.push(fxLine(ar.id, 'credit', appliedAdvance, currency, rate));
      await db.invoice.update({
        where: { id: invoice.id },
        data: {
          balanceDue: round2(amount - appliedAdvance),
          status: invoiceStatus(amount, round2(amount - appliedAdvance)),
        },
      });
    }
  }

  await postJournal(db, {
    sourceDocumentId: invoice.id,
    transactionType: `Sales Invoice ${invoice.reference || ''}`.trim(),
    date: invoice.issueDate || invoice.createdAt || new Date(),
    lines,
  });

  await syncSalesInvoiceStock(db, invoice.id, items);
}

export async function postPurchaseInvoice(db: any, invoice: any) {
  if (['Draft', 'Cancelled', 'Void'].includes(invoice.status)) {
    await reverseJournal(db, invoice.id);
    await syncPurchaseInvoiceStock(db, invoice.id, [], 1, true);
    return;
  }
  const { currency, rate } = documentFx(invoice);
  const items = invoice.items && invoice.items.length
    ? invoice.items
    : await db.purchaseInvoiceItem.findMany({ where: { invoiceId: invoice.id } }).catch(() => []);

  const inventory = await getControlAccount(db, 'INVENTORY');
  const vatInput = await getControlAccount(db, 'VAT_INPUT');
  const ap = await getControlAccount(db, 'AP');

  const lines: JournalLine[] = [];
  let debitTotal = 0;
  const isTaxInclusive = invoice.docOptions?.amountsAreTaxInclusive ?? false;

  for (const item of items) {
    const amt = lineAmount(item);
    if (amt <= 0) continue;

    // Check tax code (VAT 16% only if explicitly chosen; 'No tax' or empty has zero tax)
    const rawTax = String(item.taxCode || item.tax_code || '').trim().toLowerCase();
    const isVat = rawTax.includes('16') || (rawTax.includes('vat') && !rawTax.includes('no'));
    let lineNet = amt;
    let lineVat = 0;

    if (isVat) {
      if (isTaxInclusive) {
        lineVat = round2(amt - amt / 1.16);
        lineNet = round2(amt - lineVat);
      } else {
        lineVat = round2(amt * 0.16);
        lineNet = amt;
      }
    }

    const targetAccount = item.account && !item.account.toLowerCase().includes('inventory')
      ? await resolveAccount(db, item.account)
      : inventory;

    lines.push(fxLine(targetAccount.id, 'debit', lineNet, currency, rate));
    if (lineVat > 0) {
      lines.push(fxLine(vatInput.id, 'debit', lineVat, currency, rate));
    }
    debitTotal = round2(debitTotal + lineNet + lineVat);
  }

  const amount = round2(Number(invoice.grand_total || invoice.grandTotal || debitTotal || 0));
  if (amount <= 0 && !lines.length) {
    await reverseJournal(db, invoice.id);
    return;
  }
  if (!lines.length) {
    lines.push(fxLine(inventory.id, 'debit', amount, currency, rate));
    debitTotal = amount;
  }

  const creditAmt = debitTotal || amount;
  lines.push(fxLine(ap.id, 'credit', creditAmt, currency, rate));

  let supplier = invoice.suppliers;
  if (!supplier && invoice.supplier_id) {
    supplier = await db.suppliers.findUnique({ where: { id: invoice.supplier_id } }).catch(() => null);
  }

  let appliedAdvance = 0;
  const existingPaid = invoice.id ? await sumPaymentAllocations(db, invoice.id) : 0;
  if (existingPaid <= 0.01 && supplier?.name && invoice.id) {
    const payments = await db.payment.findMany({
      where: { paidToContact: supplier.name },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });
    let remaining = creditAmt;
    for (const payment of payments) {
      if (remaining <= 0.01) break;
      const allocs = await listPaymentAllocations(db, payment.id);
      const already = allocs.reduce((sum: number, a: any) => sum + Number(a.amount || 0), 0);
      const free = round2(Number(payment.amount || 0) - already);
      if (free <= 0.01) continue;
      const take = Math.min(free, remaining);
      await applyPaymentAllocations(db, payment.id, [{ invoiceId: invoice.id, amount: take }]);
      remaining = round2(remaining - take);
      appliedAdvance = round2(appliedAdvance + take);
    }
    if (appliedAdvance > 0.01) {
      const prepayments = await getControlAccount(db, 'SUPPLIER_PREPAYMENTS');
      lines.push(fxLine(ap.id, 'debit', appliedAdvance, currency, rate));
      lines.push(fxLine(prepayments.id, 'credit', appliedAdvance, currency, rate));
    }
  }

  await postJournal(db, {
    sourceDocumentId: invoice.id,
    transactionType: `Purchase Invoice ${invoice.reference || ''}`.trim(),
    date: invoice.created_at || invoice.issueDate || new Date(),
    lines,
  });

  await syncPurchaseInvoiceStock(db, invoice.id, items, rate);
}

export async function reverseReceiptAllocations(db: any, receiptId: string) {
  const allocs = await listReceiptAllocations(db, receiptId);
  for (const a of allocs) {
    const inv = await db.invoice.findUnique({ where: { id: a.invoiceId } }).catch(() => null);
    if (!inv) continue;
    const grand = round2(Number(inv.grandTotal || 0));
    const newBalance = round2(Number(inv.balanceDue || 0) + Number(a.amount));
    await db.invoice.update({
      where: { id: inv.id },
      data: { balanceDue: newBalance, status: invoiceStatus(grand, newBalance) },
    });
  }
  await db.$executeRawUnsafe(`DELETE FROM sales.receipt_allocations WHERE receipt_id = $1::uuid`, receiptId);
}

export async function applyReceiptAllocations(
  db: any,
  receiptId: string,
  allocations: { invoiceId: string; amount: number }[]
) {
  await ensureAllocationTables(db);
  for (const a of allocations || []) {
    const amt = round2(Number(a.amount || 0));
    if (!a.invoiceId || amt <= 0) continue;
    await db.$executeRawUnsafe(
      `INSERT INTO sales.receipt_allocations (receipt_id, invoice_id, amount) VALUES ($1::uuid, $2::uuid, $3)`,
      receiptId,
      a.invoiceId,
      amt
    );
    const inv = await db.invoice.findUnique({ where: { id: a.invoiceId } }).catch(() => null);
    if (!inv) continue;
    const grand = round2(Number(inv.grandTotal || 0));
    const newBalance = Math.max(0, round2(Number(inv.balanceDue ?? grand) - amt));
    await db.invoice.update({
      where: { id: inv.id },
      data: { balanceDue: newBalance, status: invoiceStatus(grand, newBalance) },
    });
  }
}

async function autoAllocateSalesInvoices(db: any, customerName: string, amount: number) {
  const allocations: { invoiceId: string; amount: number }[] = [];
  if (!customerName || amount <= 0.01) return allocations;
  const customer = await db.customer.findFirst({
    where: { name: { equals: customerName, mode: 'insensitive' } },
  });
  if (!customer) return allocations;
  const invoices = await db.invoice.findMany({
    where: { customerId: customer.id },
    orderBy: { issueDate: 'asc' },
  });
  let remaining = round2(amount);
  for (const inv of invoices) {
    if (remaining <= 0.01) break;
    const due = round2(Number(inv.balanceDue ?? inv.grandTotal ?? 0));
    if (due <= 0.01) continue;
    const apply = Math.min(due, remaining);
    allocations.push({ invoiceId: inv.id, amount: round2(apply) });
    remaining = round2(remaining - apply);
  }
  return allocations;
}

export async function postReceipt(db: any, receipt: any, allocations?: { invoiceId: string; amount: number }[]) {
  const { currency, rate } = documentFx(receipt);
  const items = Array.isArray(receipt.items) ? receipt.items : [];
  const bank = await resolveAccount(db, receipt.receivedInAccount);
  const ar = await getControlAccount(db, 'AR');
  const fxAcc = await getControlAccount(db, 'FX');
  const lines: JournalLine[] = [];
  let creditTotal = 0;
  let arCredit = 0;

  for (const item of items) {
    const amt = lineAmount(item);
    if (amt <= 0) continue;
    const acc = await resolveAccount(db, item.account);
    const isAr = acc.id === ar.id || (item.account || '').toLowerCase().includes('receivable');
    if (isAr) {
      arCredit = round2(arCredit + amt);
    } else {
      lines.push(fxLine(acc.id, 'credit', amt, currency, rate));
    }
    creditTotal = round2(creditTotal + amt);
  }

  const amount = round2(Number(receipt.amount || creditTotal || 0));
  if (amount <= 0) {
    await reverseJournal(db, receipt.id);
    await reverseReceiptAllocations(db, receipt.id);
    return;
  }

  if (!creditTotal) {
    creditTotal = amount;
    arCredit = amount;
  }
  if (!arCredit && !lines.length) {
    arCredit = amount;
  }

  await reverseReceiptAllocations(db, receipt.id);
  let toApply = allocations;
  if (!toApply || !toApply.length) {
    toApply = await autoAllocateSalesInvoices(db, receipt.paidByContact, arCredit);
  }
  const fxInfo = await realizedFxForAllocations(db, toApply, rate, 'receipt');
  const unallocated = round2(Math.max(0, arCredit - fxInfo.fc));

  if (fxInfo.fc > 0.01) {
    lines.push(fxLine(ar.id, 'credit', fxInfo.fc, currency, fxInfo.bookedBase / fxInfo.fc));
  }
  if (unallocated > 0.01) {
    lines.push(fxLine(ar.id, 'credit', unallocated, currency, rate));
  }
  if (fxInfo.fxBase > 0.01) {
    lines.push(fxLine(fxAcc.id, 'credit', fxInfo.fxBase, BASE_CURRENCY, 1));
  } else if (fxInfo.fxBase < -0.01) {
    lines.push(fxLine(fxAcc.id, 'debit', Math.abs(fxInfo.fxBase), BASE_CURRENCY, 1));
  }

  lines.unshift(fxLine(bank.id, 'debit', creditTotal || amount, currency, rate));

  await postJournal(db, {
    sourceDocumentId: receipt.id,
    transactionType: `Receipt ${receipt.reference || ''}`.trim(),
    date: receipt.date || new Date(),
    lines,
  });

  await applyReceiptAllocations(db, receipt.id, toApply);
}

export async function reversePaymentAllocations(db: any, paymentId: string) {
  const credits = await purchaseDebitCredits(db);
  const allocs = await listPaymentAllocations(db, paymentId);
  await db.$executeRawUnsafe(`DELETE FROM finance.payment_allocations WHERE payment_id = $1::uuid`, paymentId);
  for (const a of allocs) {
    const inv = await db.invoices.findUnique({ where: { id: a.invoiceId } }).catch(() => null);
    if (!inv) continue;
    const paid = await sumPaymentAllocations(db, inv.id);
    const grand = round2(Number(inv.grand_total || 0));
    const outstanding = Math.max(0, round2(grand - paid - (credits[inv.id] || 0)));
    await db.invoices.update({
      where: { id: inv.id },
      data: { status: invoiceStatus(grand, outstanding) },
    });
  }
}

export async function applyPaymentAllocations(
  db: any,
  paymentId: string,
  allocations: { invoiceId: string; amount: number }[]
) {
  await ensureAllocationTables(db);
  const credits = await purchaseDebitCredits(db);
  for (const a of allocations || []) {
    const amt = round2(Number(a.amount || 0));
    if (!a.invoiceId || amt <= 0) continue;
    await db.$executeRawUnsafe(
      `INSERT INTO finance.payment_allocations (payment_id, invoice_id, amount) VALUES ($1::uuid, $2::uuid, $3)`,
      paymentId,
      a.invoiceId,
      amt
    );
    const inv = await db.invoices.findUnique({ where: { id: a.invoiceId } }).catch(() => null);
    if (!inv) continue;
    const paid = await sumPaymentAllocations(db, inv.id);
    const grand = round2(Number(inv.grand_total || 0));
    const outstanding = Math.max(0, round2(grand - paid - (credits[inv.id] || 0)));
    await db.invoices.update({
      where: { id: inv.id },
      data: { status: invoiceStatus(grand, outstanding) },
    });
  }
}

export async function sumPaymentAllocations(db: any, invoiceId: string) {
  await ensureAllocationTables(db);
  const rows = await db.$queryRawUnsafe(
    `SELECT COALESCE(SUM(amount), 0) AS amount FROM finance.payment_allocations WHERE invoice_id = $1::uuid`,
    invoiceId
  );
  return round2(Number(rows?.[0]?.amount || 0));
}

async function autoAllocatePurchaseInvoices(db: any, supplierName: string, amount: number) {
  const allocations: { invoiceId: string; amount: number }[] = [];
  if (!supplierName || amount <= 0.01) return allocations;
  const supplier = await db.suppliers.findFirst({
    where: { name: { equals: supplierName, mode: 'insensitive' } },
  });
  if (!supplier) return allocations;
  const invoices = await db.invoices.findMany({
    where: { supplier_id: supplier.id },
    orderBy: { created_at: 'asc' },
  });
  const credits = await purchaseDebitCredits(db);
  let remaining = round2(amount);
  for (const inv of invoices) {
    if (remaining <= 0.01) break;
    const grand = round2(Number(inv.grand_total || 0));
    const paid = await sumPaymentAllocations(db, inv.id);
    const due = Math.max(0, round2(grand - paid - (credits[inv.id] || 0)));
    if (due <= 0.01) continue;
    const apply = Math.min(due, remaining);
    allocations.push({ invoiceId: inv.id, amount: round2(apply) });
    remaining = round2(remaining - apply);
  }
  return allocations;
}

export async function postPayment(db: any, payment: any, allocations?: { invoiceId: string; amount: number }[]) {
  const { currency, rate } = documentFx(payment);
  const items = Array.isArray(payment.items) ? payment.items : [];
  const bank = await resolveAccount(db, payment.paidFromAccount);
  const ap = await getControlAccount(db, 'AP');
  const fxAcc = await getControlAccount(db, 'FX');
  const lines: JournalLine[] = [];
  let debitTotal = 0;
  let apDebit = 0;

  for (const item of items) {
    const amt = lineAmount(item);
    if (amt <= 0) continue;
    const acc = await resolveAccount(db, item.account);
    const isAp = acc.id === ap.id || (item.account || '').toLowerCase().includes('payable');
    if (isAp) {
      apDebit = round2(apDebit + amt);
    } else {
      lines.push(fxLine(acc.id, 'debit', amt, currency, rate));
    }
    debitTotal = round2(debitTotal + amt);
  }

  const amount = round2(Number(payment.amount || debitTotal || 0));
  if (amount <= 0) {
    await reverseJournal(db, payment.id);
    await reversePaymentAllocations(db, payment.id);
    return;
  }

  const desc = String(payment.description || '').toLowerCase();
  const contact = String(payment.paidToContact || '').toLowerCase();
  const explicitAcc = payment.account || payment.accountId;

  if (explicitAcc) {
    const acc = await resolveAccount(db, explicitAcc);
    lines.push(fxLine(acc.id, 'debit', amount, currency, rate));
    apDebit = 0;
    debitTotal = amount;
  } else if (!debitTotal) {
    if (desc.includes('charge') || desc.includes('fee') || contact.includes('bank charge') || contact.includes('bank fee')) {
      const charges = await getControlAccount(db, 'BANK_CHARGES');
      lines.push(fxLine(charges.id, 'debit', amount, currency, rate));
      apDebit = 0;
      debitTotal = amount;
    } else if (desc.includes('payslip') || contact.includes('employee clearing') || desc.includes('clearing') || payment.payslipId) {
      const clearing = await getControlAccount(db, 'EMPLOYEE_CLEARING');
      lines.push(fxLine(clearing.id, 'debit', amount, currency, rate));
      apDebit = 0;
      debitTotal = amount;
    } else {
      debitTotal = amount;
      apDebit = amount;
    }
  }

  await reversePaymentAllocations(db, payment.id);
  let toApply = allocations;
  if (!toApply || !toApply.length) {
    toApply = await autoAllocatePurchaseInvoices(db, payment.paidToContact, apDebit);
  }
  const fxInfo = await realizedFxForAllocations(db, toApply, rate, 'payment');
  const unallocated = round2(Math.max(0, apDebit - fxInfo.fc));

  if (fxInfo.fc > 0.01) {
    lines.push(fxLine(ap.id, 'debit', fxInfo.fc, currency, fxInfo.bookedBase / fxInfo.fc));
  }
  if (unallocated > 0.01) {
    lines.push(fxLine(ap.id, 'debit', unallocated, currency, rate));
  }
  if (fxInfo.fxBase > 0.01) {
    lines.push(fxLine(fxAcc.id, 'debit', fxInfo.fxBase, BASE_CURRENCY, 1));
  } else if (fxInfo.fxBase < -0.01) {
    lines.push(fxLine(fxAcc.id, 'credit', Math.abs(fxInfo.fxBase), BASE_CURRENCY, 1));
  }

  lines.push(fxLine(bank.id, 'credit', debitTotal || amount, currency, rate));

  await postJournal(db, {
    sourceDocumentId: payment.id,
    transactionType: `Payment ${payment.reference || ''}`.trim(),
    date: payment.date || new Date(),
    lines,
  });

  await applyPaymentAllocations(db, payment.id, toApply);
}

export async function postTransfer(db: any, transfer: any) {
  const from = await resolveAccount(db, transfer.paidFromAccount);
  const to = await resolveAccount(db, transfer.receivedInAccount);

  const fromCurr = currencyCode(transfer.paidCurrency || from?.currency || 'ZMW');
  const toCurr = currencyCode(transfer.receivedCurrency || to?.currency || 'ZMW');

  const paidAmount = round2(Number(transfer.paidAmount ?? transfer.amount ?? 0));
  const receivedAmount = round2(Number(transfer.receivedAmount ?? transfer.amount ?? paidAmount));

  if (paidAmount <= 0 && receivedAmount <= 0) {
    await reverseJournal(db, transfer.id);
    return;
  }

  let baseAmount = paidAmount;
  let fromRate = 1;
  let toRate = 1;

  if (fromCurr === BASE_CURRENCY && toCurr !== BASE_CURRENCY) {
    baseAmount = paidAmount;
    fromRate = 1;
    toRate = receivedAmount > 0 ? round2((paidAmount / receivedAmount) * 1000000) / 1000000 : 1;
  } else if (fromCurr !== BASE_CURRENCY && toCurr === BASE_CURRENCY) {
    baseAmount = receivedAmount;
    toRate = 1;
    fromRate = paidAmount > 0 ? round2((receivedAmount / paidAmount) * 1000000) / 1000000 : 1;
  } else if (fromCurr === BASE_CURRENCY && toCurr === BASE_CURRENCY) {
    baseAmount = paidAmount || receivedAmount;
    fromRate = 1;
    toRate = 1;
  } else {
    const { rate } = documentFx(transfer);
    baseAmount = round2(paidAmount * rate);
    fromRate = rate;
    toRate = receivedAmount > 0 ? baseAmount / receivedAmount : rate;
  }

  await postJournal(db, {
    sourceDocumentId: transfer.id,
    transactionType: `Inter Account Transfer ${transfer.reference || ''}`.trim(),
    date: transfer.date || new Date(),
    lines: [
      {
        accountId: from.id,
        debit: 0,
        credit: baseAmount,
        foreignDebit: 0,
        foreignCredit: paidAmount,
        currency: fromCurr,
        exchangeRate: fromRate,
      },
      {
        accountId: to.id,
        debit: baseAmount,
        credit: 0,
        foreignDebit: receivedAmount,
        foreignCredit: 0,
        currency: toCurr,
        exchangeRate: toRate,
      },
    ],
  });
}

export async function postExpenseClaim(db: any, claim: any) {
  const { currency, rate } = documentFx(claim);
  const items = claim.items || [];
  const lines: JournalLine[] = [];
  let total = 0;
  for (const item of items) {
    if (!item.accountId && !item.account) continue;
    const qty = Number(item.qty || 1);
    const price = Number(item.unitPrice || 0);
    const tax = Number(item.taxAmount || 0);
    const lineTotal = round2(qty * price + (claim.amountsAreTaxInclusive ? 0 : tax));
    if (lineTotal <= 0) continue;
    const acc = await resolveAccount(db, item.accountId || item.account);
    lines.push(fxLine(acc.id, 'debit', lineTotal, currency, rate));
    total = round2(total + lineTotal);
  }
  if (total <= 0) {
    await reverseJournal(db, claim.id);
    return;
  }
  const liability = await getControlAccount(db, 'EXPENSE_CLAIMS');
  lines.push(fxLine(liability.id, 'credit', total, currency, rate));
  await postJournal(db, {
    sourceDocumentId: claim.id,
    transactionType: `Expense Claim ${claim.reference || ''}`.trim(),
    date: claim.date || new Date(),
    lines,
  });
}

export async function postPayslip(db: any, slip: any) {
  const journal: JournalLine[] = [];
  let gross = 0;
  let deduction = 0;
  let contribution = 0;

  for (const line of slip.lines || []) {
    const amount = round2(Number(line.amount) || 0);
    if (!amount) continue;
    const item = line.item;
    const type = line.lineType;
    if (type === 'earning') {
      if (!item?.expenseAccountId) throw new Error(`Earnings item "${item?.name || 'line'}" has no expense account`);
      const acc = await resolveAccount(db, item.expenseAccountId);
      journal.push(fxLine(acc.id, amount > 0 ? 'debit' : 'credit', Math.abs(amount), BASE_CURRENCY, 1));
      gross = round2(gross + amount);
    } else if (type === 'deduction') {
      if (!item?.liabilityAccountId) throw new Error(`Deduction item "${item?.name || 'line'}" has no liability account`);
      const acc = await resolveAccount(db, item.liabilityAccountId);
      journal.push(fxLine(acc.id, amount > 0 ? 'credit' : 'debit', Math.abs(amount), BASE_CURRENCY, 1));
      deduction = round2(deduction + amount);
    } else if (type === 'contribution') {
      if (!item?.expenseAccountId || !item?.liabilityAccountId) {
        throw new Error(`Contribution item "${item?.name || 'line'}" needs an expense account and a liability account`);
      }
      const expense = await resolveAccount(db, item.expenseAccountId);
      const liability = await resolveAccount(db, item.liabilityAccountId);
      journal.push(fxLine(expense.id, amount > 0 ? 'debit' : 'credit', Math.abs(amount), BASE_CURRENCY, 1));
      journal.push(fxLine(liability.id, amount > 0 ? 'credit' : 'debit', Math.abs(amount), BASE_CURRENCY, 1));
      contribution = round2(contribution + amount);
    }
  }

  const net = round2(gross - deduction);
  if (Math.abs(net) > 0.001) {
    const clearing = await getControlAccount(db, 'EMPLOYEE_CLEARING');
    journal.push(fxLine(clearing.id, net > 0 ? 'credit' : 'debit', Math.abs(net), BASE_CURRENCY, 1));
  }

  const who = slip.employee?.name ? ` · ${slip.employee.name}` : '';
  if (!journal.length) {
    await reverseJournal(db, slip.id);
  } else {
    await postJournal(db, {
      sourceDocumentId: slip.id,
      transactionType: `Payslip ${slip.reference || ''}${who}`.trim(),
      date: slip.date || new Date(),
      lines: journal,
    });
  }

  return { grossPay: gross, deduction, netPay: net, contribution };
}

export async function refreshSalesInvoiceBalance(db: any, invoiceId: string) {
  if (!invoiceId) return;
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) return;
  const allocations = await listReceiptAllocations(db, undefined, invoiceId);
  const notes = await db.creditNote.findMany({ where: { salesInvoiceId: invoiceId } });
  const credited = notes.filter((n: any) => !['Draft', 'Cancelled', 'Void'].includes(n.status))
    .reduce((sum: number, n: any) => sum + Number(n.grandTotal || 0), 0);
  const paid = allocations.reduce((sum: number, n: any) => sum + Number(n.amount || 0), 0);
  const due = Math.max(0, round2(Number(invoice.grandTotal || 0) - paid - credited));
  await db.invoice.update({ where: { id: invoiceId }, data: { balanceDue: due, status: invoiceStatus(Number(invoice.grandTotal || 0), due) } });
}

export async function postCreditNote(db: any, note: any) {
  const priorStock = await db.stockLedger.findMany({ where: { sourceDocumentId: note.id, transactionType: 'Credit Note' } });
  for (const row of priorStock) {
    await db.item.update({ where: { id: row.itemId }, data: {
      qtyOwned: { decrement: Number(row.qtyChange) }, qtyOnHand: { decrement: Number(row.qtyChange) }
    } });
  }
  await db.stockLedger.deleteMany({ where: { sourceDocumentId: note.id, transactionType: 'Credit Note' } });
  const amount = round2(Number(note.grandTotal || 0));
  if (['Draft', 'Cancelled', 'Void'].includes(note.status) || amount <= 0) {
    await reverseJournal(db, note.id);
    await refreshSalesInvoiceBalance(db, note.salesInvoiceId);
    return;
  }
  const { currency, rate } = documentFx(note);
  if (note.salesInvoiceId) {
    const invoice = await db.invoice.findUnique({ where: { id: note.salesInvoiceId } });
    if (!invoice || invoice.customerId !== note.customerId || currencyCode(invoice.currency) !== currency) {
      throw new Error('Credit note must use the linked invoice customer and currency');
    }
  }
  const ar = await getControlAccount(db, 'AR');
  const sales = await getControlAccount(db, 'SALES');
  const vat = await getControlAccount(db, 'VAT_OUTPUT');
  const inventory = await getControlAccount(db, 'INVENTORY');
  const cogs = await getControlAccount(db, 'COGS');
  let tax = 0;
  let cost = 0;
  const location = await db.location.findFirst({ where: { name: note.docOptions?.deliveryLocation || 'Main Warehouse' } });
  for (const item of note.items || []) {
    const quantity = Number(item.qty || 0);
    const discount = Number(item.discount || 0);
    const raw = quantity * Number(item.unitPrice || 0);
    const net = note.docOptions?.columnDiscountType === 'Exact' ? raw - discount : raw * (1 - discount / 100);
    const percent = Number(String(item.taxCode || '').match(/([0-9.]+)\s*%/)?.[1] || 0) / 100;
    tax = round2(tax + (note.docOptions?.amountsAreTaxInclusive ? net - net / (1 + percent) : net * percent));
    if (item.itemId && quantity > 0) {
      if (!location) throw new Error('Credit note inventory location not found');
      const stock = await db.item.findUnique({ where: { id: item.itemId } });
      cost = round2(cost + quantity * Number(stock?.purchasePrice || 0));
      await db.item.update({ where: { id: item.itemId }, data: { qtyOwned: { increment: quantity }, qtyOnHand: { increment: quantity } } });
      await db.stockLedger.create({ data: { itemId: item.itemId, locationId: location.id, qtyChange: quantity, dimension: 'both', transactionType: 'Credit Note', sourceDocumentId: note.id } });
    }
  }
  const lines = [fxLine(sales.id, 'debit', round2(amount - tax), currency, rate), fxLine(ar.id, 'credit', amount, currency, rate)];
  if (tax > 0) lines.push(fxLine(vat.id, 'debit', tax, currency, rate));
  if (cost > 0) lines.push(fxLine(inventory.id, 'debit', cost, BASE_CURRENCY, 1), fxLine(cogs.id, 'credit', cost, BASE_CURRENCY, 1));
  await postJournal(db, { sourceDocumentId: note.id, transactionType: `Credit Note ${note.reference}`, date: note.issueDate, lines });
  await refreshSalesInvoiceBalance(db, note.salesInvoiceId);
}

export async function postDebitNote(db: any, note: any) {
  const { currency, rate } = documentFx(note);
  const items = note.items || [];
  const lines: JournalLine[] = [];
  const vatInput = await getControlAccount(db, 'VAT_INPUT');
  let total = 0;
  for (const item of items) {
    const gross = Number(item.qty || 0) * Number(item.unitPrice || 0);
    const discount = Number(item.discount || 0);
    const amt = round2(note.docOptions?.columnDiscountType === 'Exact' ? gross - discount : gross * (1 - discount / 100));
    if (amt <= 0) continue;
    const taxRate = Number(String(item.taxCode || '').match(/([0-9.]+)\s*%/)?.[1] || 0) / 100;
    const tax = round2(note.docOptions?.amountsAreTaxInclusive ? amt - amt / (1 + taxRate) : amt * taxRate);
    const net = note.docOptions?.amountsAreTaxInclusive ? round2(amt - tax) : amt;
    const acc = await resolveAccount(db, item.account || 'Inventory');
    lines.push(fxLine(acc.id, 'credit', net, currency, rate));
    if (tax > 0) lines.push(fxLine(vatInput.id, 'credit', tax, currency, rate));
    total = round2(total + net + tax);
  }
  const amount = round2(Number(note.amount || total || 0));
  if (amount <= 0 && !lines.length) {
    await reverseJournal(db, note.id);
    return;
  }
  if (!lines.length) {
    const inventory = await getControlAccount(db, 'INVENTORY');
    lines.push(fxLine(inventory.id, 'credit', amount, currency, rate));
    total = amount;
  }
  const counter = note.supplierId
    ? await getControlAccount(db, 'AP')
    : await getControlAccount(db, 'AR');
  lines.push(fxLine(counter.id, 'debit', total || amount, currency, rate));
  await postJournal(db, {
    sourceDocumentId: note.id,
    transactionType: `Debit Note ${note.reference || ''}`.trim(),
    date: note.issueDate || new Date(),
    lines,
  });
}

export async function postInventoryWriteOff(db: any, writeOff: any) {
  const amount = round2(Number(writeOff.amount || 0));
  if (!writeOff.status || writeOff.status === 'Draft' || amount <= 0) {
    await reverseJournal(db, writeOff.id);
    return;
  }
  const expense = await resolveAccount(db, writeOff.account);
  const inventory = await getControlAccount(db, 'INVENTORY');
  await postJournal(db, {
    sourceDocumentId: writeOff.id,
    transactionType: `Inventory Write-Off ${writeOff.reference || ''}`.trim(),
    date: writeOff.date || new Date(),
    lines: [
      { accountId: expense.id, debit: amount },
      { accountId: inventory.id, credit: amount },
    ],
  });
}

export async function postJournalEntryDoc(db: any, journal: any) {
  const lines = journal.lines && journal.lines.length
    ? journal.lines
    : await db.journalEntryLine.findMany({ where: { journalId: journal.id } }).catch(() => []);

  const mappedLines: JournalLine[] = lines.map((l: any) => ({
    accountId: l.accountId,
    customerId: l.customerId || null,
    supplierId: l.supplierId || null,
    debit: round2(Number(l.debit || 0)),
    credit: round2(Number(l.credit || 0)),
    foreignDebit: round2(Number(l.foreignDebit || 0)),
    foreignCredit: round2(Number(l.foreignCredit || 0)),
    currency: l.currency || BASE_CURRENCY,
    exchangeRate: Number(l.exchangeRate) || 1,
    description: l.description || journal.description || '',
  }));

  await postJournal(db, {
    sourceDocumentId: journal.id,
    transactionType: `Journal Entry ${journal.reference || ''}`.trim(),
    date: journal.date || new Date(),
    lines: mappedLines,
  });
}

async function alreadyPosted(db: any, sourceId: string) {
  const count = await db.ledgerEntry.count({ where: { source_document_id: sourceId } });
  return count > 0;
}

export async function backfillUnpostedDocuments(db: any) {
  const posted = { invoices: 0, purchaseInvoices: 0, receipts: 0, payments: 0, creditNotes: 0, transfers: 0, expenses: 0, journalEntries: 0 };
  const errors: string[] = [];

  const invoices = await db.invoice.findMany({ include: { items: true } });
  for (const inv of invoices) {
    if (await alreadyPosted(db, inv.id)) continue;
    try {
      await postSalesInvoice(db, inv);
      posted.invoices += 1;
    } catch (e: any) {
      errors.push(`Invoice ${inv.reference}: ${e.message}`);
    }
  }

  const purchaseInvoices = await db.invoices.findMany({ include: { items: true } });
  for (const inv of purchaseInvoices) {
    if (await alreadyPosted(db, inv.id)) continue;
    try {
      await postPurchaseInvoice(db, inv);
      posted.purchaseInvoices += 1;
    } catch (e: any) {
      errors.push(`Purchase Invoice ${inv.reference}: ${e.message}`);
    }
  }

  const receipts = await db.receipt.findMany();
  for (const r of receipts) {
    if (await alreadyPosted(db, r.id)) continue;
    try {
      await postReceipt(db, r);
      posted.receipts += 1;
    } catch (e: any) {
      errors.push(`Receipt ${r.reference}: ${e.message}`);
    }
  }

  const payments = await db.payment.findMany();
  for (const p of payments) {
    if (await alreadyPosted(db, p.id)) continue;
    try {
      await postPayment(db, p);
      posted.payments += 1;
    } catch (e: any) {
      errors.push(`Payment ${p.reference}: ${e.message}`);
    }
  }

  try {
    const creditNotes = await db.creditNote.findMany({ include: { items: true } });
    for (const n of creditNotes) {
      if (await alreadyPosted(db, n.id)) continue;
      try {
        await postCreditNote(db, n);
        posted.creditNotes += 1;
      } catch (e: any) {
        errors.push(`Credit Note ${n.reference}: ${e.message}`);
      }
    }
  } catch (e: any) {
    errors.push(`Credit notes skipped: ${e.message}`);
  }

  const transfers = await db.interAccountTransfer.findMany();
  for (const t of transfers) {
    if (await alreadyPosted(db, t.id)) continue;
    try {
      await postTransfer(db, t);
      posted.transfers += 1;
    } catch (e: any) {
      errors.push(`Transfer ${t.reference}: ${e.message}`);
    }
  }

  const claims = await db.expenseClaim.findMany({ include: { items: true } });
  for (const c of claims) {
    if (await alreadyPosted(db, c.id)) continue;
    try {
      await postExpenseClaim(db, c);
      posted.expenses += 1;
    } catch (e: any) {
      errors.push(`Expense ${c.reference}: ${e.message}`);
    }
  }

  try {
    const journalEntries = await db.journalEntry.findMany({ include: { lines: true } });
    for (const j of journalEntries) {
      if (await alreadyPosted(db, j.id)) continue;
      try {
        await postJournalEntryDoc(db, j);
        posted.journalEntries += 1;
      } catch (e: any) {
        errors.push(`Journal Entry ${j.reference}: ${e.message}`);
      }
    }
  } catch (e: any) {
    // optional
  }

  return { posted, errors };
}

export async function unrealizedFxReport(db: any) {
  await ensureMultiCurrencyColumns(db);
  const accounts = await db.chartOfAccount.findMany({
    include: { ledgerEntries: true },
    orderBy: { name: 'asc' },
  });
  const rows: any[] = [];
  for (const account of accounts) {
    const code = (account.currency || BASE_CURRENCY).toUpperCase();
    if (code === BASE_CURRENCY || /accounts? receivable|trade receivable|accounts? payable|trade payable/i.test(account.name)) continue;
    let foreign = 0;
    let booked = 0;
    for (const e of account.ledgerEntries || []) {
      const fd = Number(e.foreignDebit || 0);
      const fc = Number(e.foreignCredit || 0);
      const d = Number(e.debit || 0);
      const c = Number(e.credit || 0);
      if (['Asset', 'Expense'].includes(account.accountType)) {
        foreign = round2(foreign + fd - fc);
        booked = round2(booked + d - c);
      } else {
        foreign = round2(foreign + fc - fd);
        booked = round2(booked + c - d);
      }
    }
    if (Math.abs(foreign) < 0.01 && Math.abs(booked) < 0.01) continue;
    const rateRow = await db.exchangeRate.findFirst({
      where: { currencyCode: code },
      orderBy: { date: 'desc' },
    });
    const exchangeRate = Number(rateRow?.rate) || 1;
    const convertedBalance = round2(foreign * exchangeRate);
    const gainLoss = round2((convertedBalance - booked) * (account.accountType === 'Liability' ? -1 : 1));
    rows.push({
      id: account.id,
      account: account.name,
      foreignBalance: foreign,
      currency: code,
      exchangeRate,
      convertedBalance,
      closingBalance: booked,
      gainLoss: Math.abs(gainLoss),
      isGain: gainLoss >= 0,
    });
  }

  const receivables = await db.invoice.findMany({
    where: { currency: { not: BASE_CURRENCY }, status: { notIn: ['Draft', 'Cancelled', 'Void'] } },
    include: { customer: true },
  });
  const payables = await db.invoices.findMany({
    where: { currency: { not: BASE_CURRENCY }, status: { notIn: ['Draft', 'Cancelled', 'Void'] } },
    include: { suppliers: true },
  });
  const paid = await listPaymentAllocations(db);
  const credits = await purchaseDebitCredits(db);
  const paidByInvoice = new Map(paid.map((p: any) => [p.invoiceId, Number(p.amount || 0)]));
  for (const [docs, isPayable] of [[receivables, false], [payables, true]] as const) {
    for (const doc of docs) {
      const { currency, rate } = documentFx(doc);
      if (currency === BASE_CURRENCY) continue;
      const foreignBalance = Math.max(0, isPayable
        ? Number(doc.grand_total || 0) - Number(paidByInvoice.get(doc.id) || 0) - (credits[doc.id] || 0)
        : Number(doc.balanceDue ?? doc.grandTotal ?? 0));
      if (foreignBalance <= 0.005) continue;
      const latest = await db.exchangeRate.findFirst({ where: { currencyCode: currency }, orderBy: { date: 'desc' } });
      const exchangeRate = Number(latest?.rate) || rate;
      const closingBalance = round2(foreignBalance * rate);
      const convertedBalance = round2(foreignBalance * exchangeRate);
      const gain = round2((convertedBalance - closingBalance) * (isPayable ? -1 : 1));
      rows.push({
        id: doc.id, account: `${isPayable ? 'AP' : 'AR'}: ${doc.suppliers?.name || doc.customer?.name || ''} - ${doc.reference}`,
        foreignBalance, currency, exchangeRate, convertedBalance, closingBalance,
        gainLoss: Math.abs(gain), isGain: gain >= 0,
      });
    }
  }
  return rows;
}
