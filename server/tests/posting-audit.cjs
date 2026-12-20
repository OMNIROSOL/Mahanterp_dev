const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeAudit } = require('../scripts/audit-posting.cjs');
test('reconciliation identifies missing evidence and never infers a replacement cost', () => {
  const result = summarizeAudit({ items: [{ itemCode: 'A', unrecordedQuantity: 7, quantityOwned: 20, ledgerOwned: 10 }],
    missingStockDocuments: [{ id: 'sale', reference: 'INV-1' }], unpostedDocuments: [],
    legacyCosts: [{ id: 'cost', itemCode: 'A', purchaseCost: 1000, landedCost: 1000, costPerUnit: 1000 }] });
  assert.equal(result.status, 'review_required');
  assert.equal(result.correctionsApplied, false);
  assert.equal(result.findings.length, 4);
  assert.equal(result.findings.find(f => f.type === 'legacy-landed-cost').additionalCost, 0);
});
test('a consistent dataset needs no correction', () => {
  const result = summarizeAudit({ items: [{ itemCode: 'A', unrecordedQuantity: 0, quantityOwned: 10, ledgerOwned: 10 }], missingStockDocuments: [], unpostedDocuments: [], legacyCosts: [] });
  assert.equal(result.status, 'consistent');
  assert.equal(result.correctionsApplied, false);
});
