/**
 * The process itself: six stages, each one measured, each one visible.
 *
 *   read -> extract -> check the paperwork -> match vendor and PO -> apply the
 *   policy -> decide
 *
 * Stages 1-2 are about the document, 3-4 are about the world it has to agree
 * with, 5-6 are the decision. Nothing is inferred in the UI: the numbers the
 * run view shows are the numbers this function computed.
 */

import { extractDocument } from './extract.js';
import { parseInvoice } from './parse.js';
import { reconcileArithmetic } from './validate.js';
import { billedAgainst, findDuplicate, matchPurchaseOrder, matchVendor } from './match.js';
import { evaluateRules, decide, nextAction } from './rules.js';
import { formatINR, round2 } from './money.js';

export const STAGES = [
  { id: 'read', title: 'Read the document', hint: 'text layer, or OCR if there is none' },
  { id: 'extract', title: 'Extract the fields', hint: 'label patterns, with the line each value came from' },
  { id: 'paperwork', title: 'Check the paperwork', hint: 'GSTIN, required fields, arithmetic' },
  { id: 'match', title: 'Match vendor and PO', hint: 'vendor master, open POs, what is already billed' },
  { id: 'rules', title: 'Apply the policy', hint: 'fourteen rules, each one pass, warn, fail or not applicable' },
  { id: 'decide', title: 'Decide', hint: 'one verdict, and the rule that decided it' },
];

/** The fields the process cannot do without; counted the same way everywhere. */
const KEY_FIELDS = ['vendorName', 'vendorGstin', 'invoiceNumber', 'invoiceDate', 'poRef', 'net', 'total'];

const summariseFields = (invoice) => KEY_FIELDS.filter((key) => invoice.fields[key]).length;

export async function runPipeline({ file, bytes, data, fixture = null, emit = () => {} }) {
  const startedAt = performance.now();
  const stages = [];
  let mark = startedAt;

  const stage = (id, summary, facts = [], bullets = []) => {
    const now = performance.now();
    const record = {
      id,
      title: STAGES.find((entry) => entry.id === id).title,
      ms: Math.round((now - mark) * 10) / 10,
      summary,
      facts,
      bullets,
    };
    mark = now;
    stages.push(record);
    emit({ ...record, status: 'done' });
    return record;
  };

  // ---- 1. read -------------------------------------------------------
  emit({ id: 'read', status: 'running' });
  const extracted = await extractDocument(bytes, {
    onProgress: ({ progress }) => emit({ id: 'read', status: 'running', progress }),
  });
  const sourceLabel = extracted.ocr.used
    ? `scanned image, read by OCR at ${Math.round(extracted.ocr.confidence)}% confidence`
    : 'embedded text layer';
  stage(
    'read',
    `${extracted.pageCount} page${extracted.pageCount > 1 ? 's' : ''} · ${sourceLabel}`,
    [
      { label: 'Pages', value: String(extracted.pageCount) },
      { label: 'Source', value: extracted.ocr.used ? 'OCR' : 'text layer' },
      ...(extracted.ocr.used ? [{ label: 'OCR confidence', value: `${Math.round(extracted.ocr.confidence)}%` }] : []),
      { label: 'Characters read', value: String(extracted.chars) },
    ],
    extracted.ocr.used
      ? ['No text layer was found, so the page was rendered at 2.2× and read by Tesseract. Every field below carries that OCR confidence.']
      : ['The PDF carries its own text, so every character was read exactly as the sender wrote it.'],
  );

  // ---- 2. extract ----------------------------------------------------
  emit({ id: 'extract', status: 'running' });
  const invoice = parseInvoice({
    lines: extracted.lines,
    text: extracted.text,
    headline: extracted.headline,
    ocr: extracted.ocr,
  });
  const fieldCount = summariseFields(invoice);
  stage(
    'extract',
    `${fieldCount} of ${KEY_FIELDS.length} key fields · ${invoice.lineItems.length} line item${invoice.lineItems.length === 1 ? '' : 's'}`,
    [
      { label: 'Vendor on the page', value: invoice.vendorName || 'not read' },
      { label: 'Invoice number', value: invoice.invoiceNumber || 'not found' },
      { label: 'Invoice date', value: invoice.invoiceDate || 'not found' },
      { label: 'PO reference', value: invoice.poRef || 'none printed' },
      { label: 'Taxable value', value: invoice.net === null ? 'not read' : formatINR(invoice.net) },
      { label: 'GST', value: invoice.taxBundled ? 'included in prices' : formatINR(invoice.taxTotal) },
      { label: 'Total', value: invoice.total === null ? 'not read' : formatINR(invoice.total) },
    ],
    invoice.notes.map((note) => note.message),
  );

  // ---- 3. paperwork --------------------------------------------------
  emit({ id: 'paperwork', status: 'running' });
  const arithmetic = reconcileArithmetic(invoice, data.policy);
  const vendorMatch = matchVendor(invoice, data.vendors);
  const missing = ['invoiceNumber', 'invoiceDate', 'total'].filter((key) => !invoice[key]);
  stage(
    'paperwork',
    missing.length
      ? `${missing.length} required field${missing.length > 1 ? 's' : ''} missing`
      : `${arithmetic.checks.length} arithmetic checks ${arithmetic.ok ? 'reconcile' : 'do not reconcile'}`,
    [
      { label: 'GSTIN check', value: invoice.vendorGstin ? (vendorMatch.gstinCheck && vendorMatch.gstinCheck.ok ? 'passes its check character' : 'fails validation') : 'no GSTIN printed' },
      { label: 'Required fields', value: missing.length ? `missing ${missing.join(', ')}` : 'all present' },
      { label: 'Line items vs taxable value', value: arithmetic.linesTotal === null ? 'not applicable' : formatINR(arithmetic.linesTotal) },
      { label: 'Tax + taxable value vs total', value: invoice.total === null ? 'not applicable' : formatINR(invoice.total) },
    ],
    arithmetic.checks.map(
      (check) =>
        `${check.ok ? '✓' : '✗'} ${check.label}: ${check.isRate ? `${Math.round(check.got * 100)}%` : formatINR(check.got)}${check.ok ? '' : ` (expected ${check.isRate ? `${Math.round(check.expected * 100)}%` : formatINR(check.expected)})`}`,
    ),
  );

  // ---- 4. match ------------------------------------------------------
  emit({ id: 'match', status: 'running' });
  const vendor = vendorMatch.vendor;
  const poMatch = matchPurchaseOrder(invoice, vendor, {
    purchaseOrders: data.purchaseOrders,
    postedInvoices: data.postedInvoices,
    policy: data.policy,
  });
  const po = poMatch.po;
  const billing = po ? billedAgainst(po.poNumber, data.postedInvoices) : { invoices: [], net: 0, qtyByHsn: {}, count: 0 };
  const duplicate = findDuplicate(invoice, vendor, { postedInvoices: data.postedInvoices });
  stage(
    'match',
    `${vendor ? vendor.short || vendor.name.split(' ')[0] : 'no vendor'} · ${po ? po.poNumber : 'no PO'}`,
    [
      { label: 'Vendor', value: vendor ? `${vendor.id} · ${vendor.name}` : 'not on the master' },
      { label: 'Vendor match', value: vendorMatch.method },
      { label: 'Purchase order', value: po ? `${po.poNumber} · ${formatINR(po.gross)}` : 'none matched' },
      { label: 'PO match', value: poMatch.method },
      { label: 'Already billed on this PO', value: po ? `${formatINR(billing.net)} across ${billing.count} invoice${billing.count === 1 ? '' : 's'}` : '-' },
      { label: 'Duplicate check', value: duplicate.found ? `found in ${duplicate.source}` : 'no earlier copy' },
    ],
    po && billing.count ? billing.invoices.map((row) => `${row.invoiceNumber} · ${formatINR(row.net)} net · posted ${row.postedOn}`) : [],
  );

  // ---- 5. rules ------------------------------------------------------
  emit({ id: 'rules', status: 'running' });
  const ctx = {
    invoice,
    vendor,
    vendorMatch,
    po,
    poMatch,
    billing,
    duplicate,
    arithmetic,
    policy: data.policy,
    ocr: extracted.ocr,
    data,
  };
  const rules = evaluateRules(ctx);
  const tally = rules.reduce(
    (acc, rule) => {
      acc[rule.status] = (acc[rule.status] || 0) + 1;
      return acc;
    },
    { pass: 0, warn: 0, fail: 0, na: 0 },
  );
  stage(
    'rules',
    `${tally.pass} pass · ${tally.warn} warn · ${tally.fail} fail${tally.na ? ` · ${tally.na} not applicable` : ''}`,
    [
      { label: 'Rules run', value: String(rules.length) },
      { label: 'Blocking failures', value: String(tally.fail) },
      { label: 'Needs a human', value: String(tally.warn) },
      { label: 'Not applicable', value: String(tally.na) },
    ],
    rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn').map((rule) => `${rule.id}: ${rule.message}`),
  );

  // ---- 6. decide -----------------------------------------------------
  emit({ id: 'decide', status: 'running' });
  const decision = decide(rules);
  const action = nextAction(decision, ctx);
  // A document with no payable total must never produce a headline with a dash
  // where the money should be, so those sentences drop the amount entirely and
  // say what the document actually is.
  const vendorLabel = vendor ? vendor.name : invoice.vendorName || 'this vendor';
  const hasTotal = typeof invoice.total === 'number' && Number.isFinite(invoice.total);
  const amount = hasTotal ? ` ${formatINR(invoice.total)}` : '';
  const noAmountReason = {
    NOT_AN_INVOICE: 'this is a delivery challan, not an invoice',
    VENDOR_NOT_APPROVED: 'the vendor is not on the approved list',
    DUPLICATE_INVOICE: 'this invoice has already been paid',
    GSTIN_MISMATCH: 'the invoice is from a different tax entity than the approved vendor',
    MISSING_REQUIRED_FIELD: 'it is missing a field AP needs to post it',
  };
  let headline;
  if (decision.verdict === 'APPROVE') {
    headline = `Approve${amount} from ${vendorLabel}${po ? ` against ${po.poNumber}` : ''}.`;
  } else if (decision.verdict === 'REVIEW') {
    headline = hasTotal
      ? `Hold${amount} from ${vendorLabel} for a person to decide.`
      : `Hold this document from ${vendorLabel} for a person to decide.`;
  } else {
    headline = hasTotal
      ? `Do not pay${amount} to ${vendorLabel}.`
      : `Do not pay: ${noAmountReason[decision.primary.finding] || 'this document cannot be paid'}.`;
  }
  stage('decide', `${decision.verdict} · ${decision.primary.finding || decision.primary.id}`, [
    { label: 'Verdict', value: decision.verdict },
    { label: 'Decided by', value: `${decision.primary.finding || decision.primary.id} — ${decision.primary.title}` },
    { label: 'Amount', value: invoice.total === null ? '-' : formatINR(invoice.total) },
  ]);

  const durationMs = Math.round((performance.now() - startedAt) * 10) / 10;

  return {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    fileName: file.name,
    fileSize: file.size,
    fixture,
    pageCount: extracted.pageCount,
    ocrUsed: extracted.ocr.used,
    ocrConfidence: Math.round(extracted.ocr.confidence || 0),
    thumb: extracted.thumb,
    invoice,
    vendor,
    vendorMatch,
    po,
    poMatch: { method: poMatch.method, matchType: poMatch.matchType, considered: poMatch.considered, candidates: poMatch.candidates.length },
    billing,
    duplicate,
    arithmetic,
    rules,
    tally,
    fieldCount,
    keyFieldCount: KEY_FIELDS.length,
    verdict: decision.verdict,
    primaryRule: decision.primary.finding || decision.primary.id,
    primaryRuleTitle: decision.primary.title,
    primaryMessage: decision.primary.message,
    supporting: decision.supporting,
    headline,
    nextAction: action,
    stages,
    durationMs,
    // the flat shape the dashboard and the store keep
    summary: {
      id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      fileName: file.name,
      fixture: fixture ? fixture.file : null,
      vendorName: vendor ? vendor.name : invoice.vendorName,
      invoiceNumber: invoice.invoiceNumber,
      total: invoice.total,
      net: round2(invoice.net || 0),
      poNumber: po ? po.poNumber : null,
      verdict: decision.verdict,
      primaryRule: decision.primary.finding || decision.primary.id,
      durationMs,
      ocrUsed: extracted.ocr.used,
    },
  };
}
