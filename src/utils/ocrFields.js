// utils/ocrFields.js
/**
 * Helpers for non-numeric fields that come from AI extraction (numbers go
 * through parseNumber). The model returns null for anything it can't read,
 * and occasionally a number where text is expected.
 */

// Stands in for a line whose name couldn't be read. Never matched to a
// product and never learned as an alias — see invoiceProcessor.
const UNREADABLE_ITEM_NAME = 'صنف غير مقروء';

// Trimmed text, or null when there is nothing usable.
function cleanText(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    return String(value).trim() || null;
}

function toIsoDate(date) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * DD/MM/YYYY (also with - or . and 2-digit years) or YYYY-MM-DD, with Latin
 * or Arabic digits → YYYY-MM-DD. Returns null if it isn't a real date.
 */
function parseInvoiceDate(value) {
    const text = cleanText(value)?.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    if (!text) return null;

    let year, month, day;
    let match = text.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/);
    if (match) {
        [year, month, day] = match.slice(1).map(Number);
    } else {
        match = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/);
        if (!match) return null;
        [day, month, year] = match.slice(1).map(Number);
        if (year < 100) year += 2000;
    }

    const date = new Date(year, month - 1, day);
    const isReal = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
    return isReal ? toIsoDate(date) : null;
}

module.exports = { UNREADABLE_ITEM_NAME, cleanText, toIsoDate, parseInvoiceDate };
