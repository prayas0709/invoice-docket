/**
 * Shared harness for the Node tests: runs the real engine over real fixture
 * text, and shapes the result like the record the browser pipeline produces.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseInvoice } from '../engine/parse.js';
import { reconcileArithmetic } from '../engine/validate.js';
import { matchVendor, matchPurchaseOrder, billedAgainst, findDuplicate } from '../engine/match.js';
import { evaluateRules, decide, nextAction } from '../engine/rules.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

export const data = {
  vendors: read('data/vendors.json').vendors,
  purchaseOrders: read('data/purchase-orders.json').purchaseOrders,
  postedInvoices: read('data/posted-invoices.json').postedInvoices,
  policy: read('data/policy.json'),
};

export const manifest = read('fixtures/manifest.json').fixtures;

export function pdfText(file) {
  return execFileSync('pdftotext', ['-layout', path.join(root, 'fixtures', file), '-'], { encoding: 'utf8' });
}

export function decideText(text, { ocr = { used: false, confidence: 100 }, posted = data.postedInvoices, pos = data.purchaseOrders } = {}) {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const invoice = parseInvoice({ lines, text, headline: lines[0] || '', ocr });
  const arithmetic = reconcileArithmetic(invoice, data.policy);
  const vendorMatch = matchVendor(invoice, data.vendors);
  const vendor = vendorMatch.vendor;
  const poMatch = matchPurchaseOrder(invoice, vendor, { purchaseOrders: pos, postedInvoices: posted, policy: data.policy });
  const po = poMatch.po;
  const billing = po ? billedAgainst(po.poNumber, posted) : { invoices: [], net: 0, qtyByHsn: {}, count: 0 };
  const duplicate = findDuplicate(invoice, vendor, { postedInvoices: posted });
  const ctx = { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, policy: data.policy, ocr, data: { postedInvoices: posted } };
  const rules = evaluateRules(ctx);
  const decision = decide(rules);
  return { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, rules, decision, ctx };
}

/** Shape a harness result like the run record the pipeline returns. */
export function asRun(result, overrides = {}) {
  const tally = result.rules.reduce((acc, rule) => {
    acc[rule.status] = (acc[rule.status] || 0) + 1;
    return acc;
  }, { pass: 0, warn: 0, fail: 0, na: 0 });
  const keyFields = ['vendorName', 'vendorGstin', 'invoiceNumber', 'invoiceDate', 'poRef', 'net', 'total'];
  return {
    id: 'run-test',
    at: '2026-12-29T00:00:00.000Z',
    fileName: 'fixture.pdf',
    pageCount: 1,
    ocrUsed: false,
    ocrConfidence: 100,
    ...result,
    tally,
    verdict: result.decision.verdict,
    primaryRule: result.decision.primary.finding || result.decision.primary.id,
    primaryRuleTitle: result.decision.primary.title,
    primaryMessage: result.decision.primary.message,
    supporting: result.decision.supporting,
    nextAction: nextAction(result.decision, result.ctx),
    fieldCount: keyFields.filter((key) => result.invoice.fields[key]).length,
    keyFieldCount: keyFields.length,
    poMatch: { method: result.poMatch.method, matchType: result.poMatch.matchType, considered: result.poMatch.considered, candidates: result.poMatch.candidates.length },
    ...overrides,
  };
}
