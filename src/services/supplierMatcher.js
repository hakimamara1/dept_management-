// services/supplierMatcher.js
/**
 * Finds the supplier an extracted name refers to. A wrong match posts debt
 * to the wrong account, so this never guesses:
 *   same name      → use that supplier
 *   similar name   → leave it empty, the user chooses in review
 *   different name → create a new supplier
 */
const db = require('../config/database');
const productMatcher = require('./productMatcher');
const { normalizeLetters } = require('../utils/arabicNormalizer');
const { cleanText } = require('../utils/ocrFields');

const SIMILAR_THRESHOLD = 0.85;

// Say what kind of business it is, not which one. Ignored when looking for
// similar names, so two unrelated "شركة ..." don't look alike.
const GENERIC_WORDS = new Set(['مؤسسه', 'موسسه', 'شركه', 'محل', 'محلات', 'ets', 'sarl', 'eurl', 'spa']);

// Equal keys mean the same name: only spelling variants of the same letters,
// punctuation and spacing are ignored.
const nameKey = (name) => normalizeLetters(name)
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const distinctiveWords = (key) => {
    const words = key.split(' ');
    const distinctive = words.filter((word) => !GENERIC_WORDS.has(word));
    return distinctive.length ? distinctive : words;
};

const isSimilar = (key1, key2) => {
    const words1 = distinctiveWords(key1);
    const words2 = distinctiveWords(key2);
    // One name contains all the words of the other, in any order.
    const [shorter, longer] = words1.length <= words2.length ? [words1, words2] : [words2, words1];
    if (shorter.every((word) => longer.includes(word))) return true;

    const text1 = words1.join(' ');
    const text2 = words2.join(' ');
    const jaro = productMatcher.jaroDistance(text1, text2);
    return productMatcher.jaroWinkler(text1, text2, jaro) >= SIMILAR_THRESHOLD;
};

const findOrCreateSupplier = (supplierData) => {
    const name = cleanText(supplierData.name);
    const key = name && nameKey(name);
    if (!key) {
        return { supplier: null, action: 'missing', confidence: 0 };
    }

    // 1. Same name
    const exact = db.stmts.getSupplierByName.get(name);
    if (exact) {
        return { supplier: exact, action: 'found', confidence: 1.0 };
    }
    const suppliers = db.stmts.getAllSuppliers.all().map((s) => ({ ...s, key: nameKey(s.name) }));
    const same = suppliers.filter((s) => s.key === key);
    if (same.length === 1) {
        return { supplier: db.stmts.getSupplierByName.get(same[0].name), action: 'found', confidence: 1.0 };
    }

    // 2. Similar name (or several with the same one) — not ours to decide
    const candidates = same.length ? same : suppliers.filter((s) => s.key && isSimilar(key, s.key));
    if (candidates.length) {
        return { supplier: null, action: 'unsure', confidence: 0, candidates: candidates.map((s) => s.name) };
    }

    // 3. Create new
    const result = db.stmts.insertSupplier.run(
        name,
        supplierData.phone || null,
        supplierData.email || null,
        supplierData.address || null,
        supplierData.tax_number || null,
        supplierData.commercial_register || null
    );

    const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(result.lastInsertRowid);
    return { supplier, action: 'created', confidence: 1.0 };
};

module.exports = { findOrCreateSupplier };
