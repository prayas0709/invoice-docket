/**
 * Fixture harness, run from Node.
 *
 * It takes the same text a browser would get from the PDF, runs it through the
 * same parser, matcher and rule engine, and checks the verdict and the deciding
 * rule against fixtures/manifest.json. The scanned fixture is skipped here
 * because its text only exists after OCR; the in-browser check in verify.html
 * covers it end to end.
 *
 *   node tests/fixtures.mjs
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseInvoice } from '../engine/parse.js';
import { reconcileArithmetic } from '../engine/validate.js';
import { matchVendor, matchPurchaseOrder, billedAgainst, findDuplicate } from '../engine/match.js';
import { evaluateRules, decide } from '../engine/rules.js';
import { formatINR } from '../engine/money.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

const vendorsFile = read('data/vendors.json');
const data = {
  vendors: vendorsFile.vendors,
  purchaseOrders: read('data/purchase-orders.json').purchaseOrders,
  postedInvoices: read('data/posted-invoices.json').postedInvoices,
  policy: read('data/policy.json'),
};
const manifest = read('fixtures/manifest.json').fixtures;

export function decideText(text, { ocr = { used: false, confidence: 100 } } = {}) {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const invoice = parseInvoice({ lines, text, headline: lines[0] || '', ocr });
  const arithmetic = reconcileArithmetic(invoice, data.policy);
  const vendorMatch = matchVendor(invoice, data.vendors);
  const vendor = vendorMatch.vendor;
  const poMatch = matchPurchaseOrder(invoice, vendor, {
    purchaseOrders: data.purchaseOrders,
    postedInvoices: data.postedInvoices,
    policy: data.policy,
  });
  const po = poMatch.po;
  const billing = po ? billedAgainst(po.poNumber, data.postedInvoices) : { invoices: [], net: 0, qtyByHsn: {}, count: 0 };
  const duplicate = findDuplicate(invoice, vendor, { postedInvoices: data.postedInvoices, history: [] });
  const ctx = { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, policy: data.policy, ocr, data };
  const rules = evaluateRules(ctx);
  const decision = decide(rules);
  return { invoice, vendor, vendorMatch, po, poMatch, billing, duplicate, arithmetic, rules, decision };
}

function pdfText(file) {
  return execFileSync('pdftotext', ['-layout', path.join(root, 'fixtures', file), '-'], { encoding: 'utf8' });
}

let failures = 0;
console.log('fixture                                  expect            actual            decided by');
console.log('-'.repeat(104));
for (const fixture of manifest) {
  if (fixture.file.includes('scanned')) {
    console.log(`${fixture.file.padEnd(40)} ${fixture.expect.verdict.padEnd(17)} (OCR fixture: checked in the browser)`);
    continue;
  }
  const result = decideText(pdfText(fixture.file));
  const verdictOk = result.decision.verdict === fixture.expect.verdict;
  const ruleOk = (result.decision.primary.finding || result.decision.primary.id) === fixture.expect.rule;
  if (!verdictOk || !ruleOk) failures += 1;
  const mark = verdictOk && ruleOk ? 'ok  ' : 'FAIL';
  console.log(
    `${fixture.file.padEnd(40)} ${`${fixture.expect.verdict}/${fixture.expect.rule}`.padEnd(17)} ${`${result.decision.verdict}/${result.decision.primary.finding || result.decision.primary.id}`.padEnd(17)} ${mark}`,
  );
  if (!verdictOk || !ruleOk) {
    console.log(`   invoice: ${result.invoice.invoiceNumber} · ${result.invoice.vendorName} · net ${result.invoice.net} · tax ${result.invoice.taxTotal} · total ${result.invoice.total}`);
    console.log(`   vendor: ${result.vendor ? result.vendor.id : 'none'} via ${result.vendorMatch.method}`);
    console.log(`   po: ${result.po ? result.po.poNumber : 'none'} via ${result.poMatch.method}`);
    console.log(`   warns/fails: ${result.rules.filter((r) => r.status === 'warn' || r.status === 'fail').map((r) => `${r.id}(${r.status})`).join(', ') || 'none'}`);
    console.log(`   primary message: ${result.decision.primary.message}`);
  }
}

console.log('-'.repeat(104));
console.log(failures ? `${failures} fixture(s) did not land where the manifest says` : 'every text fixture lands where the manifest says');
process.exit(failures ? 1 : 0);
