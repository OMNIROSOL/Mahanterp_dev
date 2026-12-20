import { readPostingSettings } from './postingSettings';

export const generateNextReference = async (type: string, tx: any) => {
  let count = 0;
  let prefix = '';
  type = ({ 'sales-quote': 'quote', 'sales-quotes': 'quote', 'purchase-quote': 'purchase-enquiry', journal: 'journal-entry' } as Record<string, string>)[type] || type;
  const settings = await readPostingSettings(tx);
  const series = settings.series[type];

  console.log(`[REF GEN] Generating next reference for type: ${type}`);

  const getNextNum = async (model: any, pref: string) => {
    if (series?.prefix) pref = `${series.prefix}-`;
    const records = await model.findMany({
      where: { reference: { startsWith: pref, mode: 'insensitive' } },
      select: { reference: true }
    });
    console.log(`[REF GEN] Found ${records.length} records starting with ${pref}`);
    let max = 0;
    records.forEach((r: any) => {
      const parts = r.reference.split('-');
      const num = parseInt(parts[parts.length - 1]);
      if (!isNaN(num) && num > max) max = num;
    });
    return max;
  };

  const getNextCodeNum = async (model: any, pref: string) => {
    const records = await model.findMany({
      where: { code: { startsWith: pref, mode: 'insensitive' } },
      select: { code: true }
    });
    let max = 0;
    records.forEach((r: any) => {
      const parts = r.code.split('-');
      const num = parseInt(parts[parts.length - 1]);
      if (!isNaN(num) && num > max) max = num;
    });
    return max;
  };

  switch (type) {
    case 'invoice': count = await getNextNum(tx.invoice, 'INV-'); prefix = 'INV'; break;
    case 'quote':
    case 'sales-quote':
    case 'sales-quotes': count = await getNextNum(tx.salesQuote, 'SQ-'); prefix = 'SQ'; break;
    case 'employee':
      count = await getNextCodeNum(tx.employee, 'EMP-');
      prefix = 'EMP';
      break;
    case 'order': count = await getNextNum(tx.salesOrder, 'SO-'); prefix = 'SO'; break;
    case 'delivery': count = await getNextNum(tx.deliveryNote, 'DN-'); prefix = 'DN'; break;
    case 'receipt': count = await getNextNum(tx.receipt, 'RCP-'); prefix = 'RCP'; break;
    case 'payment': count = await getNextNum(tx.payment, 'PAY-'); prefix = 'PAY'; break;
    case 'purchase-quote':
    case 'purchase-enquiry': count = await getNextNum(tx.purchaseEnquiry, 'PE-'); prefix = 'PE'; break;
    case 'purchase-order': count = await getNextNum(tx.purchaseOrder, 'PO-'); prefix = 'PO'; break;
    case 'purchase-invoice': count = await getNextNum(tx.invoices, 'PINV-'); prefix = 'PINV'; break;
    case 'customer': count = await getNextCodeNum(tx.customer, 'CUST-'); prefix = 'CUST'; break;
    case 'supplier': count = await getNextCodeNum(tx.suppliers, 'SUP-'); prefix = 'SUP'; break;
    case 'inventory-transfer': count = await getNextNum(tx.inventoryTransfer, 'TR-'); prefix = 'TR'; break;
    case 'inventory-write-off': count = await getNextNum(tx.inventoryWriteOff, 'WO-'); prefix = 'WO'; break;
    case 'goods-received-note': count = await getNextNum(tx.goodsReceivedNote, 'GRN-'); prefix = 'GRN'; break;
    case 'inter-account-transfer': count = await getNextNum(tx.interAccountTransfer, 'IAT-'); prefix = 'IAT'; break;
    case 'journal-entry':
    case 'journal': count = await getNextNum(tx.journalEntry, 'JE-'); prefix = 'JE'; break;
    case 'debit-note': count = await getNextNum(tx.debitNote, 'DN-'); prefix = 'DN'; break;
    case 'expense-claim': count = await getNextNum(tx.expenseClaim, 'EXP-'); prefix = 'EXP'; break;
    case 'payslip': count = await getNextNum(tx.payslip, 'PS-'); prefix = 'PS'; break;
    case 'credit-note': count = await getNextNum(tx.creditNote, 'CN-'); prefix = 'CN'; break;
    default: throw new Error('Invalid document type');
  }

  prefix = series?.prefix || prefix;
  const nextRef = `${prefix}-${Math.max(count + 1, Number(series?.startAt) || 1).toString().padStart(series?.digits || 4, '0')}`;
  console.log(`[REF GEN] Result: ${nextRef}`);
  return nextRef;
};

