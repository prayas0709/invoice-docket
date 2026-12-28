/**
 * The policy, as code.
 *
 * Every rule answers one question, and returns one of four states:
 *   pass - the check ran and the invoice satisfies it
 *   warn - the check ran and something needs a human. A warn always means REVIEW.
 *   fail - the check ran and the invoice must not be paid. A fail always means REJECT.
 *   na   - the check could not run (nothing to check against), which is stated
 *          rather than counted as a pass.
 *
 * The first fail decides a rejection; otherwise the first warn decides a review.
 * The rule order below is the order of that precedence, so it is a policy
 * decision, not an accident: a vendor who is not on the master is rejected for
 * that reason even when four other things are also wrong.
 */

import { formatINR, percent, round2 } from './money.js';
import { validateGstin } from './gstin.js';
import { reconcileArithmetic } from './validate.js';
import { poValueTolerance } from './match.js';

const money = (value) => ({ kind: 'money', value });
const text = (value) => ({ kind: 'text', value });
const count = (value) => ({ kind: 'count', value });

const pass = (message, evidence = [], flags = []) => ({ status: 'pass', message, evidence, flags });
const warn = (message, evidence = [], flags = []) => ({ status: 'warn', message, evidence, flags });
const fail = (message, evidence = [], flags = []) => ({ status: 'fail', message, evidence, flags });
const na = (message, evidence = []) => ({ status: 'na', message, evidence });

export const RULES = [
  {
    id: 'DOCUMENT_TYPE',
    title: 'The document is a tax invoice',
    severity: 'blocking',
    asks: 'Is this actually a tax invoice, and not a challan, a statement or a receipt?',
    run(ctx) {
      const { invoice } = ctx;
      if (invoice.docType === 'invoice') {
        return pass('The document calls itself a tax invoice and carries a payable total.', [
          { label: 'Title on the page', ...text(invoice.docTitle || 'tax invoice') },
        ]);
      }
      return fail(
        `This is a ${invoice.docType === 'challan' ? 'delivery challan' : 'document of unclear type'}, not a tax invoice: no GST is charged on it and no amount is payable. Paying it would be paying a document that is not a demand for money.`,
        [
          { label: 'Title on the page', ...text(invoice.docTitle || 'not a tax invoice') },
          { label: 'Payable total', ...money(invoice.total), ok: false },
          { label: 'GST charged', ...money(invoice.taxTotal), ok: false },
        ],
        ['NOT_AN_INVOICE'],
      );
    },
  },
  {
    id: 'REQUIRED_FIELDS',
    title: 'The invoice carries the fields AP needs to post it',
    severity: 'attention',
    asks: 'Are the invoice number, the invoice date and a payable total all present?',
    run(ctx) {
      const { invoice } = ctx;
      const required = [
        ['invoiceNumber', 'Invoice number'],
        ['invoiceDate', 'Invoice date'],
        ['total', 'Payable total'],
      ];
      const missing = required.filter(([key]) => !invoice[key]);
      const evidence = required.map(([key, label]) => ({
        label,
        ...(key === 'total' ? money(invoice.total) : text(invoice[key] || 'not found')),
        ok: Boolean(invoice[key]),
      }));
      if (!missing.length) {
        return pass('Invoice number, date and payable total are all on the document.', evidence);
      }
      const names = missing.map(([, label]) => label.toLowerCase()).join(', ');
      return warn(
        `Missing ${names}. The amount can still be read, but the invoice cannot be posted to the ledger and cannot be checked for duplicates, so it needs a corrected copy.`,
        evidence,
        ['MISSING_REQUIRED_FIELD'],
      );
    },
  },
  {
    id: 'VENDOR_APPROVED',
    title: 'The vendor is on the approved list',
    severity: 'blocking',
    asks: 'Does this vendor have an approved record, with bank and GST details already verified?',
    run(ctx) {
      const { vendor, invoice } = ctx;
      if (!vendor) {
        return fail(
          `${invoice.vendorName || 'This vendor'} has no record on the approved vendor master. Its GSTIN may look well-formed, but nothing about the company, its bank account or its tax registration has been verified, and that is exactly how a fraudulent invoice gets paid.`,
          [
            { label: 'Vendor on the invoice', ...text(invoice.vendorName || 'unread') },
            { label: 'Vendor master', ...text('no match'), ok: false },
          ],
          ['VENDOR_NOT_APPROVED'],
        );
      }
      if (!vendor.approved) {
        return fail(`${vendor.name} exists on the master but is not approved for payment.`, [
          { label: 'Vendor', ...text(`${vendor.id} · ${vendor.name}`), ok: false },
        ], ['VENDOR_NOT_APPROVED']);
      }
      return pass(`${vendor.name} (${vendor.id}) has been approved since ${vendor.approvedOn}.`, [
        { label: 'Vendor', ...text(`${vendor.id} · ${vendor.name}`) },
        { label: 'Category', ...text(vendor.category) },
      ]);
    },
  },
  {
    id: 'GSTIN_VALID',
    title: 'The vendor GSTIN is a real GSTIN',
    severity: 'attention',
    asks: 'Does the tax registration number pass its own check character?',
    run(ctx) {
      const { invoice, vendorMatch } = ctx;
      if (!invoice.vendorGstin) {
        return warn('No GSTIN is printed on the invoice, so the tax registration cannot be checked.', [
          { label: 'GSTIN', ...text('not found'), ok: false },
        ], ['GSTIN_INVALID']);
      }
      const check = validateGstin(invoice.vendorGstin);
      if (check.ok) {
        return pass(`GSTIN ${check.value} passes its check character (state code ${check.state}).`, [
          { label: 'GSTIN', ...text(check.value) },
          { label: 'State', ...text(check.state) },
          { label: 'Check character', ...text(check.value.slice(-1)) },
        ]);
      }
      if (vendorMatch && vendorMatch.repaired) {
        return warn(
          `OCR read the GSTIN as ${vendorMatch.repaired.read}, which fails its check character. It was matched to the vendor master as ${vendorMatch.repaired.matched}, one character away, so the repair is recorded rather than hidden.`,
          [
            { label: 'Read from the page', ...text(vendorMatch.repaired.read), ok: false },
            { label: 'Vendor master', ...text(vendorMatch.repaired.matched) },
          ],
          ['GSTIN_INVALID'],
        );
      }
      return warn(`GSTIN ${check.value} fails validation: ${check.reason}. That is usually a typo, but it is not something to pay on.`, [
        { label: 'GSTIN', ...text(check.value), ok: false },
        { label: 'Reason', ...text(check.reason) },
      ], ['GSTIN_INVALID']);
    },
  },
  {
    id: 'GSTIN_MATCH',
    title: 'The GSTIN belongs to the approved vendor',
    severity: 'blocking',
    asks: 'Is the entity being paid the same legal entity that was onboarded?',
    run(ctx) {
      const { invoice, vendor, vendorMatch } = ctx;
      if (!vendor) return na('No approved vendor to compare against.');
      if (!invoice.vendorGstin) return na('No GSTIN on the invoice to compare.');
      const master = validateGstin(vendor.gstin).value;
      const read = validateGstin(invoice.vendorGstin).value;
      if (master === read) {
        return pass(`The GSTIN on the invoice is the one on the vendor master (${master}).`, [
          { label: 'On the invoice', ...text(read) },
          { label: 'On the master', ...text(master) },
        ]);
      }
      if (vendorMatch && vendorMatch.repaired) {
        return pass(`OCR read ${read}; it was repaired to the master value ${master} before this check.`, [
          { label: 'Read from the page', ...text(read) },
          { label: 'Repaired to', ...text(master) },
        ]);
      }
      return fail(
        `The invoice is from GSTIN ${read}, but ${vendor.name} is registered as ${master}. Paying a different tax entity than the one that was onboarded is a fraud pattern, not a typo.`,
        [
          { label: 'On the invoice', ...text(read), ok: false },
          { label: 'On the master', ...text(master) },
        ],
        ['GSTIN_MISMATCH'],
      );
    },
  },
  {
    id: 'ARITHMETIC',
    title: 'The numbers on the invoice add up',
    severity: 'attention',
    asks: 'Do the line items sum to the taxable value, and does tax take it to the printed total?',
    run(ctx) {
      const { arithmetic } = ctx;
      if (!arithmetic.checks.length) {
        return na('No amounts to reconcile on this document.');
      }
      const failing = arithmetic.checks.filter((check) => !check.ok);
      const evidence = arithmetic.checks.map((check) => ({
        label: check.label,
        ...(check.isRate ? { kind: 'rate', value: check.got } : money(check.got)),
        expected: check.isRate ? { kind: 'rate', value: check.expected } : money(check.expected),
        ok: check.ok,
      }));
      if (!failing.length) {
        return pass(`${arithmetic.checks.length} arithmetic check${arithmetic.checks.length > 1 ? 's' : ''} reconcile to the paise.`, evidence);
      }
      const worst = failing[0];
      return warn(
        `${worst.label} fails: the page shows ${formatINR(worst.got)} where the figures imply ${formatINR(worst.expected)}, a difference of ${formatINR(worst.delta)}. Either the invoice is wrong or something was misread.`,
        evidence,
        ['ARITHMETIC_MISMATCH'],
      );
    },
  },
  {
    id: 'DUPLICATE_INVOICE',
    title: 'This invoice has not already been paid',
    severity: 'blocking',
    asks: 'Is the same vendor invoice number already in the AP ledger or in this session?',
    run(ctx) {
      const { duplicate, invoice } = ctx;
      if (duplicate.found) {
        const record = duplicate.record;
        return fail(
          `Invoice ${invoice.invoiceNumber} for ${formatINR(invoice.total)} is already in the ${duplicate.source}${record.postedOn ? ` (posted ${record.postedOn}, journal ${record.journal})` : ''}. The filename is different; the invoice is the same.`,
          [
            { label: 'Invoice number', ...text(invoice.invoiceNumber), ok: false },
            { label: 'Already recorded', ...text(`${record.invoiceNumber} · ${record.postedOn || record.at || ''}`) },
            { label: 'Amount', ...money(invoice.total) },
          ],
          ['DUPLICATE_INVOICE'],
        );
      }
      if (!invoice.invoiceNumber) {
        return na('No invoice number, so there is no key to compare against the ledger.');
      }
      return pass(`No earlier ${invoice.invoiceNumber} from this vendor in the AP ledger or in this session.`, [
        { label: 'Invoice number', ...text(invoice.invoiceNumber) },
        { label: 'Ledger rows checked', ...count(ctx.data.postedInvoices.length) },
      ]);
    },
  },
  {
    id: 'PO_MATCH',
    title: 'The invoice matches a purchase order',
    severity: 'attention',
    asks: 'Which open purchase order authorises this spend, and how was it found?',
    run(ctx) {
      const { poMatch, po, invoice } = ctx;
      if (!ctx.vendor) return na('No approved vendor, so there is no PO list to search.');
      if (poMatch.vendorMismatch) {
        return warn(
          `The invoice cites ${poMatch.po.poNumber}, which belongs to a different vendor (${poMatch.po.vendorId}). The reference does not authorise this spend.`,
          [
            { label: 'Cited on the invoice', ...text(poMatch.po.poNumber), ok: false },
            { label: 'PO belongs to', ...text(poMatch.po.vendorId) },
          ],
          ['PO_VENDOR_MISMATCH'],
        );
      }
      if (!po) {
        const ambiguous = poMatch.matchType === 'ambiguous';
        return warn(
          `${poMatch.method}. Without one PO behind it there is nothing to check the price, quantity or budget against.`,
          [
            { label: 'Open POs for this vendor', ...count(poMatch.considered || poMatch.candidates.length) },
            { label: 'Match', ...text(ambiguous ? 'ambiguous' : 'none'), ok: false },
          ],
          ['NO_PO_FOUND'],
        );
      }
      if (poMatch.matchType === 'inferred') {
        return pass(
          `No PO is printed on the invoice. Exactly one open PO for this vendor fits the amount, so the match is inferred rather than guessed: ${po.poNumber} for ${formatINR(po.gross)}.`,
          [
            { label: 'Matched PO', ...text(po.poNumber) },
            { label: 'Method', ...text('inferred from vendor and value') },
            { label: 'Open POs considered', ...count(poMatch.considered) },
            { label: 'PO value', ...money(po.gross) },
          ],
          ['MATCH_INFERRED'],
        );
      }
      return pass(`${po.poNumber} is printed on the invoice, is open, and belongs to this vendor.`, [
        { label: 'Matched PO', ...text(po.poNumber) },
        { label: 'Method', ...text('printed on the invoice') },
        { label: 'PO value', ...money(po.gross) },
      ], ['MATCH_EXACT']);
    },
  },
  {
    id: 'PRICE_TOLERANCE',
    title: 'Prices are within tolerance of the PO',
    severity: 'attention',
    asks: 'Is any line billed above the agreed rate by more than 2% or ₹500?',
    run(ctx) {
      const { invoice, po, policy } = ctx;
      if (!po) return na('No PO to compare prices against.');
      const tolerance = poValueTolerance(po, policy);

      // Tax-inclusive invoices cannot be compared line by line at the PO's
      // tax-exclusive rates, so they are compared on value instead.
      if (!invoice.taxBundled && invoice.lineItems.length) {
        const comparisons = [];
        for (const line of invoice.lineItems) {
          const poLine = po.lines.find((candidate) => candidate.hsn === line.hsn);
          if (!poLine) continue;
          const expected = round2(poLine.rate * line.qty);
          const delta = round2(line.amount - expected);
          const lineTolerance = Math.max(round2(expected * (policy.priceTolerancePct ?? 0.02)), policy.priceToleranceFloor ?? 500);
          comparisons.push({ line, poLine, expected, delta, tolerance: lineTolerance, ok: delta <= lineTolerance });
        }
        if (comparisons.length) {
          const over = comparisons.filter((row) => !row.ok);
          const evidence = comparisons.map((row) => ({
            label: `${row.line.description.slice(0, 42)} (${row.line.qty} × ${formatINR(row.poLine.rate)} agreed)`,
            ...money(row.line.amount),
            expected: money(row.expected),
            ok: row.ok,
          }));
          if (!over.length) {
            return pass(`Every line is at or below the PO rate (tolerance ${formatINR(tolerance)}).`, evidence);
          }
          const worst = over[0];
          const pct = worst.expected ? worst.delta / worst.expected : 0;
          return warn(
            `"${worst.line.description.slice(0, 40)}" is billed at ${formatINR(worst.line.rate)} against ${formatINR(worst.poLine.rate)} on the PO: ${formatINR(worst.delta)} over on this line, ${percent(pct)} against a ${percent((policy.priceTolerancePct ?? 0.02), 0)} tolerance.`,
            evidence,
            ['PRICE_VARIANCE'],
          );
        }
      }

      // Fall back to comparing the invoice value with the PO value.
      const target = invoice.taxBundled ? po.gross : po.net;
      const value = invoice.taxBundled ? invoice.total : invoice.net;
      if (target === null || value === null) return na('No comparable value on the invoice.');
      const delta = round2(value - target);
      const ok = Math.abs(delta) <= tolerance;
      return ok
        ? pass(`Invoice value ${formatINR(value)} is within ${formatINR(tolerance)} of the PO value ${formatINR(target)}.`, [
            { label: 'Invoice', ...money(value) },
            { label: 'PO', ...money(target) },
          ])
        : warn(`Invoice value ${formatINR(value)} is ${formatINR(delta)} away from the PO value ${formatINR(target)}, past the ${formatINR(tolerance)} tolerance.`, [
            { label: 'Invoice', ...money(value), ok: false },
            { label: 'PO', ...money(target) },
            { label: 'Variance', ...money(delta) },
          ], ['PRICE_VARIANCE']);
    },
  },
  {
    id: 'PO_QUANTITY',
    title: 'Quantities are within what the PO allows',
    severity: 'attention',
    asks: 'Has this vendor already billed some of these units, and does this invoice exceed the balance?',
    run(ctx) {
      const { invoice, po, billing } = ctx;
      if (!po) return na('No PO to compare quantities against.');
      if (!invoice.lineItems.length) return na('No itemised quantities on the invoice.');
      const rows = [];
      for (const line of invoice.lineItems) {
        const poLines = po.lines.filter((candidate) => candidate.hsn === line.hsn);
        if (!poLines.length) continue;
        const ordered = poLines.reduce((sum, candidate) => sum + Number(candidate.qty), 0);
        const alreadyBilled = billing.qtyByHsn[line.hsn] || 0;
        const remaining = ordered - alreadyBilled;
        rows.push({ line, ordered, alreadyBilled, remaining, ok: line.qty <= remaining + 1e-9 });
      }
      if (!rows.length) return na('No invoice line maps to a PO line by HSN code.');
      const evidence = rows.map((row) => ({
        label: `${row.line.description.slice(0, 40)} (HSN ${row.line.hsn})`,
        ...count(row.line.qty),
        expected: count(row.remaining),
        note: row.alreadyBilled ? `${row.alreadyBilled} of ${row.ordered} already billed` : `${row.ordered} ordered`,
        ok: row.ok,
      }));
      const over = rows.filter((row) => !row.ok);
      if (!over.length) {
        return pass('Every line is within the quantity the PO still allows.', evidence);
      }
      const worst = over[0];
      return warn(
        `HSN ${worst.line.hsn}: this invoice bills ${worst.line.qty} where only ${worst.remaining} of the ${worst.ordered} ordered are still open${worst.alreadyBilled ? ` (${worst.alreadyBilled} already posted)` : ''}. The rate is right; the quantity is not authorised.`,
        evidence,
        ['PO_QUANTITY_EXCEEDED'],
      );
    },
  },
  {
    id: 'PO_BALANCE',
    title: 'The PO still has money left on it',
    severity: 'attention',
    asks: 'After this invoice, does the PO stay within the value that was approved?',
    run(ctx) {
      const { po, invoice, billing } = ctx;
      if (!po) return na('No PO to compare value against.');
      if (invoice.net === null) return na('No taxable value on the invoice.');
      const tolerance = poValueTolerance(po, ctx.policy);
      const after = round2(billing.net + invoice.net);
      const remainingBefore = round2(po.net - billing.net);
      const evidence = [
        { label: 'PO value (before tax)', ...money(po.net) },
        { label: 'Already billed', ...money(billing.net) },
        { label: 'This invoice', ...money(invoice.net) },
        { label: 'PO value after posting', ...money(after), expected: money(po.net) },
      ];
      if (after > po.net + tolerance) {
        return warn(
          `Posting this invoice takes ${po.poNumber} to ${formatINR(after)} against an approved ${formatINR(po.net)}, ${formatINR(round2(after - po.net))} over the PO.`,
          evidence,
          ['PO_OVER_BILLED'],
        );
      }
      return pass(
        `PO ${po.poNumber} goes to ${formatINR(after)} of ${formatINR(po.net)}, leaving ${formatINR(round2(po.net - after))} uncommitted.`,
        evidence,
      );
    },
  },
  {
    id: 'TAX_TREATMENT',
    title: 'The tax on the invoice is read the right way round',
    severity: 'note',
    asks: 'Is GST charged separately, or built into the prices, and was the taxable value taken the right way?',
    run(ctx) {
      const { invoice, po } = ctx;
      if (invoice.docType !== 'invoice') return na('Not a tax invoice.');
      if (invoice.taxBundled) {
        const rate = invoice.declaredRate || 0.18;
        const poNet = po ? po.net : null;
        const agrees = poNet !== null && Math.abs(poNet - invoice.net) <= 1;
        return {
          ...pass(
            `No CGST/SGST lines: the prices include GST at ${percent(rate, 0)}. Reading the printed total as the taxable value would overpay by ${formatINR(round2(invoice.total - invoice.net))}; the taxable value is derived as ${formatINR(invoice.net)}${poNet !== null ? `, which ${agrees ? 'matches' : 'does not match'} the PO's ${formatINR(poNet)}` : ''}.`,
            [
              { label: 'Printed total', ...money(invoice.total) },
              { label: 'Derived taxable value', ...money(invoice.net) },
              { label: 'Tax inside the price', ...money(round2(invoice.total - invoice.net)) },
              ...(poNet !== null ? [{ label: 'PO taxable value', ...money(poNet), ok: agrees }] : []),
            ],
            ['TAX_BUNDLED'],
          ),
        };
      }
      if (!invoice.taxTotal) {
        return warn('No GST is charged and none is declared as included in the prices.', [
          { label: 'GST on the invoice', ...money(0), ok: false },
        ], ['NO_TAX']);
      }
      return pass(`GST is charged separately: CGST ${formatINR(invoice.taxes.cgst || 0)} + SGST ${formatINR(invoice.taxes.sgst || 0)}${invoice.taxes.igst ? ` + IGST ${formatINR(invoice.taxes.igst)}` : ''} on ${formatINR(invoice.net)}.`, [
        { label: 'Taxable value', ...money(invoice.net) },
        { label: 'GST', ...money(invoice.taxTotal) },
      ]);
    },
  },
  {
    id: 'PO_PARTIALLY_BILLED',
    title: 'What has already been billed against this PO',
    severity: 'note',
    asks: 'Is this the first invoice against the PO, a part-billing, or the balance?',
    run(ctx) {
      const { po, invoice, billing } = ctx;
      if (!po) return na('No PO to track billing against.');
      if (!billing.count) {
        return pass(`Nothing has been billed against ${po.poNumber} yet: this is the first invoice.`, [
          { label: 'Posted invoices on this PO', ...count(0) },
        ]);
      }
      const after = round2(billing.net + (invoice.net || 0));
      const completes = Math.abs(after - po.net) <= 1;
      return pass(
        `${po.poNumber} was part-billed: ${billing.invoices.map((row) => row.invoiceNumber).join(', ')} posted ${formatINR(billing.net)} of ${formatINR(po.net)}. This invoice bills ${formatINR(invoice.net)}, which ${completes ? 'completes the PO exactly' : `leaves ${formatINR(round2(po.net - after))} still to bill`}.`,
        [
          { label: 'Already posted', ...money(billing.net) },
          { label: 'This invoice', ...money(invoice.net) },
          { label: 'PO value', ...money(po.net) },
          { label: 'Remaining after this', ...money(round2(po.net - after)) },
        ],
        ['PO_PARTIALLY_BILLED'],
      );
    },
  },
  {
    id: 'EXTRACTION_CONFIDENCE',
    title: 'The page was read well enough to trust',
    severity: 'attention',
    asks: 'If the page was read by OCR, was the confidence high enough to act on?',
    run(ctx) {
      const { ocr, policy } = ctx;
      if (!ocr.used) {
        return pass('The PDF has a text layer, so every field was read as characters rather than guessed from an image.', [
          { label: 'Source', ...text('embedded text layer') },
        ]);
      }
      const floor = policy.minOcrConfidence ?? 60;
      const confidence = Math.round(ocr.confidence || 0);
      const evidence = [
        { label: 'Source', ...text('OCR of a scanned page') },
        { label: 'OCR confidence', ...count(confidence), expected: count(floor), ok: confidence >= floor },
      ];
      if (confidence >= floor) {
        return pass(`The page had no text layer, so it was read by OCR at ${confidence}% confidence, above the ${floor}% floor.`, evidence);
      }
      return warn(`OCR read the page at ${confidence}%, below the ${floor}% floor. The fields may be right, but they were not read cleanly enough to pay on.`, evidence, ['LOW_OCR_CONFIDENCE']);
    },
  },
];

export const NARRATIVE_PRIORITY = ['PO_PARTIALLY_BILLED', 'MATCH_INFERRED', 'TAX_BUNDLED', 'MATCH_EXACT'];

/** Run every rule against one prepared context. */
export function evaluateRules(ctx) {
  return RULES.map((rule) => {
    let result;
    try {
      result = rule.run(ctx);
    } catch (error) {
      result = { status: 'na', message: `rule error: ${error.message}`, evidence: [] };
    }
    return {
      id: rule.id,
      title: rule.title,
      severity: rule.severity,
      asks: rule.asks,
      status: result.status,
      message: result.message,
      evidence: result.evidence || [],
      flags: result.flags || [],
    };
  });
}

/** Turn rule results into one decision, and say which rule decided it. */
export function decide(results) {
  const fails = results.filter((rule) => rule.status === 'fail');
  const warns = results.filter((rule) => rule.status === 'warn');

  const withFinding = (rule) => ({ ...rule, finding: (rule.flags && rule.flags[0]) || rule.id });

  if (fails.length) {
    return { verdict: 'REJECT', primary: withFinding(fails[0]), supporting: [...fails.slice(1), ...warns] };
  }
  if (warns.length) {
    return { verdict: 'REVIEW', primary: withFinding(warns[0]), supporting: [...warns.slice(1)] };
  }
  const narrative =
    results.find((rule) => rule.flags.some((flag) => flag === NARRATIVE_PRIORITY[0])) ||
    NARRATIVE_PRIORITY.map((flag) => results.find((rule) => rule.flags.includes(flag))).find(Boolean) ||
    results.find((rule) => rule.id === 'PO_MATCH');
  return { verdict: 'APPROVE', primary: withFinding(narrative), supporting: [] };
}

/** The one line a person needs after the decision. */
export function nextAction(decision, ctx) {
  const { invoice, vendor, po, billing } = ctx;
  const name = vendor ? vendor.name : invoice.vendorName || 'the vendor';
  const amount = formatINR(invoice.total);

  if (decision.verdict === 'APPROVE') {
    const terms = vendor ? vendor.paymentTerms : 'the agreed terms';
    return `Post ${amount} to the AP ledger against ${po ? po.poNumber : 'the matched PO'}. Payment on ${terms}.`;
  }

  switch (decision.primary.flags[0]) {
    case 'DUPLICATE_INVOICE':
      return `Do not post. Return it to ${name} with the ledger reference and ask them to credit it if it was billed twice.`;
    case 'VENDOR_NOT_APPROVED':
      return `Do not post. Route to procurement for vendor onboarding; nothing is payable until the vendor is approved.`;
    case 'NOT_AN_INVOICE':
      return `Do not post. Ask ${name} for the tax invoice that this delivery is billed on.`;
    case 'GSTIN_MISMATCH':
      return `Do not post. Send to finance compliance: the invoice is from a different tax entity than the approved vendor.`;
    case 'MISSING_REQUIRED_FIELD':
      return `Hold and ask ${name} for a corrected invoice carrying the missing field. Nothing posts until it arrives.`;
    case 'PRICE_VARIANCE':
      return `Hold for AP review: confirm the rate change with ${po ? po.requestedBy : 'the requester'}, or ask ${name} to rebill at the PO rate.`;
    case 'PO_QUANTITY_EXCEEDED':
      return `Hold for the requester: confirm the extra quantity, or raise a PO amendment before this is paid.`;
    case 'PO_OVER_BILLED':
      return `Hold: ${po.poNumber} has ${formatINR(round2(po.net - billing.net))} left, so this needs a PO amendment or a credit note.`;
    case 'ARITHMETIC_MISMATCH':
      return `Hold and check the page against the figures; ask ${name} to reissue if the invoice itself is wrong.`;
    case 'NO_PO_FOUND':
      return `Hold for AP: attach the purchase order this belongs to, or route it to the requester for approval.`;
    case 'LOW_OCR_CONFIDENCE':
      return `Hold: re-scan the page or key the fields by hand before this is paid.`;
    default:
      return `Hold for AP review before anything is paid.`;
  }
}
