# ERP posting fixes and release checklist

The workspace implements the fixes from the ERP flow and posting review dated 25 November 2026. Deployment is excluded at the user's request. Live accounting sign-off is not claimed. No configured business database or trial transactions were changed during development.

| Priority | Area | Change | Verification |
| --- | --- | --- | --- |
| P1 | Receipt and payment views | Import the missing attachment component that caused the document-view crash. | Frontend build and browser checks |
| P1 | Sales invoices | Change ownership independently of physical stock; retain GL and cost-of-sales posting. | Unit and database workflows |
| P1 | Purchase invoices | Change ownership independently of physical stock; preserve weighted average cost with six-decimal precision. Save the document, stock and journal atomically. | Unit and database workflows |
| P1 | Delivery notes | Move physical stock at the selected location without GL posting. Show invoice references in the item ledger. | Database workflow |
| P1 | Goods receipts | Resolve actual locations instead of using a fixed warehouse UUID; approve once; link PO/PI; move physical stock without GL posting. | Database workflow, including repeated approval |
| P1 | Purchase orders | Approval leaves the order unposted. Copy currency, exchange rate and tax settings to invoices. Calculate outstanding receipt/invoice quantities and update partial statuses. | Database workflow |
| P1 | Debit notes | Select a purchase invoice; preserve currency, rate and posting status; reverse inventory and input VAT; reduce physical/owned quantities and payable balances. Support transactional edits. | Unit and database workflows |
| P1 | Landed costs | Add the extra cost to owned inventory value; post Inventory against Landed cost clearing; apply only the change when resaving. | Database workflow, including repeated saves |
| P1 | Chart of accounts | Include active cash accounts in payment line selections. The migration adds missing cash, capital, retained earnings, fixed assets and common expense accounts without replacing existing accounts. | Migration validation and frontend build |
| P1 | Journal entries | Create missing tables; support multi-currency lines; require the customer/supplier on AR/AP lines; carry party balances into statements. | Database workflow |
| P1 | Pay employee | Preserve the payslip's Employee Clearing account and net amount after initial payment data loads. Save payslips and their journals atomically. | Frontend/server builds and payroll browser check |
| P1 | Item list | Add owned, physical, to-receive, to-deliver and on-order quantities. Base inventory valuation on ownership. | Database workflow and frontend build |
| P1 | Item ledger | Include stock document references, locations, opening quantities and separate ownership/physical running balances. Exclude ownership entries from location stock reports. | Unit/database workflows and frontend build |
| P2 | Credit notes | Reverse Sales and VAT, return inventory at cost, and recompute invoice balances without applying the credit twice on edits. | Unit and database workflows |
| P2 | Customer statements | Use Company Profile and the configured bank account details for remittance instructions. | Browser statement check and bank metadata persistence test |
| P2 | Bank accounts | Link balance figures to ledgers and show document descriptions. | Frontend build and browser checks |
| P2 | Bank statement creation | Require a chosen posting account or matching bank rule; use bank currency/rate; post and match atomically; prevent duplicate creation. | Database workflow |
| P2 | Summary drill-down | Link ledger transaction text to source documents and correct journal view URLs. | Frontend build and browser checks |
| P2 | Unrealized FX | Use current rates and remaining AR/AP balances, including purchase debit credits. Correct the gain/loss direction for liabilities. | Unit coverage |
| P3 | Receipt allocations | Start with explicit allocations instead of selecting all unpaid invoices. Preserve a selected invoice when copying a receipt. | Frontend build and browser checks |
| P3 | Payment references | Use numbered references, including payments generated from statement lines. | Database workflow |

The Reports menu now exposes General Ledger Transactions, Tax Transactions, Realized Currency Gains and Losses, comparative Profit and Loss and Balance Sheet, Inventory Quantity by Location, Employee Statements, and Sales by Custom Field. All eight report endpoints are exercised in the database workflow tests.

Document Settings at `/settings/posting` stores custom fields, document number series and recurring invoice templates. Use **Generate due drafts** to create due recurring invoices for review. Drafts have no stock or GL effect. Numeric date displays use `dd.mm.yyyy`; planning month headings retain their month labels.

## Optional future release steps

1. Back up the target database and stop the API before the schema change.
2. Review and apply `server/prisma/migrations/20261220_posting_stock/migration.sql` once using the normal database administration connection. It preserves transactions, separates invoice ownership movements from physical stock, adds opening ledger balances, and creates missing posting fields/accounts.
3. Generate the server Prisma client using a compatible Node runtime. The local generator was verified using Node 24; the installed Node 20.18 runtime cannot run this Prisma generator.
4. Build the frontend and server, then start the updated API. Apply this SQL migration rather than using `prisma db push` on the business database: runtime-managed tables are not all represented in the Prisma schema.
5. Perform the document's Manager.io comparison and browser acceptance checks before go-live.

## Data reconciliation and acceptance

- Legacy opening quantities with no location ledger entry are assigned to **Main Warehouse** during migration. Confirm the actual warehouse allocation before go-live.
- Landed costs saved using the previous replacement formula need inventory/GL reconciliation. The new endpoint blocks replacing those legacy records because the previous inventory value cannot be recovered reliably from the saved calculator result alone.
- Review historical purchase cost corrections after downstream sales or stock movements. The code rejects corrections that would produce a negative remaining inventory value.
- Confirm receipts/payments open in the browser, employee payments retain their preset values, printed statements use the expected bank details, and all stock locations match actual custody.
- Match each document against Manager.io: GL lines, customer/supplier balances, quantity owned, quantity on hand, and pending delivery/receipt quantities. Local tests do not replace that accounting sign-off.

## Verification

Validated locally: 10 posting/reconciliation regression tests, 4 database workflow tests, 24 browser acceptance tests, upgrade migration assertions (including legacy movement names), frontend/server typechecks, and frontend/server builds passed.

- `cd server && npm run test:posting`: builds the server and runs database-independent posting regressions.
- `POSTING_TEST_DB_URL=<disposable-local-test-url> node --test tests/posting-integration.cjs`, from `server`: exercises the API workflows against an isolated PostgreSQL instance. The test refuses any connection other than the explicitly reserved localhost test endpoint.
- Migration fixture/check scripts validate the upgrade from the committed previous schema in a second disposable database.
- `npm run build`: production frontend build.
- `npm run lint` passes. It checks the active frontend and server projects separately. Archived backup/scratch code is outside the frontend compilation; active server code and server test types remain covered. Missing React definitions, document types, status variants, component props and form line types were corrected.
- `npm run test:browser`: runs the browser suite after preparing and starting a copied review database and the local preview. Install Chromium with `npx playwright install chromium`, or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an existing Chromium binary.
- Browser review also corrected statement month-boundary date conversion and removed the remaining fixed company address from statement headers.

The local PostgreSQL instances are temporary test infrastructure. The configured business database was not used for these tests.


## Historical reconciliation result

The configured local database was backed up and audited in a read-only transaction. Two isolated review copies were used for migration and browser checks. The audit found five purchase invoices and eight sales invoices with accounting journals but no matching invoice stock-ledger entries, one unrecorded quantity difference, and one legacy landed-cost record. The legacy record contains zero added cost while its saved unit cost replaced the item average. Available histories do not establish a reliable opening inventory value.

Detailed evidence is retained in the ignored, local-only files `artifacts/acceptance/source-reconciliation.json` and `artifacts/acceptance/review-reconciliation.json`. No corrections were applied to the configured database. Verified opening quantities/values or a Manager.io business export are needed to resolve those historical records without guessing. No Manager.io business was supplied for a live comparison.

Review commands are `node server/scripts/prepare-posting-review.cjs`, `node server/scripts/start-posting-review.cjs <manifest-path>` and `node server/scripts/audit-posting.cjs [manifest-path]`. Preparation creates a private backup and a separately named local database; the audit always uses a read-only transaction. Backups and acceptance artifacts are excluded from Git.
