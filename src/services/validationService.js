// services/validationService.js
const db = require('../config/database');
const { parseNumber } = require('../utils/parseNumber');
const { cleanText, parseInvoiceDate } = require('../utils/ocrFields');

const validateInvoice = (json) => {
    const errors = [];
    const warnings = [];

    // `code` marks a value the import had to fill in itself, so the review
    // page and approveInvoice can tell it apart from one read off the paper.
    if (!cleanText(json.invoice_number)) {
        errors.push({ field: 'invoice_number', code: 'NUMBER_MISSING', message: 'رقم الفاتورة غير موجود في الصورة — تم وضع رقم مؤقت' });
    }

    if (!cleanText(json.supplier?.name)) {
        errors.push({ field: 'supplier.name', code: 'SUPPLIER_MISSING', message: 'اسم المورد غير موجود في الصورة — اختر المورد' });
    }

    if (!parseInvoiceDate(json.invoice_date)) {
        const raw = cleanText(json.invoice_date);
        errors.push({
            field: 'invoice_date',
            code: 'DATE_MISSING',
            message: raw
                ? `تاريخ الفاتورة غير واضح ("${raw}") — أدخل التاريخ الصحيح`
                : 'تاريخ الفاتورة غير موجود في الصورة — أدخل التاريخ الصحيح'
        });
    }

    if (!json.items?.length) {
        errors.push({ field: 'items', message: 'لم يتم العثور على أي صنف في الفاتورة' });
    } else {
        json.items.forEach((item, index) => {
            if (!cleanText(item.product_name)) {
                errors.push({ field: `items[${index}].product_name`, message: `السطر ${index + 1}: اسم الصنف غير مقروء` });
            }
            if (!(parseNumber(item.quantity) > 0)) {
                errors.push({ field: `items[${index}].quantity`, message: `السطر ${index + 1}: الكمية غير موجودة أو غير صالحة` });
            }
            if (!(parseNumber(item.unit_price) > 0)) {
                errors.push({ field: `items[${index}].unit_price`, message: `السطر ${index + 1}: السعر غير موجود أو غير صالح` });
            }

            const expectedTotal = item.quantity * item.unit_price;
            if (item.total_price && Math.abs(item.total_price - expectedTotal) > 0.01) {
                warnings.push({
                    field: `items[${index}].total_price`,
                    message: `Math mismatch. Expected ${expectedTotal}, got ${item.total_price}`
                });
            }
        });
    }

    if (json.previous_balance !== undefined && json.invoice_amount !== undefined && json.new_balance !== undefined) {
        const expected = json.previous_balance + json.invoice_amount - (json.discount || 0);
        if (Math.abs(expected - json.new_balance) > 0.01) {
            warnings.push({ field: 'new_balance', message: `Expected ${expected}, got ${json.new_balance}` });
        }
    }

    return {
        isValid: errors.length === 0,
        status: errors.length === 0 ? 'Approved' : 'Pending Review',
        errors,
        warnings
    };
};

// Same number for the same supplier (the table's UNIQUE rule). Checked by
// supplier id, after matching, so a slightly different spelling of the name
// is still caught. excludeId skips the invoice being edited.
const findDuplicate = (invoiceNumber, supplierId, excludeId = 0) => {
    if (!supplierId) return null;
    return db.stmts.getInvoiceByNumber.get(invoiceNumber, supplierId, excludeId) || null;
};

module.exports = { validateInvoice, findDuplicate };
