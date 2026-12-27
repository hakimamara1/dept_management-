# Import Flow (OCR Invoice Pipeline)

This is the purchasing-side flow that turns a raw OCR/AI extraction of a
supplier invoice into stock movements, supplier debt, and accounting
entries. Entirely orchestrated by `src/services/invoiceProcessor.js`
(`InvoiceProcessor` class, exported as a singleton). Two entry points feed
the same `processOcrResult(ocrJson)`:

- `POST /api/invoices/extract` — the frontend-facing path. Upload 1–3 photos
  of one invoice; `aiExtractionService.js` calls a vision model on
  Replicate to produce the OCR JSON, which is then handed to
  `processOcrResult()` unmodified. See "Phase 0" below.
- `POST /api/invoices/ocr` — accepts already-extracted OCR JSON directly.
  No frontend UI calls this anymore (the old paste-JSON dialog was replaced
  by the photo-upload flow), but the route stays — useful for feeding in
  JSON from a different external tool, or for debugging.

Either way, `processOcrResult(ocrJson)` itself doesn't know or care which
entry point produced its input — everything from here on is identical.

The whole method runs inside one `db.transaction()` — if anything throws
partway through (duplicate check, insert failure), nothing is committed.

## Phase 0 — AI extraction from a photo (`aiExtractionService.js`)

`POST /api/invoices/extract` (multer, 1–3 images of one invoice in page order, field name
`invoice`, 7MB each — Replicate's per-image limit for this model):

1. Reads each uploaded image into a `data:<mimeType>;base64,<...>` URI — a
   data URI, not a public file URL, because Replicate's servers can't reach
   this app's local dev server (`127.0.0.1`).
2. `aiExtractionService.extractInvoiceData([{ buffer, mimeType }])` makes one call,
   `replicate.run("google/gemini-3.1-pro", { input: { prompt: EXTRACTION_PROMPT, images: dataUris } })`.
   All pages go in the same request so the model returns one invoice; the
   prompt tells it not to repeat rows visible in two overlapping photos.
   `EXTRACTION_PROMPT` is a fixed, detailed instruction set (see the
   constant in that file) whose **output JSON schema was deliberately
   designed to match `processOcrResult()`'s expected input field-for-field**
   — `invoice_number`, `invoice_date`, `invoice_time`, `supplier.name`,
   `previous_balance`, `invoice_amount`, `discount`, `tax`, `new_balance`,
   `payment_method`, `notes`, `items[].{line_number,product_name,package,unit,
   quantity,unit_price,discount,tax,total_price}`. No adapter/mapping layer
   exists or is needed between the two.
3. The model's raw text response is stripped of an optional ` ```json `
   fence (defensive — instructed not to, but not 100% guaranteed) and
   `JSON.parse`'d. A parse failure throws a clear Arabic error pointing at
   the manual-entry sheet (`ManualInvoiceSheet.tsx`) as the fallback.
4. The parsed JSON is handed to `processOcrResult()` — from here on,
   identical to Phases 1–7 below.
5. In the same transaction, the route also saves every uploaded photo as an
   `invoice_attachments` row (same mechanism as
   `POST /api/invoices/:id/attachments`) — so the source images stay
   attached to the invoice for later cross-checking, viewable on the
   review page's photo gallery. If anything fails, the files are deleted.

### Values the AI couldn't read

The prompt tells the model to return `null` rather than guess, so missing
values are normal and must never block the import. `processOcrResult()`
stores a stand-in and records an entry in `validation_errors`:

| Missing | Stored | `code` | Approval |
|---|---|---|---|
| Invoice number | `بدون-رقم-YYYYMMDD-N` | `NUMBER_MISSING` | Allowed — some handwritten invoices have none |
| Date (or not a real date) | Today | `DATE_MISSING` | Blocked until a date is entered |
| Supplier name | `supplier_id = NULL` | `SUPPLIER_MISSING` | Blocked until a supplier is chosen |
| Supplier name only similar to a saved one | `supplier_id = NULL` | `SUPPLIER_UNSURE` | Blocked until a supplier is chosen |
| Product name | `صنف غير مقروء` | — | Blocked until matched, like any item; never learned as an alias |

The user corrects number/date/supplier via `PATCH /:id/header`.

`REPLICATE_API_TOKEN` (in `.env`, gitignored) is required for this route to
work at all — `aiExtractionService.getClient()` throws immediately if it's
unset.

## Input shape

`ocrJson` is expected to look like:
```json
{
  "invoice_number": "...",
  "invoice_date": "DD/MM/YYYY",
  "invoice_time": "...",
  "supplier": { "name": "...", ... },
  "currency": "دج",
  "previous_balance": 0,
  "invoice_amount": 0,
  "discount": 0,
  "tax": 0,
  "new_balance": 0,
  "payment_method": "...",
  "notes": "...",
  "items": [
    { "line_number": 1, "product_name": "...", "package": "...",
      "quantity": 0, "unit_price": 0, "discount": 0, "tax": 0,
      "total_price": 0, "notes": "..." }
  ]
}
```
Dates arrive `DD/MM/YYYY` and are converted to SQLite's `YYYY-MM-DD` by
`parseDate()` before insert.

## Phase 1 — Validate (`validationService.js`)

`validationService.validateInvoice(ocrJson)` returns `{ isValid, status, errors, warnings }`.
`validationService.findDuplicate(invoiceNumber, supplierId)` runs right after
Phase 2 — if a match is found, the whole pipeline **throws immediately**
(naming the invoice and supplier), rolling back the transaction. No partial invoice is ever created for a
duplicate.

## Phase 2 — Match supplier (`supplierMatcher.js`)

`supplierMatcher.findOrCreateSupplier(ocrJson.supplier || {})` never guesses,
because a wrong match posts debt to the wrong account:

| Name on the paper | Result |
|---|---|
| Same as a saved supplier (ignoring alef/ya/kaf/ة variants, diacritics, punctuation) | That supplier |
| Similar — one name contains the other's words, or Jaro-Winkler ≥ 0.85, ignoring generic words like شركة/مؤسسة | `supplier_id = NULL`, error `SUPPLIER_UNSURE` naming the similar suppliers; the user chooses in review |
| Different | A new supplier |

## Phase 3 — Insert invoice header

`db.stmts.insertInvoice.run(...)` writes the `purchase_invoices` row with
`status = 'Pending Review'` (always — see Phase 5) and `validation_errors`
as a JSON string, so `validation.errors` still surface in the review UI even
though they no longer block anything. This happens **before** product
matching, so the invoice id exists for item rows to reference.

## Phase 4 — Match products (`productMatcher.js`)

For each item in `ocrJson.items`:
1. Normalize the OCR product name (`arabicNormalizer.normalizeArabic`).
2. `productMatcher.matchProduct(item.product_name)` → `{ status, suggestedId, confidence }`,
   where `status` is `'Matched'` or something else (alias/fuzzy miss).
3. Insert the `purchase_invoice_items` row regardless of match status —
   `product_id` is only set if `status === 'Matched'`; `match_status` on the
   row is `'Matched'` or `'Pending'`.
4. Anything not `'Matched'` is pushed onto `pendingItems` and flips
   `allMatched = false` for the whole invoice.

## Phase 5 — Always lands at Pending Review

**No auto-approve.** Every OCR import lands at `status = 'Pending Review'`,
regardless of validation result or match confidence — there is no fast path
that skips human review, even for a perfectly-matched invoice. This is a
deliberate ERP-workflow rule (see `business-rules.md`): the business owner
must see and be able to correct every invoice before it becomes a real
business record. Nothing downstream (stock/debt/accounting) runs at this
point — the invoice and its items are a pure draft.

`processOcrResult` returns `{ invoiceId, status: 'Pending Review', supplier, pendingItems, validationErrors, validationWarnings }`.
`pendingItems` lists every item that didn't auto-match with high confidence,
as a hint for the review UI — it's informational only, not a gate.

## Phase 6 — `executeBusinessLogic(invoiceId)` (the cascade)

Called from exactly one place: the end of `approveInvoice()` (Phase 7). This
is now the **only** code path that produces stock/debt/accounting effects —
there is no auto-approve caller anymore. Re-fetches the invoice + items
fresh from the DB (not passed in-memory). Four steps, each delegated to a
dedicated service — **no inline SQL for business effects**, this method is
purely an orchestrator:

1. **Stock** (`stockService.receivePurchase(productId, invoiceId, quantity, unitPrice, reference)`)
   — one call per line item that has a `product_id` (items still `Pending`
   with no `product_id` are skipped and have zero stock/cost effect until
   resolved). Writes a `stock_movements` row and product analytics
   (`analytics.upsert`) for total-purchased/last-purchase-date.
2. **Debt** (`debtService.addInvoiceDebt(supplierId, invoiceId, invoiceAmount, description)`)
   — one call for the whole invoice (not per item): writes a
   `supplier_transactions` row and updates `suppliers.current_balance`.
3. **Weighted average cost** — for each matched item,
   `stockService.getStockWithCost(productId)` computes the current
   quantity-weighted average, then `db.stmts.updateProductCost.run(unitPrice, avgCost, productId)`
   updates `products.last_purchase_price`/`average_cost` (the two
   intentional snapshot-column exceptions to the append-only rule — see
   `business-rules.md`).
4. **Accounting** (`AccountingService.recordPurchaseInvoice(invoiceId, date, amount, discount, tax, description)`)
   — posts the matched debit/credit rows to `accounting_transactions`
   (inventory debit / accounts-payable credit, net of discount/tax).

## Phase 7 — Pending Review editing, then Approve

This is the core of the ERP workflow (full rules in `business-rules.md`).
`InvoiceReviewPage` fetches `GET /api/invoices/:id/review` (header + items)
for any invoice. While `status === 'Pending Review'`, every item field is
directly editable and **persists immediately** — there is no longer a
"local decisions, batch-submit at approve time" model. Each edit is inert:
it updates `purchase_invoice_items` only, nothing downstream ever runs
until the explicit Approve click.

Editing endpoints (`invoiceProcessor.js`), all guarded by
`_requirePendingInvoice()` — every one throws immediately if the invoice
isn't `Pending Review`:

- `PATCH /api/invoices/:id/items/:itemId` → `updateInvoiceItem()` — correct
  `productName`/`quantity`/`unit`/`unitPrice` (any subset), and/or resolve
  the product match via `productId` (existing product — calls
  `productMatcher.confirmMatch()` to write an alias, then sets
  `match_status='UserSelected'`) or `createNewProduct: {unit}` (calls
  `productMatcher.createProductFromOcr()`, sets `match_status='NewProduct'`).
  Recomputes `total_price`. Omitting the product fields entirely leaves the
  existing match untouched — this is how pure text/number corrections work.
- `POST /api/invoices/:id/items` → `addInvoiceItem()` — inserts a new line
  (`line_number` = current max + 1) for a product OCR missed entirely.
- `DELETE /api/invoices/:id/items/:itemId` → `deleteInvoiceItem()` — removes
  an incorrect line; rejected if it's the last remaining item (an invoice
  always needs ≥1 line to be approvable).

Frontend composes **merge** (sum two rows' quantities into one via
`updateInvoiceItem`, then `deleteInvoiceItem` the other) and **split**
(shrink one row's quantity via `updateInvoiceItem`, `addInvoiceItem` a
second row with the remainder, carrying over the same product/unit/price)
entirely from these three primitives — no dedicated backend endpoints for
either, by design (`InvoiceItemsTable.tsx`).

**Approve** (`POST /api/invoices/:id/approve`, no body) → `approveInvoice(invoiceId)`:
1. Requires `status === 'Pending Review'` (can't re-approve, can't approve
   a rejected invoice).
2. Requires ≥1 item and **every** item to already carry a real `product_id`
   — rejects with a message naming every still-unmatched item otherwise.
   There is no partial-approve; an invoice with any leftover unmatched item
   cannot become a business record.
3. Sets `status = 'Approved'`, calls `executeBusinessLogic(invoiceId)`
   (Phase 6) — this is the **only** place stock/debt/accounting ever post.

Once `Approved`, the invoice is permanently locked. None of the editing
endpoints above are reachable against it — `_requirePendingInvoice()`
rejects all of them. The only field that can still change is `notes`, via
the separate `PATCH /api/invoices/:id/notes` (works regardless of status,
but is only meaningful post-approval since notes are also editable while
still Pending Review through the normal item-adjacent form). See
`business-rules.md` for the full "why" behind this immutability rule and
the deliberately-deferred future "Invoice Correction" (adjustment-entry)
workflow.

## Full flow diagram

```
POST /api/invoices/extract  (photo upload — the frontend path)
  │
  ▼
aiExtractionService: 1–3 images → data URIs → replicate.run(gemini-3.1-pro) → JSON
  │
  ▼                                    POST /api/invoices/ocr
processOcrResult(ocrJson) ◀────────────────────┘  (direct JSON — no UI, still callable)
  │
  ▼
validate + duplicate-check ──(dup)──▶ throw, rollback
  │
  ▼
use / create supplier, or leave empty if unsure
  │
  ▼
insert purchase_invoices (status='Pending Review', always)
  │
  ▼
for each item: normalize name → matchProduct (best-effort) → insert purchase_invoice_items
  │
  ▼
GET /:id/review  (human opens the invoice)
  │
  ▼
  ┌─────────────────────────────────────────────┐
  │ PATCH  /:id/header  (number/date/supplier)   │
  │ PATCH  /:id/items/:itemId  (correct/match)   │  ← repeatable, freely,
  │ POST   /:id/items          (add missing line)│    persists immediately,
  │ DELETE /:id/items/:itemId  (remove bad line) │    zero business effect
  └─────────────────────────────────────────────┘
  │
  ▼
POST /:id/approve
  │
  ├─ any item still missing product_id? ──▶ 400, rejected, stays Pending Review
  │
  ▼ (all matched)
status='Approved' ──▶ executeBusinessLogic()  (stock + debt + cost + accounting)
  │
  ▼
LOCKED — item edits rejected from here on; only notes may still change
```
