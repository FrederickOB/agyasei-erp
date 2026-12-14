# Draft chart of accounts — a proposal for the reviewing accountant

**Status: DRAFT. UNREVIEWED. Not in any template.** This is the artifact the CLAUDE.md §2.8
review tears apart — prepared so that review happens against a running system rather than a blank
page. It is seeded ONLY into the development stack (`packages/db/src/seed/dev-ledger.ts`, the same
footing as dev prices); no tenant provisioned through the product acquires an account from it.
The reviewed version, whatever it becomes, ships as the template with your name on the commit.

## How to review it

The dev stack runs the whole loop: sales rung at a till post to this chart through fixed platform
rules, and the statements derive from the postings. `pnpm stack:reset && pnpm dev:api`, ring
sales, `pnpm dev:post-settled`, then read the Books screen or `ledger.trialBalance`. What you are
reviewing is therefore not just the account list below but **what the system does with it**.

## The accounts

| Code | Name | Type | Control | Posting roles it answers |
|---|---|---|---|---|
| 1000 | Till cash | ASSET | TILL | TILL_CASH |
| 1010 | Mobile money float | ASSET | MOMO | MOMO_WALLET |
| 1200 | Bank | ASSET | BANK | BANK |
| 1250 | Cash in transit | ASSET | — | CASH_IN_TRANSIT |
| 1300 | Inventory | ASSET | INVENTORY | INVENTORY |
| 1310 | Inventory write-down to realisable value (contra) | ASSET | — | INVENTORY_WRITE_DOWN |
| 1350 | Inventory in transit | ASSET | — | INVENTORY_IN_TRANSIT |
| 1400 | Trade receivables | ASSET | AR | AR_TRADE |
| 1410 | Allowance for credit losses (contra) | ASSET | — | CREDIT_LOSS_ALLOWANCE |
| 1450 | Facility fee receivable **[Q4]** | ASSET | AR | FACILITY_FEE_AR |
| 1500 | Input tax recoverable | ASSET | — | INPUT_TAX |
| 1590 | Fixed assets — at cost | ASSET | — | FIXED_ASSET_COST |
| 1600 | Accumulated depreciation (contra) | ASSET | — | ACCUM_DEPRECIATION |
| 1900 | Inter-location clearing | ASSET | — | INTERLOC_CLEARING |
| 2100 | Trade payables | LIABILITY | AP | AP_TRADE |
| 2150 | Goods received not invoiced | LIABILITY | — | GRNI |
| 2160 | Accrued landed costs | LIABILITY | — | ACCRUED_LANDED_COSTS |
| 2170 | Dividends payable | LIABILITY | — | DIVIDENDS_PAYABLE |
| 2200 | Output tax payable | LIABILITY | — | OUTPUT_TAX |
| 2310–2350 | Payroll payables (employee tax / employee social / employer social / other / net pay) | LIABILITY | — | the five payroll payable roles |
| 2400 | Corporate tax payable | LIABILITY | — | TAX_PAYABLE |
| 2500 | Loan payable | LIABILITY | — | LOAN_PAYABLE |
| 3000 | Stated capital | EQUITY | — | STATED_CAPITAL |
| 3900 | Retained earnings | EQUITY | — | RETAINED_EARNINGS |
| 4100 | Sales revenue | INCOME | — | SALES_REVENUE |
| 4190 | Sales discounts (contra) | INCOME | — | SALES_DISCOUNT |
| 4195 | Sales returns (contra) | INCOME | — | SALES_RETURNS |
| 4200 | Facility fee income **[Q4/Q18]** | INCOME | — | FACILITY_FEE_INCOME |
| 4900 | Gain or loss on disposal of fixed assets | INCOME | — | ASSET_DISPOSAL_GAIN_LOSS |
| 5000 | Cost of goods sold | EXPENSE | — | COGS |
| 5100 | Purchase price variance | EXPENSE | — | PPV |
| 5200 | Stock adjustments | EXPENSE | — | STOCK_ADJ |
| 6100 | Bank and provider charges | EXPENSE | — | BANK_CHARGES |
| 6110 | Cash over/short | EXPENSE | — | CASH_OVER_SHORT |
| 6150 | Bad debts written off (direct write-off) | EXPENSE | — | BAD_DEBT_EXPENSE |
| 6200 | Distribution cost — third-party haulage | EXPENSE | — | DISTRIBUTION_COST |
| 6300–6320 | Staff costs (gross / commission / employer social) | EXPENSE | — | the three staff cost roles |
| 6400 | Depreciation | EXPENSE | — | DEPRECIATION |
| 6500 | Interest expense | EXPENSE | — | INTEREST_EXPENSE |
| 6600 | Operating expenses — all categories | EXPENSE | — | OPERATING_EXPENSE (mappable per expense category) |
| 6900 | Corporate tax expense | EXPENSE | — | TAX_EXPENSE |
| 6910 | Sales tax settlement differences | EXPENSE | — | TAX_SETTLEMENT_DIFFERENCE |
| 6930 | Inventory written down to realisable value | EXPENSE | — | INVENTORY_WRITE_DOWN_EXPENSE |

Fiscal calendar in the draft: **1 August – 31 July** (tenant #1's year), twelve monthly periods.

## What we already know is wrong or missing — please start here

1. **COGS waits for your confirmation (Q16).** The system can now cost sales at **moving weighted
   average per (SKU, location)**, with freight, duty and clearing added to the stock they arrived
   with. It does so **only after you confirm the costing method** (Books → Records → Accounting
   policy). Until then, sales post with **no cost pair**, never an estimate. Sales posted before
   your confirmation stay at zero cost, and are not re-costed afterwards. **Please decide whether
   those need a one-off catch-up journal.**
2. **The facility fee accounts are placeholders (Q4/Q18, G-3).** Whether the fee is income here
   or structured otherwise, and whether it is a taxable supply, are your decisions; the accrual
   refuses to post until the policy carries your confirmation regardless.
3. **The opening position is one document, recorded once (Q20/Q21 — tenant #1 has not traded).**
   - **Stock** is taken from the opening count at its unit costs. A counted line with no cost
     blocks recording; it is never valued at a guess. The record keeps the list of counts it
     included, so a count made afterwards is known to be late (item 9).
   - **Bank, mobile money and cash** are taken from the cash accounts' opening balances.
   - **Customer and supplier balances are entered one by one** (item 9). Tenant #1 leaves them
     empty, because it has not traded.
   - **Stated capital, fixed assets, loans and other balances** are typed against
     non-control accounts.
   - **Retained earnings are typed too, and must agree.** If they do not, the record is refused
     with the difference; it is never filled in.
   - Everything posts at the head-office (root) location, against the new account **3000 Stated
     capital**.
   - Bank reconciliation leaves the opening entry out, because the cash account's own opening
     balance already carries it.
4. **Balance-sheet accounts now point at statement lines (proposal).**
   - A fixed set of headings, `BS.PPE` … `BS.STB`, each with a current or non-current term.
   - Each balance-sheet account's `report_line_key` names one heading, and the balance sheet adds
     those accounts together under that heading.
   - An account whose side disagrees with its heading (an asset pointed at a liability line)
     stays visible on its own line rather than moving sides.
   - **The mapping is yours to change.** Approving the chart (Books → Records → Chart of
     accounts) records the version you saw, as a fingerprint. Any later change to an account or
     a mapping marks the approval stale.
   - **2500 Loans is on the non-current borrowings line as a whole.** There is no loan schedule
     to split out the current portion; please say how you want it split.
5. **Goods receipts, expenses, write-offs and returned payroll now post (December 2026).**
   Each choice below is a proposal for you to confirm or change:
   - Goods received post **Dr Inventory / Cr GRNI** at the receipt's stock value. The gap between
     what was invoiced and what was counted goes to **purchase price variance (5100)**. Lines for
     goods that are not stock-tracked go to **operating expenses**.
   - When the tenant switches on purchase-tax capture, the tax entered from the supplier's invoice
     is recognised **at receipt**. A code the pack marks recoverable goes to **input tax (1500)**.
     A code it does not mark recoverable (COVID levy, in the draft pack) is added to the cost of
     the goods. Whether NHIL and GETFund are recoverable is still your §5.12 question; the pack
     flag is the one place that answer lives.
   - **Inventory now grows from receipts while COGS is still nil (item 1)**, so balance-sheet
     inventory is overstated until the costing method is decided.
   - Expenses post **Dr Operating expenses (6600) / Cr the account they were paid from**: cash to
     till cash, bank to bank, mobile money to the float. An expense marked "other" is held as a
     posting exception, never guessed. Whole-business expenses post at the head-office (root)
     location. Expense categories can each be mapped to their own account; the draft maps them
     all to 6600.
   - A write-off posts **Dr Bad debts (6150) / Cr Trade receivables** at the outlet whose sale
     raised the charge. This is a **direct write-off**, not an allowance. A write-off not applied
     to a sale's charge is held as an exception.
   - A pay period posts once the bureau's figures are imported ("returned"), using those figures
     as returned. Nothing is calculated (CLAUDE.md §2.4).
6. **The balance sheet is now presented as at a date (December 2026).** These are proposals:
   - **Profit for the year** is derived from income and expense dated from the start of the
     fiscal year to the date. **Earlier years not yet closed** are added to retained earnings
     (3900). Year-end closing entries will be ignored on both sides, so the sheet balances with or
     without a close.
   - A **customer whose receivable is in credit** (paid ahead) is shown as *customer deposits and
     advances* under liabilities, and trade receivables are shown before it. A customer is netted
     across all receivable accounts first.
   - **Output tax and input tax are shown as one net figure**: a liability when output tax is
     higher, an asset when input tax is higher. This assumes a right of set-off with one tax
     authority.
   - A **bank account in credit** is shown as an overdraft under liabilities, never as negative
     cash.
   - Statement lines now carry a current or non-current term (item 4). Supplier debit balances
     and the current portion of loans are still not reclassified: there is no payables ledger and
     no loan schedule. These are yours to shape.
   - A sheet narrowed to one location is labelled **indicative**: the bank and other shared
     accounts belong to no one outlet.
7. **The documents the ledger mostly works out are now recordable (December 2026, Group B).** Each
   is a proposal:
   - **Accounting policy.** Costing method, how landed costs are split (by line value), and
     credit-loss rates per ageing band.
     - It is proposed by someone with `books.settings.manage` and is **in force only once
       confirmed** by someone with `books.policy.confirm`.
     - The template gives `books.policy.confirm` to the Accounts role. **Please say whether
       confirmation should be yours alone**, as a separate role.
   - **Supplier invoices** clear GRNI for the receipts they bill and credit trade payables (2100).
     - The due date is the invoice date plus the supplier's terms.
     - Input tax not already claimed at receipt is claimed on the invoice.
     - Any remaining difference goes to purchase price variance (5100), **even where the goods
       are already sold**. Please say if you want it apportioned to COGS instead.
   - **Landed costs** (freight, duty, clearing) are split across a receipt's lines by value.
     - Stocked lines go to inventory; non-stock lines go to operating expenses.
     - The other side is a new accrual, **2160 Accrued landed costs**.
     - A cost added after some of the goods were sold still lands entirely in inventory.
   - **Payroll payments** clear the payables the payroll journal raised, at the bureau's figures.
     - Social security clears the employee and employer shares together.
     - Nothing is calculated (CLAUDE.md §2.4).
   - **Sales tax settlement.** The system proposes output tax less input tax, by location, for a
     date range.
     - A return filed at a different figure books the difference to a new account, **6910 Sales
       tax settlement differences**.
     - **Please confirm that account and its placement.**
   - **Credit-loss allowance.** Outstanding customer charges are banded by days overdue, and the
     confirmed rates are applied.
     - Each run posts only the change: Dr bad debts / Cr a new contra-asset, **1410 Allowance for
       credit losses**. It is shown on the trade receivables line.
     - It is booked at the root location.
     - Write-offs still go straight to bad debts (item 5), not against the allowance. **Please say
       whether write-offs should use up the allowance instead.**
   - The two pieces left over from the first group of postings are now done (item 9).

8. **The documents only a person can supply are now recordable (December 2026, Group C).** Each
   is a proposal:
   - **Supplier payments** clear trade payables (2100) where each invoice was raised, and the
     landed-cost accrual (2160) where the goods arrived.
     - A payment is always set against bills. **Advances to suppliers are not supported**; a
       payment with no bill to set against is refused.
   - **Debit notes** credit goods the yard has already sent back against one open invoice.
     - They reverse the recoverable input tax on the note.
     - Before costing is confirmed (item 1), the stock leaves at the note's net value. After
       confirmation it leaves at weighted-average cost, and the difference goes to purchase price
       variance (5100).
     - A note larger than what the invoice still owes is refused. **Please say whether a supplier
       may ever owe us** (a debit balance on 2100).
   - **The asset register.** An asset class names its cost, accumulated-depreciation and charge
     accounts and a useful life. Setting a class needs `books.policy.confirm`.
     - Depreciation is straight line to the residual value. It starts **the month after** the
       asset is ready for use. Each run charges the difference between two cumulative figures, so
       rounding never builds up.
     - A disposal takes the asset off at cost and at what the runs charged. **There is no part
       month in the month of disposal**, and a disposal dated on or before the last run is refused.
       The gain or loss goes to a new account, **4900**.
     - An asset already held at the opening posts nothing. Its depreciation before the opening is
       stated so it is not charged again. **Assets bought on credit are not supported**: a purchase
       is paid from bank, mobile money or cash.
     - **Please confirm the method, the start rule, the disposal rule and 1590 as the default cost
       account.**
   - **Loans.** The lender's schedule is typed as the agreement states it, and each repayment's
     split between principal and interest is the lender's. Nothing is worked out from a rate.
     - On the balance sheet, the principal falling due within twelve months moves from
       *Borrowings, non-current* to *Borrowings, current*. That is the schedule's instalments due
       by then, less what has been repaid, and never more than is owed. A location's sheet shows
       borrowings undivided. **Please confirm the method.**
   - **Capital and dividends.** Capital introduced credits stated capital (3000).
     - A dividend declared debits retained earnings (3900) straight away and credits a new
       account, **2170 Dividends payable**. Paying it clears 2170.
     - **Dividend withholding tax is not supported.** Please say how it should be handled.
   - **Manual journals** are the accountant's own entries. Posting one needs a new permission,
     `books.journal.post`, which the template gives to the Accounts role.
     - Each journal must balance at every location and give a reason.
     - **Control accounts are refused**, because their sub-ledgers would disagree. These are cash,
       bank, receivables, payables and stock.
     - **Please say whether the permission should be yours alone.**
   - **Stock write-down to realisable value** is your figure per location, never derived. The
     ledger posts the change to a contra account, **1310**, shown on the inventories line, and the
     charge to **6930**. Stock at cost is untouched.
   - **Income tax** is your one figure for the year to date, never a rate. It posts the change:
     Dr 6900 / Cr 2400. Payments clear 2400. This answers the "corporate tax cadence" question in
     item 10 only as far as "whenever you state it".

9. **Opening balances per customer and supplier; stock adjustments, transfers, receipts without
   a goods receipt, and late opening counts (December 2026).** These were left over from the first group of postings. Each is a proposal:
   - **Opening customer balances** are entered one unpaid invoice at a time: the customer, the
     location where the debt sits, the amount and the date it was due.
     - Each line debits trade receivables (1400) in that customer's name.
     - The same figure opens the customer's credit account as a charge dated the opening day.
       Their balance, ageing and credit limit see it from the first day. Receivables (1400) and
       the customers' accounts agree by construction.
     - The customer needs a credit account first. **Customers who had paid in advance are not
       supported.**
     - Ageing counts from the old due date, so a debt already overdue shows as overdue.
     - **The facility fee never runs from before the opening day.** Any fee owed before then is
       either inside the carried figure or was the old system's to charge. **Please confirm.**
   - **Opening supplier balances** are entered one unpaid bill at a time: the supplier, their
     invoice number, its date and due date, and the amount.
     - Each line credits trade payables (2100) in that supplier's name.
     - The bill opens as an unpaid supplier invoice, so a payment can be set against it (item 8).
     - It matched no goods receipt, so it never touches goods received not invoiced (2150).
     - **Debit balances (a supplier owing us) are not supported.**
   - **Both count in the retained-earnings check.** Receivables add to the net assets and
     payables subtract. The figure is still never filled in.
   - **Stock adjustments** are count adjustments, write-offs and corrections.
     - A shortage is Dr stock adjustments (5200) / Cr inventory (1300); an overage is the
       reverse. The tenant's reason code is the line's memo.
     - Each is valued at the location's weighted average on its date, the same as a sale's cost.
       An overage that states a unit cost is valued at that cost.
     - **Nothing posts until costing is confirmed (item 1).** Once it is, every waiting
       adjustment posts at its own date's average.
     - **Please say whether write-offs (breakage, theft) should go to their own account rather
       than 5200**, and whether shrinkage belongs in cost of sales (the "shrinkage placement"
       question in item 10).
   - **Transfers.** The stock ledger records a transfer as two separate movements: one where the
     stock left, one where it arrived. Nothing links them, so each half posts on its own through
     **1350 Inventory in transit**, held at head office.
     - Despatch: Dr 1350 / Cr 1300 at the sender, valued at the sender's average.
     - Receipt: Dr 1300 at the receiver / Cr 1350. It is valued at the cost the receiver stated,
       or otherwise at the average across all locations.
     - Inter-location clearing (1900) keeps each location in balance.
     - **What an outlet was sent counts in its own weighted average**, at the value its receipt
       posted at. So an outlet stocked only by transfers can cost its sales, write-offs and
       counts, and its stock in the books and its average agree. The margin report and the
       management P&L use the same values. A product that no location has ever bought or
       counted at a cost is still refused, never valued at zero. **Please confirm** this method
       (the network average for a receipt with no stated cost) for outlets that never buy
       directly.
     - **No income account is touched at either end.**
     - **A balance left on 1350 when nothing is on the road** means the two halves were valued
       differently, or stock was lost between them. It is left visible and is never netted away.
       **Please say how you want it cleared.**
     - Also waits for costing to be confirmed.
   - **Stock received without a goods receipt.** The stock ledger lets a receipt be recorded
     straight onto a location's stock, with no supplier and no order.
     - It posts Dr inventory (1300) / Cr goods received not invoiced (2150) at that location,
       the same as a goods receipt.
     - It is valued at the cost it states. One with no cost waits for costing to be confirmed
       (item 1), then posts at the location's average on its date.
     - **Any supplier's invoice can bill it**, because nothing names the supplier. The invoice
       form lists these receipts unticked under the chosen supplier; the person recording the
       invoice ticks the ones it covers. Each can be billed once. One that has not been valued
       yet cannot be billed, so the invoice never clears a figure that has not posted.
     - The invoice clears 2150 by what the receipt posted. Any difference from the invoice goes
       to purchase price variance (5100), as for a goods receipt.
     - **Please say whether receipts with no supplier should be allowed at all**, or whether
       every receipt should go through a goods receipt.
   - **Opening counts made after the opening position.** A count taken as opening stock after
     the opening position was recorded was never in it.
     - It posts Dr inventory (1300) at its location / Cr retained earnings (3900) at head office,
       with inter-location clearing (1900) keeping each location in balance.
     - It is dated its count date, or the opening date if that is later.
     - It is valued at the cost it states. One with no cost waits for costing to be confirmed,
       then posts at the location's average.
     - Nothing is late before an opening position exists: until then every count is waiting to
       go into it.
     - **Please say whether a late count should credit retained earnings (correcting the
       opening) or a stock gain in the year it was found.**

10. **The §5.12 question list** (input-recoverability of NHIL/GETFund, shrinkage placement,
   corporate tax cadence, employer contribution in staff-cost baselines) is unanswered and waits
   for you.

## Sign-off (per architecture §5.12 — blank until the review has happened)

```
Reviewer name:          ______________________________
Professional body:      ______________________________  (e.g. ICAG)
Registration number:    ______________________________
Date of review:         ______________________________
Commit hash reviewed:   ______________________________
Scope: chart of accounts · account mappings · posting rules (version 1) ·
       one full month of generated statements checked against manual expectation
Notes / changes required:
```

**No agent may fill this in.** An empty block here is the gate holding, not a formality skipped.
