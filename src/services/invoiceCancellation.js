// services/invoiceCancellation.js
/**
 * Cancels an Approved purchase invoice (entered twice, wrong supplier, ...).
 *
 * The ledgers are append-only, so nothing posted at approval is changed or
 * removed: every entry gets an opposite one, linked to the same invoice, and
 * the invoice stays readable as 'Cancelled'. All in one transaction.
 */
const db = require('../config/database');
const stockService = require('./stockService');
const debtService = require('./debtService');
const { AccountingService } = require('./accountingService');
const { cleanText, toIsoDate } = require('../utils/ocrFields');

function requireApproved(invoiceId) {
    const invoice = db.prepare(
        `SELECT pi.*, s.name AS supplier_name
         FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id
         WHERE pi.id = ?`
    ).get(invoiceId);
    if (!invoice) throw new Error('الفاتورة غير موجودة');
    if (invoice.status === 'Cancelled') throw new Error('الفاتورة ملغاة مسبقاً');
    if (invoice.status !== 'Approved') throw new Error('يمكن إلغاء الفواتير المعتمدة فقط — احذف الفاتورة إن كانت قيد المراجعة');
    return invoice;
}

const postedDebt = (invoiceId) => Number(db.prepare(
    'SELECT COALESCE(SUM(amount), 0) AS v FROM supplier_transactions WHERE invoice_id = ?'
).get(invoiceId).v);

const postedStock = (invoiceId) => db.prepare(
    'SELECT * FROM stock_movements WHERE invoice_id = ? ORDER BY id'
).all(invoiceId);

// What cancelling would do, without doing it.
function previewCancellation(invoiceId) {
    const invoice = requireApproved(invoiceId);
    const amount = postedDebt(invoiceId);
    const balance = debtService.getCurrentBalance(invoice.supplier_id);

    const products = db.prepare(
        `SELECT p.name, m.quantity,
                (SELECT SUM(quantity) FROM stock_movements WHERE product_id = p.id) AS stock
         FROM (SELECT product_id, SUM(quantity) AS quantity
               FROM stock_movements WHERE invoice_id = ? GROUP BY product_id) m
         JOIN products p ON p.id = m.product_id`
    ).all(invoiceId);

    // Corrections someone already made by hand after approval: cancelling on
    // top of one that fixed this same mistake would correct it twice.
    const debtAdjustments = db.prepare(
        `SELECT amount, description, created_at FROM supplier_transactions
         WHERE supplier_id = ? AND transaction_type = 'adjustment' AND invoice_id IS NULL
           AND id > (SELECT MAX(id) FROM supplier_transactions WHERE invoice_id = ?)
         ORDER BY id`
    ).all(invoice.supplier_id, invoiceId);
    const stockAdjustments = db.prepare(
        `SELECT DISTINCT p.name FROM stock_movements sm JOIN products p ON p.id = sm.product_id
         WHERE sm.movement_type = 'adjustment' AND sm.invoice_id IS NULL
           AND sm.product_id IN (SELECT product_id FROM stock_movements WHERE invoice_id = ?)
           AND sm.id > (SELECT MAX(id) FROM stock_movements WHERE invoice_id = ?)`
    ).all(invoiceId, invoiceId).map((r) => r.name);

    return {
        invoiceNumber: invoice.invoice_number,
        supplierName: invoice.supplier_name,
        amount,
        debtBefore: balance,
        debtAfter: balance - amount,
        productCount: products.length,
        // 0.001: quantities can be fractional, so sums are not exact.
        insufficientStock: products.filter((p) => p.stock - p.quantity < -0.001),
        debtAdjustments,
        stockAdjustments
    };
}

function cancelInvoice(invoiceId, reasonInput) {
    const reason = cleanText(reasonInput);
    if (!reason) throw new Error('سبب الإلغاء مطلوب');

    return db.transaction(() => {
        const invoice = requireApproved(invoiceId);
        const { insufficientStock, amount } = previewCancellation(invoiceId);
        if (insufficientStock.length) {
            const names = insufficientStock.map((p) => p.name).join('، ');
            throw new Error(`لا يمكن إلغاء الفاتورة — المخزون الحالي أقل من كمية الفاتورة: ${names}`);
        }
        const label = `إلغاء الفاتورة #${invoice.invoice_number} — ${reason}`;

        const movements = postedStock(invoiceId);
        for (const m of movements) {
            stockService.addMovement({
                productId: m.product_id,
                invoiceId,
                type: 'adjustment',
                quantity: -m.quantity,
                unitCost: m.unit_cost,
                reference: label
            });
        }

        debtService.adjustBalance(invoice.supplier_id, -amount, label, invoiceId);

        const today = toIsoDate(new Date());
        AccountingService.insertEntries(AccountingService.getJournalEntry(invoiceId).map((e) => ({
            invoiceId,
            date: today,
            account: e.account_code,
            debit: e.credit,
            credit: e.debit,
            description: label
        })));

        db.prepare(
            `UPDATE purchase_invoices
             SET status = 'Cancelled', cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ?, invoice_number = ?
             WHERE id = ?`
        ).run(reason, cancelledNumber(invoice), invoiceId);

        // After the status change, so this invoice no longer counts below.
        const items = db.prepare(
            `SELECT product_id, SUM(total_price) AS total FROM purchase_invoice_items
             WHERE invoice_id = ? AND product_id IS NOT NULL GROUP BY product_id`
        ).all(invoiceId);
        for (const item of items) refreshProduct(item.product_id, item.total);

        return { success: true, invoiceId };
    })();
}

// (number, supplier) is UNIQUE, so the cancelled invoice must give its number
// back or the correct invoice could never be entered under it.
function cancelledNumber(invoice) {
    const isTaken = db.prepare('SELECT 1 FROM purchase_invoices WHERE invoice_number = ? AND supplier_id = ?');
    let number = `${invoice.invoice_number} (ملغاة)`;
    for (let n = 2; isTaken.get(number, invoice.supplier_id); n++) {
        number = `${invoice.invoice_number} (ملغاة ${n})`;
    }
    return number;
}

// Puts a product's cost and purchase history back to what its remaining
// approved invoices say.
function refreshProduct(productId, cancelledTotal) {
    const purchases = `FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.invoice_id
                       WHERE pii.product_id = ? AND pi.status = 'Approved'`;
    const last = db.prepare(`SELECT pii.unit_price ${purchases} ORDER BY pi.approved_at DESC, pi.id DESC, pii.id DESC LIMIT 1`)
        .get(productId);
    const { totalQty, avgCost } = stockService.getStockWithCost(productId);
    const { average_cost: savedCost } = db.prepare('SELECT average_cost FROM products WHERE id = ?').get(productId);
    db.stmts.updateProductCost.run(
        last?.unit_price ?? null,
        last ? (totalQty > 0 ? avgCost : savedCost) : null,
        productId
    );

    db.prepare(
        `UPDATE product_analytics
         SET total_purchased = total_purchased - ?,
             last_purchase_date = (SELECT MAX(pi.invoice_date) ${purchases}),
             updated_at = CURRENT_TIMESTAMP
         WHERE product_id = ?`
    ).run(cancelledTotal, productId, productId);
}

// Other invoices that look like the same paper under another number: same
// supplier, date and total. A misread number gets past the duplicate check.
function findSimilarInvoices(invoice) {
    if (!invoice?.supplier_id || !(invoice.invoice_amount > 0)) return [];
    return db.prepare(
        `SELECT id, invoice_number, status FROM purchase_invoices
         WHERE supplier_id = ? AND invoice_date = ? AND ABS(invoice_amount - ?) < 0.01
           AND id != ? AND status != 'Cancelled'
         ORDER BY id`
    ).all(invoice.supplier_id, invoice.invoice_date, invoice.invoice_amount, invoice.id);
}

module.exports = { previewCancellation, cancelInvoice, findSimilarInvoices };
