/**
 * Unit tests for the parts of the engine that do not need a browser.
 *
 *   node --test tests/
 *
 * The fixture harness in tests/fixtures.mjs covers the eleven invoices end to
 * end; these cover the edges a fixture set cannot conveniently reach: a GSTIN
 * one character off, a tolerance boundary, an OCR letter where a digit should be.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkCharacter, validateGstin, editDistance } from '../engine/gstin.js';
import { parseAmount, formatINR, round2 } from '../engine/money.js';
import { parseDate } from '../engine/dates.js';
import { parseInvoice } from '../engine/parse.js';
import { reconcileArithmetic } from '../engine/validate.js';
import { matchVendor, matchPurchaseOrder, findDuplicate, billedAgainst, poKey } from '../engine/match.js';
import { evaluateRules, decide } from '../engine/rules.js';

const POLICY = {
  priceTolerancePct: 0.02,
  priceToleranceFloor: 500,
  arithmeticTolerance: 1,
  minOcrConfidence: 60,
  duplicateWindowDays: 120,
  taxRateStandard: 0.18,
};

const VENDORS = [
  { id: 'V-1', name: 'Brightline Office Supplies Pvt Ltd', gstin: '29AAACB4412F1Z3', approved: true, approvedOn: '2024-08-19', category: 'Office supplies', paymentTerms: 'Net 30' },
  { id: 'V-2', name: 'Kaveri Logistics LLP', gstin: '29AACCK7788L1ZM', approved: true, approvedOn: '2023-11-02', category: 'Freight', paymentTerms: 'Net 15' },
];

const POS = [
  { poNumber: 'PO-1', vendorId: 'V-1', net: 100000, gross: 118000, taxRate: 0.18, requestedBy: 'Facilities', lines: [{ hsn: '4802', qty: 100, rate: 1000 }] },
  { poNumber: 'PO-2', vendorId: 'V-1', net: 50000, gross: 59000, taxRate: 0.18, requestedBy: 'Facilities', lines: [{ hsn: '9401', qty: 5, rate: 10000 }] },
];

const INVOICE_TEXT = `Brightline Office Supplies Pvt Ltd
GSTIN: 29AAACB4412F1Z3
TAX INVOICE
Invoice No BL/2026/1214
Invoice Date 18 Dec 2026
PO No PO-1
Description HSN/SAC Qty Rate Amount
A4 copier paper, 75 gsm 4802 100 1,000.00 1,00,000.00
Taxable Value 1,00,000.00
CGST @ 9% 9,000.00
SGST @ 9% 9,000.00
Total 1,18,000.00`;

const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

function decideOn(text, { ocr = { used: false, confidence: 100 }, posted = [], history = [], pos = POS } = {}) {
  const invoice = parseInvoice({ lines: lines(text), text, headline: lines(text)[0], ocr });
  const arithmetic = reconcileArithmetic(invoice, POLICY);
  const vendorMatch = matchVendor(invoice, VENDORS);
  const vendor = vendorMatch.vendor;
  const poMatch = matchPurchaseOrder(invoice, vendor, { purchaseOrders: pos, postedInvoices: posted, policy: POLICY });
  const po = poMatch.po;
  const billing = po ? billedAgainst(po.poNumber, posted) : { invoices: [], net: 0, qtyByHsn: {}, count: 0 };
  const duplicate = findDuplicate(invoice, vendor, { postedInvoices: posted, history });
  const ctx = { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, policy: POLICY, ocr, data: { postedInvoices: posted } };
  const rules = evaluateRules(ctx);
  return { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, rules, decision: decide(rules) };
}

/* ------------------------------------------------------------------ gstin -- */

test('GSTIN check character accepts a number that is correct', () => {
  assert.equal(validateGstin('29AAACB4412F1Z3').ok, true);
});

test('GSTIN check character rejects a single wrong character', () => {
  const result = validateGstin('29AAACB4412F1Z4');
  assert.equal(result.ok, false);
  assert.match(result.reason, /check character/);
});

test('GSTIN rejects a value of the wrong length or shape', () => {
  assert.match(validateGstin('29AAACB4412F1Z').reason, /15/);
  assert.match(validateGstin('29AAACB4412F1Z3X').reason, /15/);
  assert.match(validateGstin('XXAAACB4412F1Z3').reason, /pattern/);
});

test('check character is stable for a known base', () => {
  assert.equal(checkCharacter('29AAACB4412F1Z'), '3');
});

test('edit distance finds the one-character slip OCR makes', () => {
  assert.equal(editDistance('29AAACB4412F1Z3', '29AAACB4412F1Z8'), 1);
  assert.equal(editDistance('29AAACB4412F1Z3', '29AAACB4412F1Z3'), 0);
});

/* ------------------------------------------------------------------ money -- */

test('amounts parse with Indian grouping and a currency symbol', () => {
  assert.equal(parseAmount('₹1,24,000.00'), 124000);
  assert.equal(parseAmount('2,83,200.00'), 283200);
  assert.equal(parseAmount('1,000'), 1000);
  assert.equal(parseAmount('(1,200.00)'), -1200);
});

test('a digit read as a letter is repaired, but words are not turned into numbers', () => {
  assert.equal(parseAmount('2,4O,000.00'), 240000);
  assert.equal(parseAmount('l,200.00'), 1200);
  assert.equal(parseAmount('Total'), null);
  assert.equal(parseAmount('29 Dec 2026'), null);
});

test('money formats the way the invoice does', () => {
  assert.equal(formatINR(124000), '₹1,24,000.00');
  assert.equal(formatINR(283200.5), '₹2,83,200.50');
  assert.equal(round2(0.1 + 0.2), 0.3);
});

/* ------------------------------------------------------------------ dates -- */

test('invoice dates parse in the formats suppliers actually use', () => {
  assert.equal(parseDate('18 Dec 2026'), '2026-12-18');
  assert.equal(parseDate('18/12/2026'), '2026-12-18');
  assert.equal(parseDate('2026-12-18'), '2026-12-18');
  assert.equal(parseDate('Dec 18, 2026'), '2026-12-18');
  assert.equal(parseDate('31 Feb 2026'), null);
});

/* ------------------------------------------------------------------ parse -- */

test('the parser reads every field on a clean invoice', () => {
  const invoice = parseInvoice({ lines: lines(INVOICE_TEXT), text: INVOICE_TEXT, headline: lines(INVOICE_TEXT)[0], ocr: { used: false, confidence: 100 } });
  assert.equal(invoice.vendorName, 'Brightline Office Supplies Pvt Ltd');
  assert.equal(invoice.vendorGstin, '29AAACB4412F1Z3');
  assert.equal(invoice.invoiceNumber, 'BL/2026/1214');
  assert.equal(invoice.invoiceDate, '2026-12-18');
  assert.equal(invoice.poRef, 'PO-1');
  assert.equal(invoice.net, 100000);
  assert.equal(invoice.taxTotal, 18000);
  assert.equal(invoice.total, 118000);
  assert.equal(invoice.lineItems.length, 1);
  assert.equal(invoice.docType, 'invoice');
});

test('a tax-inclusive invoice has its taxable value derived, not guessed', () => {
  const text = `Kaveri Logistics LLP
GSTIN: 29AACCK7788L1ZM
TAX INVOICE
Bill No. KAV/2026/2212
Bill Date 17 Dec 2026
PO Reference PO-1
Freight and handling 9965 1 1,18,000.00 1,18,000.00
Total (incl. GST) 1,18,000.00
All rates and amounts include GST @ 18%.`;
  const invoice = parseInvoice({ lines: lines(text), text, headline: lines(text)[0], ocr: { used: false, confidence: 100 } });
  assert.equal(invoice.taxBundled, true);
  assert.equal(invoice.net, 100000);
  assert.equal(invoice.total, 118000);
  assert.equal(invoice.invoiceNumber, 'KAV/2026/2212');
});

test('a delivery challan is not read as an invoice', () => {
  const text = `Brightline Office Supplies Pvt Ltd
DELIVERY CHALLAN
Challan No DC/2026/0771
Date 18 Dec 2026
This is a delivery challan, not a tax invoice.`;
  const invoice = parseInvoice({ lines: lines(text), text, headline: lines(text)[0], ocr: { used: false, confidence: 100 } });
  assert.equal(invoice.docType, 'challan');
  assert.equal(invoice.total, null);
});

test('arithmetic that does not reconcile is caught with the difference', () => {
  const text = INVOICE_TEXT.replace('Total 1,18,000.00', 'Total 1,28,000.00');
  const invoice = parseInvoice({ lines: lines(text), text, headline: lines(text)[0], ocr: { used: false, confidence: 100 } });
  const arithmetic = reconcileArithmetic(invoice, POLICY);
  assert.equal(arithmetic.ok, false);
  const totalCheck = arithmetic.checks.find((check) => check.id === 'total');
  assert.equal(totalCheck.delta, 10000);
});

/* ------------------------------------------------------------------ match -- */

test('the vendor is found by GSTIN even when the name is printed oddly', () => {
  const text = INVOICE_TEXT.replace('Brightline Office Supplies Pvt Ltd', 'BRIGHTLINE OFFICE SUPPLIES');
  const result = decideOn(text);
  assert.equal(result.vendor.id, 'V-1');
  assert.match(result.vendorMatch.method, /GSTIN/);
});

test('PO references compare with OCR confusions repaired', () => {
  assert.equal(poKey('P0-2026-0148'), poKey('PO-2026-0148'));
});

test('a missing PO is inferred only when exactly one open PO fits', () => {
  const noPo = INVOICE_TEXT.replace('PO No PO-1\n', '');
  const result = decideOn(noPo);
  assert.equal(result.po.poNumber, 'PO-1');
  assert.equal(result.poMatch.matchType, 'inferred');
});

test('an ambiguous inference is refused rather than guessed', () => {
  const text = `Brightline Office Supplies Pvt Ltd
GSTIN: 29AAACB4412F1Z3
TAX INVOICE
Invoice No BL/2026/9001
Invoice Date 18 Dec 2026
Taxable Value 1,18,000.00
Total 1,18,000.00`;
  // Two open POs for the same vendor, same value: either could be the one.
  const twins = [POS[0], { ...POS[1], poNumber: 'PO-3', net: 100000, gross: 118000, lines: [{ hsn: '4821', qty: 100, rate: 1000 }] }];
  const result = decideOn(text, { pos: twins });
  assert.equal(result.po, null);
  assert.equal(result.poMatch.matchType, 'ambiguous');
  assert.equal(result.decision.verdict, 'REVIEW');
  assert.equal(result.decision.primary.finding, 'NO_PO_FOUND');
});

test('an invoice with no PO reference and no fitting PO is not forced onto one', () => {
  const text = `Brightline Office Supplies Pvt Ltd
GSTIN: 29AAACB4412F1Z3
TAX INVOICE
Invoice No BL/2026/9002
Invoice Date 18 Dec 2026
Taxable Value 4,00,000.00
Total 4,72,000.00`;
  const result = decideOn(text);
  assert.equal(result.po, null);
  assert.equal(result.poMatch.matchType, 'none');
});

test('a duplicate is found by invoice number, whatever the filename', () => {
  const posted = [{ invoiceNumber: 'BL/2026/1214', vendorId: 'V-1', vendorName: 'Brightline Office Supplies Pvt Ltd', poNumber: 'PO-1', net: 100000, total: 118000, postedOn: '2026-12-15', journal: 'AP-1', lines: [] }];
  const result = decideOn(INVOICE_TEXT, { posted });
  assert.equal(result.duplicate.found, true);
  assert.equal(result.decision.verdict, 'REJECT');
  assert.equal(result.decision.primary.finding, 'DUPLICATE_INVOICE');
});

/* ------------------------------------------------------------------ rules -- */

test('a clean invoice is approved and the PO match carries the decision', () => {
  const result = decideOn(INVOICE_TEXT);
  assert.equal(result.decision.verdict, 'APPROVE');
  assert.equal(result.decision.primary.finding, 'MATCH_EXACT');
  assert.equal(result.rules.filter((rule) => rule.status === 'fail').length, 0);
});

test('a vendor off the master is rejected even when everything else is right', () => {
  const text = INVOICE_TEXT
    .replace('Brightline Office Supplies Pvt Ltd', 'Aurora Facility Services Pvt Ltd')
    .replace('GSTIN: 29AAACB4412F1Z3', 'GSTIN: 29AAGCA3344Q1Z6');
  const result = decideOn(text);
  assert.equal(result.decision.verdict, 'REJECT');
  assert.equal(result.decision.primary.finding, 'VENDOR_NOT_APPROVED');
});

test('a rate exactly at the tolerance passes, a rupee past it does not', () => {
  const atTolerance = INVOICE_TEXT.replace('100 1,000.00 1,00,000.00', '100 1,020.00 1,02,000.00');
  const overTolerance = INVOICE_TEXT.replace('100 1,000.00 1,00,000.00', '100 1,021.00 1,02,100.00');
  const a = decideOn(atTolerance);
  const b = decideOn(overTolerance);
  assert.equal(a.rules.find((rule) => rule.id === 'PRICE_TOLERANCE').status, 'pass');
  assert.equal(b.rules.find((rule) => rule.id === 'PRICE_TOLERANCE').status, 'warn');
});

test('a low OCR confidence sends the invoice to a person', () => {
  const result = decideOn(INVOICE_TEXT, { ocr: { used: true, confidence: 42 } });
  assert.equal(result.rules.find((rule) => rule.id === 'EXTRACTION_CONFIDENCE').status, 'warn');
  assert.equal(result.decision.verdict, 'REVIEW');
});

test('a blocking failure outranks an attention warning', () => {
  const text = INVOICE_TEXT.replace('PO No PO-1', 'PO No PO-999');
  const result = decideOn(text);
  assert.equal(result.rules.find((rule) => rule.id === 'PO_MATCH').status, 'warn');
  assert.equal(result.decision.verdict, 'REVIEW');
  const duplicated = decideOn(text, {
    posted: [{ invoiceNumber: 'BL/2026/1214', vendorId: 'V-1', vendorName: 'Brightline Office Supplies Pvt Ltd', net: 100000, total: 118000, postedOn: '2026-12-15', journal: 'AP-1', lines: [] }],
  });
  assert.equal(duplicated.decision.verdict, 'REJECT');
  assert.equal(duplicated.decision.primary.finding, 'DUPLICATE_INVOICE');
});

test('rules that cannot run are reported as not applicable, never as a pass', () => {
  const text = `Aurora Facility Services Pvt Ltd
GSTIN: 29AAGCA3344Q1Z6
TAX INVOICE
Invoice No AF/1
Invoice Date 12 Dec 2026
Total 1,000.00`;
  const result = decideOn(text);
  const gstinMatch = result.rules.find((rule) => rule.id === 'GSTIN_MATCH');
  assert.equal(gstinMatch.status, 'na');
});
