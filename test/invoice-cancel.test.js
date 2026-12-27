// Cancelling an approved invoice, on a real (temporary) database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-cancel-test-'));
process.env.APP_DATA_DIR = dataDir;

const db = require('../src/config/database');
const processor = require('../src/services/invoiceProcessor');
const debtService = require('../src/services/debtService');
const stockService = require('../src/services/stockService');
const { AccountingService } = require('../src/services/accountingService');
const dashboard = require('../src/services/dashboardAnalyticsService');
const { previewCancellation, cancelInvoice, findSimilarInvoices } = require('../src/services/invoiceCancellation');

let supplierId, oil, rice;

after(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const addProduct = (name) => Number(db.prepare("INSERT INTO products (name, unit) VALUES (?, 'piece')").run(name).lastInsertRowid);
let n = 0;
beforeEach(() => {
    n++;
    supplierId = Number(db.prepare('INSERT INTO suppliers (name) VALUES (?)').run(`مورد ${n}`).lastInsertRowid);
    oil = addProduct(`زيت ${n}`);
    rice = addProduct(`أرز ${n}`);
});

function approved(number, lines, date = '2026-05-18') {
    const { invoiceId } = processor.createManualInvoice({
        supplierId,
        invoiceNumber: number,
        invoiceDate: date,
        items: lines.map(([productId, quantity, unitPrice]) => ({ productId, productName: `p${productId}`, quantity, unitPrice }))
    });
    processor.approveInvoice(invoiceId);
    return invoiceId;
}

// Everything approval changes, as the app shows it.
const snapshot = () => ({
    debt: debtService.getCurrentBalance(supplierId),
    ledger: db.prepare('SELECT SUM(amount) AS v FROM supplier_transactions WHERE supplier_id = ?').get(supplierId).v,
    products: db.prepare(
        `SELECT p.id, p.average_cost, p.last_purchase_price, a.total_purchased, a.last_purchase_date,
                (SELECT SUM(quantity) FROM stock_movements WHERE product_id = p.id) AS stock
         FROM products p LEFT JOIN product_analytics a ON a.product_id = p.id WHERE p.id IN (?, ?)`
    ).all(oil, rice),
    inventory: AccountingService.getAccountBalance('inventory'),
    payable: AccountingService.getAccountBalance('accounts_payable'),
    purchases: dashboard.getKpis('custom', '2026-01-01', '2026-12-31').purchasesThisPeriod.value,
    balanced: AccountingService.verifyBalance().balanced
});
const rowsOf = (id) => ['stock_movements', 'supplier_transactions', 'accounting_transactions']
    .flatMap((t) => db.prepare(`SELECT * FROM ${t} WHERE invoice_id = ? ORDER BY id`).all(id));

test('cancelling a second copy puts every figure back, and keeps the history', () => {
    approved('1', [[oil, 10, 100], [rice, 2.5, 40.4]]);
    const before = snapshot();
    const copy = approved('11', [[oil, 10, 130], [rice, 2.5, 40.4]], '2026-06-01');
    const posted = rowsOf(copy);

    const preview = previewCancellation(copy);
    assert.equal(preview.debtAfter, before.debt);
    assert.equal(preview.productCount, 2);
    assert.deepEqual(preview.debtAdjustments, []);

    cancelInvoice(copy, ' مكررة ');
    assert.deepEqual(snapshot(), before);

    // Nothing posted earlier was changed; one opposite entry was added for each.
    const now = rowsOf(copy);
    assert.equal(now.length, posted.length * 2);
    for (const row of posted) assert.ok(now.some((r) => JSON.stringify(r) === JSON.stringify(row)));
    const saved = db.prepare('SELECT * FROM purchase_invoices WHERE id = ?').get(copy);
    assert.equal(saved.status, 'Cancelled');
    assert.equal(saved.cancel_reason, 'مكررة');
    assert.ok(saved.cancelled_at && saved.approved_at);
});

test('cancelling the only invoice clears the product cost', () => {
    cancelInvoice(approved('1', [[oil, 3, 50]]), 'خطأ');
    const p = db.prepare('SELECT average_cost, last_purchase_price FROM products WHERE id = ?').get(oil);
    assert.deepEqual(p, { average_cost: null, last_purchase_price: null });
    assert.equal(stockService.getCurrentStock(oil), 0);
});

test('only an approved invoice can be cancelled, once, with a reason', () => {
    const id = approved('1', [[oil, 1, 10]]);
    const { invoiceId: pending } = processor.createManualInvoice({
        supplierId, invoiceNumber: '2', invoiceDate: '2026-05-18', items: [{ productId: oil, productName: 'x', quantity: 1, unitPrice: 1 }]
    });
    const before = snapshot();
    assert.throws(() => cancelInvoice(id, '  '), /سبب/);
    assert.throws(() => cancelInvoice(pending, 'x'), /المعتمدة فقط/);
    assert.throws(() => cancelInvoice(999999, 'x'), /غير موجودة/);
    assert.deepEqual(snapshot(), before);

    cancelInvoice(id, 'x');
    const after = snapshot();
    assert.throws(() => cancelInvoice(id, 'x'), /ملغاة مسبقاً/);
    assert.throws(() => processor.approveInvoice(id));
    assert.throws(() => processor.deleteInvoice(id));
    assert.deepEqual(snapshot(), after);
});

test('the number can be used again, even after a second cancellation', () => {
    const lines = [[oil, 1, 10]];
    cancelInvoice(approved('77', lines), 'x');
    cancelInvoice(approved('77', lines), 'x');
    approved('77', lines);
    const numbers = db.prepare('SELECT invoice_number FROM purchase_invoices WHERE supplier_id = ? ORDER BY id').pluck().all(supplierId);
    assert.deepEqual(numbers, ['77 (ملغاة)', '77 (ملغاة 2)', '77']);
});

test('stock that is already gone blocks the cancellation and changes nothing', () => {
    const id = approved('1', [[oil, 10, 5], [rice, 1, 5]]);
    stockService.adjustStock(oil, 4, 'جرد');
    const before = snapshot();
    assert.equal(previewCancellation(id).insufficientStock.length, 1);
    assert.throws(() => cancelInvoice(id, 'x'), /المخزون الحالي أقل/);
    assert.deepEqual(snapshot(), before);
});

test('corrections already made by hand are reported', () => {
    debtService.adjustBalance(supplierId, 500, 'قبل الفاتورة');
    const id = approved('1', [[oil, 10, 5]]);
    const other = approved('2', [[oil, 10, 5]]);
    cancelInvoice(other, 'x'); // another cancellation is not a manual correction
    assert.deepEqual(previewCancellation(id).debtAdjustments, []);
    assert.deepEqual(previewCancellation(id).stockAdjustments, []);

    debtService.adjustBalance(supplierId, -50, 'تصحيح يدوي');
    stockService.adjustStock(oil, 12, 'جرد');
    const preview = previewCancellation(id);
    assert.deepEqual(preview.debtAdjustments.map((a) => a.amount), [-50]);
    assert.equal(preview.stockAdjustments.length, 1);
});

test('an invoice already paid leaves the supplier owing us', () => {
    const id = approved('1', [[oil, 10, 5]]);
    debtService.recordPayment(supplierId, 50);
    cancelInvoice(id, 'x');
    assert.equal(debtService.getCurrentBalance(supplierId), -50);
});

test('same supplier, date and total under another number is reported', () => {
    const get = (id) => db.prepare('SELECT * FROM purchase_invoices WHERE id = ?').get(id);
    const first = approved('1277', [[oil, 10, 5]]);
    const copy = approved('12777', [[oil, 10, 5]]);
    const otherDate = approved('3', [[oil, 10, 5]], '2026-05-19');
    const otherTotal = approved('4', [[oil, 11, 5]]);
    assert.deepEqual(findSimilarInvoices(get(copy)).map((i) => i.id), [first]);
    assert.deepEqual(findSimilarInvoices(get(otherDate)), []);
    assert.deepEqual(findSimilarInvoices(get(otherTotal)), []);
    cancelInvoice(copy, 'x');
    assert.deepEqual(findSimilarInvoices(get(first)), []);
});
