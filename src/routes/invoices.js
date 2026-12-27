// routes/invoices.js
const express = require('express');
const router = express.Router();
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');
const invoiceProcessor = require('../services/invoiceProcessor');
const invoiceCancellation = require('../services/invoiceCancellation');
const aiExtractionService = require('../services/aiExtractionService');
const db = require('../config/database');
const { UPLOADS_DIR } = require('../config/paths');

// ── Shared upload config — the photo-attachment routes below and the AI
// extraction route further down both write into the same uploads dir.
// filename() can't always rely on req.params.id (the extract route creates
// the invoice *after* the upload, so there's no id yet at upload time) —
// falls back to 'new' in that case; the disk filename is just a label, the
// real invoice_id link lives in the invoice_attachments row.
const uploadsDir = path.join(UPLOADS_DIR, 'invoice-attachments');
fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const safeName = file.originalname.replace(/[^a-zA-Z0-9.؀-ۿ_-]/g, '_');
        // Random part: two photos of one upload can share a name and a millisecond.
        const unique = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        cb(null, `${req.params.id || 'new'}-${unique}-${safeName}`);
    }
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

// Photos sent to the AI. Replicate's limit for this model is 7MB per image.
const MAX_EXTRACT_PHOTOS = 3;
const MAX_EXTRACT_PHOTO_MB = 7;
const extractUpload = multer({
    storage,
    limits: { fileSize: MAX_EXTRACT_PHOTO_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) cb(null, true);
        else cb(new Error('الملف يجب أن يكون صورة'));
    }
}).array('invoice', MAX_EXTRACT_PHOTOS);

// Runs the upload and answers with a readable message if it's rejected
// (multer has already removed the files it saved in that case).
function receiveExtractPhotos(req, res, next) {
    extractUpload(req, res, (err) => {
        if (!err) return next();
        const messages = {
            LIMIT_UNEXPECTED_FILE: `يمكن رفع ${MAX_EXTRACT_PHOTOS} صور كحد أقصى لكل فاتورة`,
            LIMIT_FILE_SIZE: `حجم الصورة يجب ألا يتجاوز ${MAX_EXTRACT_PHOTO_MB} ميغابايت`
        };
        res.status(400).json({ error: messages[err.code] || err.message });
    });
}

// POST /api/invoices/manual — for a supplier's handwritten invoice, where
// there's no OCR JSON to paste. See invoiceProcessor.createManualInvoice.
router.post('/manual', (req, res) => {
    try {
        const result = invoiceProcessor.createManualInvoice(req.body);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// POST /api/invoices/extract — upload 1–3 photos (the pages of one
// invoice), an AI model (Replicate/Gemini) extracts the data, then it's
// handed to the exact same processOcrResult() the JSON route uses — lands at
// Pending Review like any other import. The photos are kept as attachments.
router.post('/extract', receiveExtractPhotos, async (req, res) => {
    const files = req.files || [];
    try {
        if (!files.length) {
            return res.status(400).json({ error: 'صورة الفاتورة مطلوبة' });
        }

        const ocrJson = await aiExtractionService.extractInvoiceData(
            files.map((file) => ({ buffer: fs.readFileSync(file.path), mimeType: file.mimetype }))
        );

        // One transaction: never an invoice without its photos.
        const result = db.transaction(() => {
            const created = invoiceProcessor.processOcrResult(ocrJson);
            for (const file of files) {
                db.stmts.insertInvoiceAttachment.run(
                    created.invoiceId,
                    `invoice-attachments/${file.filename}`,
                    file.originalname
                );
            }
            return created;
        })();

        res.json(result);
    } catch (err) {
        // Nothing was saved, so nothing points at these files.
        for (const file of files) fs.rmSync(file.path, { force: true });
        res.status(400).json({ error: err.message });
    }
});

// POST /api/invoices/:id/attachments — attach one or more photos.
router.post('/:id/attachments', upload.array('photos', 10), (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const invoice = db.prepare('SELECT id FROM purchase_invoices WHERE id = ?').get(invoiceId);
        if (!invoice) {
            return res.status(404).json({ error: 'الفاتورة غير موجودة' });
        }
        for (const file of req.files || []) {
            db.stmts.insertInvoiceAttachment.run(
                invoiceId,
                `invoice-attachments/${file.filename}`,
                file.originalname
            );
        }
        res.json(db.stmts.getInvoiceAttachments.all(invoiceId));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// DELETE /api/invoices/:id/attachments/:attachmentId — no status restriction,
// attachments are reference photos only, zero business-logic impact.
router.delete('/:id/attachments/:attachmentId', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const attachmentId = parseInt(req.params.attachmentId);
        const attachment = db.stmts.getInvoiceAttachmentById.get(attachmentId);
        if (!attachment || attachment.invoice_id !== invoiceId) {
            return res.status(404).json({ error: 'الصورة غير موجودة' });
        }

        try {
            fs.unlinkSync(path.join(UPLOADS_DIR, attachment.file_path));
        } catch {
            // The DB row is the source of truth — a file already missing on
            // disk shouldn't block removing the record.
        }

        db.stmts.deleteInvoiceAttachment.run(attachmentId);
        res.json(db.stmts.getInvoiceAttachments.all(invoiceId));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// POST /api/invoices/ocr
router.post('/ocr', (req, res) => {
    try {
        const ocrJson = req.body;
        const result = invoiceProcessor.processOcrResult(ocrJson);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/invoices/:id/approve — the one posting step. Requires every
// item to already carry a real product_id; no decisions body anymore,
// matching now happens beforehand via the item-editing routes below.
router.post('/:id/approve', (req, res) => {
    try {
        const result = invoiceProcessor.approveInvoice(parseInt(req.params.id));
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// GET /api/invoices/:id/cancel-preview — what cancelling would change.
router.get('/:id/cancel-preview', (req, res) => {
    try {
        res.json(invoiceCancellation.previewCancellation(parseInt(req.params.id)));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// POST /api/invoices/:id/cancel — body { reason }. Approved only; reverses
// stock, debt and accounting with opposite entries.
router.post('/:id/cancel', (req, res) => {
    try {
        res.json(invoiceCancellation.cancelInvoice(parseInt(req.params.id), req.body?.reason));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// PATCH /api/invoices/:id/header — correct number, date and/or supplier.
// Pending Review only.
router.patch('/:id/header', (req, res) => {
    try {
        res.json(invoiceProcessor.updateInvoiceHeader(parseInt(req.params.id), req.body));
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// PATCH /api/invoices/:id/items/:itemId — correct name/quantity/unit/price
// and/or resolve the product match. Pending Review only.
router.patch('/:id/items/:itemId', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const itemId = parseInt(req.params.itemId);
        const item = invoiceProcessor.updateInvoiceItem(invoiceId, itemId, req.body);
        res.json(item);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// POST /api/invoices/:id/items — add a missing line. Pending Review only.
router.post('/:id/items', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const item = invoiceProcessor.addInvoiceItem(invoiceId, req.body);
        res.json(item);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// DELETE /api/invoices/:id/items/:itemId — remove an incorrect line.
// Pending Review only; rejects deleting the last remaining item.
// DELETE /api/invoices/:id — deletes the whole invoice (header, items,
// attachments). Pending Review only — see invoiceProcessor.deleteInvoice.
router.delete('/:id', (req, res) => {
    try {
        const result = invoiceProcessor.deleteInvoice(parseInt(req.params.id));
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.delete('/:id/items/:itemId', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const itemId = parseInt(req.params.itemId);
        const result = invoiceProcessor.deleteInvoiceItem(invoiceId, itemId);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// PATCH /api/invoices/:id/notes — the one field still editable after
// approval (see business-rules.md).
router.patch('/:id/notes', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const result = invoiceProcessor.updateInvoiceNotes(invoiceId, req.body.notes);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// PATCH /api/invoices/:id/supplier — picks the real supplier for a scanned
// invoice (these always land with no supplier set — see processOcrResult).
// Pending Review only, same as the other item/notes edits above.
router.patch('/:id/supplier', (req, res) => {
    try {
        const invoiceId = parseInt(req.params.id);
        const result = invoiceProcessor.updateInvoiceSupplier(invoiceId, req.body.supplierId);
        res.json(result);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// GET /api/invoices/approved
router.get('/approved', (req, res) => {
    try {
        const limit = parseInt(req.query.limit) || 20;
        const offset = parseInt(req.query.offset) || 0;
        const QUERIES = require('../models/queries');
        const invoices = db.prepare(QUERIES.invoices.getApproved).all(limit, offset);
        res.json(invoices);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/invoices/pending
router.get('/pending', (req, res) => {
    try {
        const invoices = db.stmts.getPendingInvoices.all();
        res.json(invoices);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/invoices/:id/review
router.get('/:id/review', (req, res) => {
    try {
        const invoice = db.prepare(
            `SELECT pi.*, s.id as supplier_id, s.name as supplier_name, s.current_balance
             FROM purchase_invoices pi
             LEFT JOIN suppliers s ON pi.supplier_id = s.id
             WHERE pi.id = ?`
        ).get(req.params.id);

        const items = db.stmts.getReviewData.all(req.params.id);
        const attachments = db.stmts.getInvoiceAttachments.all(req.params.id);

        const similarInvoices = invoiceCancellation.findSimilarInvoices(invoice);

        res.json({ invoice, items, attachments, similarInvoices });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;