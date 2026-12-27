// Photo upload → AI → saved invoice, through the real routes and a real
// (temporary) database. Only Replicate is faked. Run with: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

// Must be set before anything loads config/paths.js.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invoice-test-'));
process.env.APP_DATA_DIR = dataDir;
process.env.REPLICATE_API_TOKEN = 'test';

let aiAnswer; // what the fake model returns
let sentImages; // the images it received
let usedModel;
let replicateError; // when set, the call fails with it
const replicatePath = require.resolve('replicate');
require.cache[replicatePath] = {
    id: replicatePath,
    filename: replicatePath,
    loaded: true,
    exports: class {
        async run(model, { input }) {
            usedModel = model;
            sentImages = input.images;
            if (replicateError) throw replicateError;
            return typeof aiAnswer === 'string' ? aiAnswer : JSON.stringify(aiAnswer);
        }
    }
};

const express = require('express');
const db = require('../src/config/database');
const { toIsoDate } = require('../src/utils/ocrFields');
const uploadsDir = path.join(dataDir, 'data/uploads/invoice-attachments');

let server, base, supplierId, productId;

before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/invoices', require('../src/routes/invoices'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/invoices`;
    supplierId = db.prepare("INSERT INTO suppliers (name) VALUES ('مورد الاختبار')").run().lastInsertRowid;
    productId = db.prepare("INSERT INTO products (name, unit) VALUES ('زيت الزيتون', 'piece')").run().lastInsertRowid;
});

beforeEach(() => { sentImages = null; replicateError = null; delete process.env.REPLICATE_MODEL; });

after(() => {
    server.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

let counter = 0;
function invoice(overrides = {}) {
    return {
        invoice_number: `N-${++counter}`,
        invoice_date: '15/06/2026',
        supplier: { name: 'مورد الاختبار' },
        items: [{ line_number: 1, product_name: 'زيت الزيتون', quantity: 2, unit_price: 100, total_price: 200 }],
        ...overrides
    };
}

async function upload(answer, photos = 1, { type = 'image/jpeg', size = 10 } = {}) {
    aiAnswer = answer;
    const form = new FormData();
    for (let i = 0; i < photos; i++) {
        form.append('invoice', new Blob([Buffer.alloc(size, i + 1)], { type }), 'photo.jpg');
    }
    const res = await fetch(`${base}/extract`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
}

async function call(method, url, body) {
    const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
}

// Scans never choose a supplier; `pick` does what the user does in review.
async function uploadAndReview(answer, photos, pick = true) {
    const { status, body } = await upload(answer, photos);
    assert.equal(status, 200, body.error);
    if (pick) assert.equal((await call('PATCH', `/${body.invoiceId}/supplier`, { supplierId })).status, 200);
    return (await call('GET', `/${body.invoiceId}/review`)).body;
}

const countInvoices = () => db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n;
const countFiles = () => fs.readdirSync(uploadsDir).length;
const codes = (inv) => JSON.parse(inv.validation_errors).map((e) => e.code);

test('complete invoice is saved unchanged and can be approved', async () => {
    const { invoice: inv, items } = await uploadAndReview(invoice({ invoice_number: '1493' }));
    assert.equal(inv.invoice_number, '1493');
    assert.equal(inv.invoice_date, '2026-06-15');
    assert.equal(inv.supplier_id, supplierId);
    assert.equal(inv.validation_errors, '[]');
    assert.equal(items[0].product_id, productId);
    assert.equal((await call('POST', `/${inv.id}/approve`)).status, 200);
});

test('missing or empty number gets a different temporary number each time', async () => {
    const today = toIsoDate(new Date()).replace(/-/g, '');
    const first = await uploadAndReview(invoice({ invoice_number: null }));
    const second = await uploadAndReview(invoice({ invoice_number: ' ' }));
    assert.equal(first.invoice.invoice_number, `بدون-رقم-${today}-1`);
    assert.equal(second.invoice.invoice_number, `بدون-رقم-${today}-2`);
    assert.deepEqual(codes(first.invoice), ['NUMBER_MISSING']);
    // Some handwritten invoices have no number at all.
    assert.equal((await call('POST', `/${first.invoice.id}/approve`)).status, 200);
});

test('missing date blocks approval until a date is entered', async () => {
    const { invoice: inv } = await uploadAndReview(invoice({ invoice_date: null }));
    assert.equal(inv.invoice_date, toIsoDate(new Date()));
    assert.deepEqual(codes(inv), ['DATE_MISSING']);

    await call('PATCH', `/${inv.id}/header`, { invoiceNumber: 'D-1' });
    assert.equal((await call('POST', `/${inv.id}/approve`)).status, 400);

    await call('PATCH', `/${inv.id}/header`, { invoiceDate: '2026-05-01' });
    assert.equal((await call('POST', `/${inv.id}/approve`)).status, 200);
    const { invoice: saved } = (await call('GET', `/${inv.id}/review`)).body;
    assert.equal(saved.invoice_date, '2026-05-01');
    assert.equal(saved.invoice_number, 'D-1');
});

test('date formats', async () => {
    for (const [given, expected] of [
        ['15-06-2026', '2026-06-15'], ['5/6/26', '2026-06-05'], ['2026-06-15', '2026-06-15'], ['١٥/٠٦/٢٠٢٦', '2026-06-15']
    ]) {
        const { invoice: inv } = await uploadAndReview(invoice({ invoice_date: given }));
        assert.equal(inv.invoice_date, expected, given);
        assert.deepEqual(codes(inv), []);
    }
    const { invoice: bad } = await uploadAndReview(invoice({ invoice_date: '31/02/2026' }));
    assert.deepEqual(codes(bad), ['DATE_MISSING']);
});

test('missing supplier is left empty, listed, and must be chosen', async () => {
    for (const supplier of [null, { name: null }, { name: '' }]) {
        const { invoice: inv } = await uploadAndReview(invoice({ supplier }), 1, false);
        assert.deepEqual(codes(inv), ['SUPPLIER_MISSING']);
        assert.equal(inv.supplier_id, null);
        const pending = (await call('GET', '/pending')).body;
        assert.ok(pending.some((p) => p.id === inv.id));

        assert.equal((await call('POST', `/${inv.id}/approve`)).status, 400);
        assert.equal((await call('PATCH', `/${inv.id}/header`, { supplierId })).status, 200);
        assert.equal((await call('POST', `/${inv.id}/approve`)).status, 200);
    }
});

test('a number where text is expected is accepted', async () => {
    const { invoice: inv } = await uploadAndReview(invoice({
        invoice_number: 555,
        supplier: { name: 777 },
        items: [{ product_name: 123, quantity: '1,000', unit_price: 5 }]
    }));
    assert.equal(inv.invoice_number, '555');
    assert.equal(inv.ocr_supplier_name, '777');
    assert.equal(inv.invoice_amount, 5000);
});

test('supplier is never guessed or created, and a duplicate is caught when picked', async () => {
    const suppliers = () => db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n;
    const before = suppliers();
    const { invoice: known } = await uploadAndReview(invoice({ invoice_number: 'S-1' }), 1, false);
    assert.equal(known.supplier_id, null);
    assert.equal(known.ocr_supplier_name, 'مورد الاختبار');
    assert.equal((await call('POST', `/${known.id}/approve`)).status, 400);
    assert.equal((await call('PATCH', `/${known.id}/supplier`, { supplierId })).status, 200);

    const { invoice: other } = await uploadAndReview(invoice({ invoice_number: 'S-1', supplier: { name: 'مورد الأختبار' } }), 1, false);
    const picked = await call('PATCH', `/${other.id}/supplier`, { supplierId });
    assert.equal(picked.status, 400);
    assert.match(picked.body.error, /S-1.*موجودة مسبقاً/);
    assert.equal(suppliers(), before);
});

test('invoice whose supplier was deleted can be repaired', async () => {
    const { invoice: inv } = await uploadAndReview(invoice());
    const doomed = db.prepare("INSERT INTO suppliers (name) VALUES ('للحذف')").run().lastInsertRowid;
    await call('PATCH', `/${inv.id}/supplier`, { supplierId: doomed });
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM suppliers WHERE id = ?').run(doomed);
    db.pragma('foreign_keys = ON');

    assert.equal((await call('GET', `/${inv.id}/review`)).body.invoice.supplier_id, null);
    assert.equal((await call('POST', `/${inv.id}/approve`)).status, 400);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { invoiceNumber: 'FIXED' })).status, 200);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { supplierId })).status, 200);
    assert.equal((await call('POST', `/${inv.id}/approve`)).status, 200);
});

test('unreadable product name is never learned as an alias', async () => {
    const items = [{ product_name: null, quantity: 1, unit_price: 50 }];
    const first = await uploadAndReview(invoice({ items }));
    assert.equal(first.items[0].ocr_product_name, 'صنف غير مقروء');
    assert.equal(first.items[0].product_id, null);

    const itemUrl = `/${first.invoice.id}/items/${first.items[0].id}`;
    assert.equal((await call('PATCH', itemUrl, { createNewProduct: { unit: 'piece' } })).status, 400);
    const matched = await call('PATCH', itemUrl, { productId });
    assert.equal(matched.body.ocr_product_name, 'زيت الزيتون');

    const second = await uploadAndReview(invoice({ items }));
    assert.equal(second.items[0].product_id, null);
});

test('real duplicate is refused with a clear message and keeps no files', async () => {
    await uploadAndReview(invoice({ invoice_number: 'DUP' }));
    const invoices = countInvoices();
    const files = countFiles();
    const { status, body } = await upload(invoice({ invoice_number: 'DUP' }), 2);
    assert.equal(status, 400);
    assert.match(body.error, /DUP.*موجودة مسبقاً/);
    assert.equal(countInvoices(), invoices);
    assert.equal(countFiles(), files);
});

test('header edit cannot create a duplicate or touch an approved invoice', async () => {
    await uploadAndReview(invoice({ invoice_number: 'TAKEN' }));
    const { invoice: inv } = await uploadAndReview(invoice());
    assert.equal((await call('PATCH', `/${inv.id}/header`, { invoiceNumber: 'TAKEN' })).status, 400);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { invoiceNumber: '' })).status, 400);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { supplierId: 99999 })).status, 400);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { invoiceNumber: inv.invoice_number })).status, 200);
    await call('POST', `/${inv.id}/approve`);
    assert.equal((await call('PATCH', `/${inv.id}/header`, { invoiceNumber: 'X' })).status, 400);
});

test('1, 2 and 3 photos make one invoice, sent and kept in order', async () => {
    for (const photos of [1, 2, 3]) {
        const invoices = countInvoices();
        const { attachments } = await uploadAndReview(invoice(), photos);
        assert.equal(countInvoices(), invoices + 1);
        assert.equal(attachments.length, photos);
        assert.equal(sentImages.length, photos);
        attachments.forEach((att, i) => {
            const saved = fs.readFileSync(path.join(dataDir, 'data/uploads', att.file_path));
            assert.equal(saved[0], i + 1);
            assert.equal(sentImages[i], `data:image/jpeg;base64,${saved.toString('base64')}`);
        });
    }
});

test('rejected uploads never reach the AI and leave no files', async () => {
    const files = countFiles();
    const rejected = [
        await upload(invoice(), 4),
        await upload(invoice(), 1, { type: 'application/pdf' }),
        await upload(invoice(), 1, { size: 7 * 1024 * 1024 + 1 }),
        await upload(invoice(), 0)
    ];
    for (const { status, body } of rejected) {
        assert.equal(status, 400);
        assert.match(body.error, /[\u0600-\u06FF]/);
    }
    assert.equal(sentImages, null);
    assert.equal(countFiles(), files);
});

test('unusable AI answers save nothing', async () => {
    const invoices = countInvoices();
    const files = countFiles();
    for (const answer of ['not json', 'null', '[]']) {
        assert.equal((await upload(answer)).status, 400);
    }
    assert.equal(countInvoices(), invoices);
    assert.equal(countFiles(), files);
});

test('the AI model can be replaced from .env', async () => {
    await upload(invoice());
    assert.equal(usedModel, 'google/gemini-3-pro');
    process.env.REPLICATE_MODEL = ' google/another-model ';
    await upload(invoice());
    assert.equal(usedModel, 'google/another-model');
});

test('a retired model gives a message that says what to do, and saves nothing', async () => {
    const count = () => db.prepare('SELECT COUNT(*) FROM purchase_invoices').pluck().get();
    const before = count();
    replicateError = Object.assign(new Error('410 Gone'), { response: { status: 410 } });
    const res = await upload(invoice());
    assert.ok(res.status >= 400);
    assert.match(res.body.error, /REPLICATE_MODEL/);
    assert.equal(count(), before);
});
