/**
 * Ask Docket — a retrieval layer over three sources, with no model in the path.
 *
 * The corpus is built per run:
 *   1. the run itself   — every field and the line it came from, every rule and
 *                         its evidence, the vendor, the PO, the ledger rows, the
 *                         stages, the verdict;
 *   2. the policy       — what each rule asks and means, the tolerance numbers,
 *                         what each verdict implies for payment;
 *   3. the product      — how to run an invoice, what the stages do, what the
 *                         dashboard shows, what happens to a rejected document.
 *
 * A question is tokenised (with light stemming and a small synonym map) and
 * scored against every document with BM25. The best documents are composed into
 * one reply in the shape a help desk uses: what to do, why, then the evidence
 * line. Everything the reply says comes out of the documents, so it cannot
 * invent a number: the numbers only exist in the corpus because they exist in
 * the record or the policy.
 *
 * When nothing scores, it says so and names what it can answer.
 *
 * The optional key path sends the retrieved documents to a model to phrase the
 * same answer. Off by default; the default path must stand on its own.
 */

import { formatINR } from './money.js';
import { formatDate } from './dates.js';

const money = (value) => (typeof value === 'number' && Number.isFinite(value) ? formatINR(value) : '—');
const cite = (kind, id, label) => ({ kind, id, label });
const ruleOf = (run, id) => run.rules.find((rule) => rule.id === id);

function show(item) {
  if (!item) return '';
  if (item.kind === 'money') return money(item.value);
  if (item.kind === 'rate') return `${Math.round(item.value * 100)}%`;
  return String(item.value);
}

/** A rule can be referred to by its id (PO_MATCH) or by the finding that fired
 *  on it (MATCH_EXACT), so both resolve to the same rule. */
function ruleFor(run, key) {
  return run.rules.find((rule) => rule.id === key || (rule.flags || []).includes(key));
}

function evidenceLine(run, ruleId, limit = 2) {
  const rule = ruleFor(run, ruleId);
  if (!rule) return '';
  const items = rule.evidence.slice(0, limit).map((item) => `${item.label}: ${show(item)}`);
  return `${ruleId}${items.length ? ` · ${items.join(' · ')}` : ''}`;
}

/* ------------------------------------------------------------ the corpus --- */

const VERDICT_MEANING = {
  APPROVE: 'An approval means the invoice posts to the AP ledger against its purchase order and is paid on the vendor terms.',
  REVIEW: 'A review means nothing posts: a person decides, and the card names the desk that can clear it.',
  REJECT: 'A rejection means nothing is paid and the document goes back to the sender with the reason. The ledger is not touched.',
};

function routeFor(run) {
  const id = run.primaryRule;
  if (run.verdict === 'APPROVE') return 'nobody: it posts';
  if (id === 'VENDOR_NOT_APPROVED') return 'procurement, for vendor onboarding';
  if (id === 'GSTIN_MISMATCH') return 'finance compliance';
  if (id === 'DUPLICATE_INVOICE' || id === 'ARITHMETIC_MISMATCH') return 'the AP supervisor';
  if (id === 'PRICE_VARIANCE' || id === 'PO_QUANTITY_EXCEEDED' || id === 'PO_OVER_BILLED') {
    return run.po ? `the requester (${run.po.requestedBy})` : 'the requester';
  }
  if (id === 'NO_PO_FOUND') return 'the requester, to attach or raise a PO';
  if (id === 'NOT_AN_INVOICE') return 'the AP clerk, to request the tax invoice';
  if (id === 'LOW_OCR_CONFIDENCE') return 'the AP clerk, to re-scan or key it';
  return 'the AP reviewer';
}

function missingFields(run) {
  const labels = { invoiceNumber: 'an invoice number', invoiceDate: 'an invoice date', total: 'a payable total' };
  const missing = ['invoiceNumber', 'invoiceDate', 'total'].filter((key) => !run.invoice[key]).map((key) => labels[key]);
  return missing.join(' and ') || 'a required field';
}

function vendorDraft(run) {
  const ref = run.invoice.invoiceNumber ? `invoice ${run.invoice.invoiceNumber}` : 'the invoice you sent';
  const amount = money(run.invoice.total);
  if (run.verdict === 'APPROVE') {
    return `Nothing needs saying: ${ref} has been approved for payment on ${run.vendor ? run.vendor.paymentTerms : 'the agreed terms'}.`;
  }
  const drafts = {
    DUPLICATE_INVOICE: `Hello — we have ${ref} for ${amount} on file already${run.duplicate.record && run.duplicate.record.postedOn ? `, posted ${formatDate(run.duplicate.record.postedOn)}` : ''}. If this is a second copy, nothing further is needed. If it is a different invoice, please resend it with the invoice number we do not have yet.`,
    VENDOR_NOT_APPROVED: `Hello — we do not have an approved vendor record for ${run.invoice.vendorName || 'your company'} yet, so we cannot process ${ref} for ${amount}. Please contact our procurement team to complete vendor onboarding.`,
    NOT_AN_INVOICE: `Hello — the document we received is a delivery challan, not a tax invoice, so there is nothing to pay on it. Please send the tax invoice for these goods.`,
    MISSING_REQUIRED_FIELD: `Hello — we cannot post ${ref} because it is missing ${missingFields(run)}. Could you resend it with that on it? Everything else on it reads correctly.`,
    PRICE_VARIANCE: `Hello — ${ref} is billed above the agreed rate on ${run.po ? run.po.poNumber : 'our purchase order'}. Could you confirm the rate change, or rebill at the agreed rate?`,
    PO_QUANTITY_EXCEEDED: `Hello — ${ref} covers more units than ${run.po ? run.po.poNumber : 'the purchase order'} still allows. Could you check the quantity and rebill the authorised balance?`,
    PO_OVER_BILLED: `Hello — ${ref} takes ${run.po ? run.po.poNumber : 'the purchase order'} past its approved value. We need a PO amendment or a credit note before this can be paid.`,
    ARITHMETIC_MISMATCH: `Hello — the figures on ${ref} do not add up to the total printed on it. Could you check and reissue it?`,
    GSTIN_MISMATCH: `Hello — the GSTIN on ${ref} does not match the GSTIN we hold for your company. Could you confirm which is correct and reissue if needed?`,
    NO_PO_FOUND: `Hello — we cannot find a purchase order behind ${ref} for ${amount}. Could you quote the PO number on it, or we will need our requester to approve it first.`,
  };
  return drafts[run.primaryRule] || `Hello — we are holding ${ref} for ${amount} while we check it. We will come back to you shortly.`;
}

function fixList(run) {
  const blockers = run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn');
  return blockers.map((rule, index) => `(${index + 1}) ${rule.flags[0] || rule.id}: ${rule.message}`).join(' ');
}

/** Build the corpus for one run. Every document is self-contained and citable. */
export function buildCorpus(run, data) {
  const docs = [];
  const push = (doc) => docs.push({ text: `${doc.title}. ${doc.title}. ${doc.say} ${doc.keywords || ''}`, ...doc });

  /* ---- 1. the run ---------------------------------------------------- */
  const amount = money(run.invoice.total);
  const verdictAction =
    run.verdict === 'APPROVE'
      ? `Pay it: ${amount}${run.po ? ` against ${run.po.poNumber}` : ''}.`
      : run.verdict === 'REVIEW'
        ? `Not yet. Hold ${amount === '—' ? 'it' : amount} and send it to ${routeFor(run)}.`
        : `No. Do not pay ${amount === '—' ? 'this one' : amount}.`;

  push({
    id: 'run.verdict',
    source: 'run',
    title: 'The verdict on this invoice',
    say: `${
      run.verdict === 'APPROVE'
        ? `It was approved because every rule passed, and ${run.primaryRule} carried the decision: ${run.primaryMessage}`
        : run.verdict === 'REVIEW'
          ? `It was held for review because ${run.primaryRule} fired: ${run.primaryMessage}`
          : `It was rejected because ${run.primaryRule} fired: ${run.primaryMessage}`
    } ${VERDICT_MEANING[run.verdict]} ${run.nextAction}`,
    action: verdictAction,
    evidence: evidenceLine(run, run.primaryRule, 3),
    cites: [
      cite('rule', run.primaryRule, run.primaryRule),
      // the PO is part of the reasoning only when it is part of the decision
      ...(run.po && (run.verdict === 'APPROVE' || ['MATCH_EXACT', 'MATCH_INFERRED', 'PO_PARTIALLY_BILLED', 'TAX_BUNDLED', 'PRICE_VARIANCE', 'PO_QUANTITY_EXCEEDED', 'PO_OVER_BILLED'].includes(run.primaryRule))
        ? [cite('rule', 'PO_MATCH', 'PO_MATCH'), cite('rule', 'PO_BALANCE', 'PO_BALANCE')]
        : []),
      ...(run.supporting || []).slice(0, 2).map((r) => cite('rule', r.id, r.id)),
    ],
    keywords: 'should i pay this do i pay can i pay pay payment settle release approve hold reject rejected refuse declined verdict decision why reason decided outcome ok okay fine valid legit problem issue wrong bad accept',
  });

  push({
    id: 'run.next',
    source: 'run',
    title: 'What to do next with this invoice',
    say: run.nextAction,
    action: run.nextAction,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
    keywords: 'what happens next what do i do now action proceed step handle process',
  });

  push({
    id: 'run.route',
    source: 'run',
    title: 'Who should look at this invoice',
    say:
      run.verdict === 'APPROVE'
        ? 'Nobody needs to look at it: every rule passed, so there is no exception to route.'
        : `${run.primaryRule} is what stopped it, and ${routeFor(run)} is the desk that can clear it.`,
    action: run.verdict === 'APPROVE' ? 'Nobody needs to look at it. It posts.' : `Send it to ${routeFor(run)}.`,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
    keywords: 'who should look at it who approves who needs to see this route escalate send to desk reviewer owner assign',
  });

  push({
    id: 'run.message',
    source: 'run',
    title: 'What to tell the vendor',
    say: vendorDraft(run),
    action: run.verdict === 'APPROVE' ? 'Nothing to send. It has been approved.' : 'Send this to the vendor:',
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
    keywords: 'what do i tell the vendor what should i say reply to the vendor message email draft respond supplier tell say explain to them',
  });

  push({
    id: 'run.fix',
    source: 'run',
    title: 'What would make this invoice approvable',
    say:
      run.verdict === 'APPROVE'
        ? 'Nothing: it already clears every rule.'
        : `${fixList(run)} ${run.nextAction}`,
    action:
      run.verdict === 'APPROVE'
        ? 'Nothing: it already clears every rule.'
        : `${run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn').length} thing${run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn').length === 1 ? '' : 's'} have to change before it can be paid.`,
    evidence: evidenceLine(run, (run.rules.find((rule) => rule.status === 'fail' || rule.status === 'warn') || { id: run.primaryRule }).id),
    cites: run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn').map((rule) => cite('rule', rule.id, rule.id)),
    keywords: 'what would make this approvable fix clear resolve unblock change conditions to approve make it pass',
  });

  push({
    id: 'run.duplicate',
    source: 'run',
    title: 'Whether this is a duplicate of something already posted',
    say: run.duplicate.found
      ? `${run.duplicate.record.invoiceNumber} for ${money(run.duplicate.record.total)} is already in the ${run.duplicate.source}${run.duplicate.record.postedOn ? `, posted ${formatDate(run.duplicate.record.postedOn)}${run.duplicate.record.journal ? ` (journal ${run.duplicate.record.journal})` : ''}` : ''}. Same vendor, same invoice number: only the filename differs, which is why the check uses a fingerprint rather than the file name. If the vendor says they sent it twice, they are right that this copy is a duplicate.`
      : run.invoice.invoiceNumber
        ? `No: there is no earlier ${run.invoice.invoiceNumber} from this vendor in the AP ledger, which is what the duplicate check reads. If the vendor says they sent it twice, only one copy has arrived on our side.`
        : 'This document has no invoice number, so it cannot be compared with the ledger at all. That is recorded as not applicable on the duplicate rule, not as a pass.',
    action: run.duplicate.found ? 'Do not pay it: it is already on file.' : 'Not a duplicate: nothing to do on that count.',
    evidence: evidenceLine(run, 'DUPLICATE_INVOICE') || evidenceLine(run, 'REQUIRED_FIELDS'),
    cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
    keywords: 'duplicate already paid paid before twice two copies same invoice sent it twice seen before re-sent resubmitted',
  });

  push({
    id: 'run.vendor',
    source: 'run',
    title: 'The vendor on this invoice',
    say: run.vendor
      ? `${run.vendor.name} (${run.vendor.id}), ${run.vendor.category}, approved since ${formatDate(run.vendor.approvedOn)} on ${run.vendor.paymentTerms}. Found by ${run.vendorMatch.method}. GSTIN ${run.vendor.gstin}.${run.vendorMatch.repaired ? ` The OCR read ${run.vendorMatch.repaired.read} and it was matched to the master value ${run.vendorMatch.repaired.matched}.` : ''}`
      : `${run.invoice.vendorName || 'This vendor'} has no record on the approved vendor master. Its GSTIN may be well formed, but no company, bank account or tax registration has been verified for it.`,
    action: run.vendor ? `Pay ${run.vendor.name.split(' ').slice(0, 2).join(' ')} on ${run.vendor.paymentTerms}.` : 'Do not pay it: send it to procurement for vendor onboarding.',
    evidence: evidenceLine(run, run.vendor ? 'GSTIN_MATCH' : 'VENDOR_APPROVED'),
    cites: [cite('rule', 'VENDOR_APPROVED', 'VENDOR_APPROVED'), cite('rule', 'GSTIN_VALID', 'GSTIN_VALID')],
    keywords: 'vendor supplier who is this company approved onboarded gstin registration master terms payment terms',
  });

  push({
    id: 'run.po',
    source: 'run',
    title: 'The purchase order behind this invoice',
    say: run.po
      ? `${run.po.poNumber}, requested by ${run.po.requestedBy} and issued ${formatDate(run.po.issuedOn)}, for ${money(run.po.net)} before tax (${money(run.po.gross)} with GST). Matched by ${run.poMatch.method}. ${run.billing.count ? `${run.billing.count} invoice${run.billing.count === 1 ? '' : 's'} worth ${money(run.billing.net)} net ${run.billing.count === 1 ? 'is' : 'are'} already posted against it: ${run.billing.invoices.map((row) => row.invoiceNumber).join(', ')}.` : 'Nothing had been billed against it before this run.'} This invoice is ${money(run.invoice.net)} net, which leaves ${money(Math.max(0, run.po.net - run.billing.net - (run.invoice.net || 0)))} uncommitted.`
      : `No purchase order matched. ${run.poMatch.method}. Without one there is nothing to check the price, the quantity or the budget against.`,
    action: run.po ? `Post it against ${run.po.poNumber}.` : 'Do not post it: get a purchase order behind it first.',
    evidence: evidenceLine(run, 'PO_BALANCE', 3) || evidenceLine(run, 'PO_MATCH'),
    cites: [cite('rule', 'PO_MATCH', 'PO_MATCH'), cite('rule', 'PO_BALANCE', 'PO_BALANCE')],
    keywords: 'po purchase order which po draws on remaining left balance budget committed spend authorisation match matched',
  });

  push({
    id: 'run.total',
    source: 'run',
    title: 'Where the amounts on this invoice came from',
    say: run.invoice.fields.total
      ? `The total ${money(run.invoice.total)} was read from the line "${run.invoice.fields.total.line}". ${
          run.invoice.taxBundled
            ? `There is no separate GST line, so the taxable value was derived, not read: ${money(run.invoice.net)} at ${Math.round((run.invoice.declaredRate || 0.18) * 100)}% GST inside the prices.`
            : run.invoice.fields.net
              ? `Taxable value ${money(run.invoice.net)} came from "${run.invoice.fields.net.line}", with GST ${money(run.invoice.taxTotal)} between the two.`
              : ''
        } ${ruleOf(run, 'ARITHMETIC') ? ruleOf(run, 'ARITHMETIC').message : ''}`
      : 'There is no payable total on this document, so there is nothing to read, which is one of the reasons it cannot be paid.',
    action: run.invoice.fields.total ? 'Take the total as printed on that line.' : 'Do not post it: there is no payable total on the page.',
    evidence: evidenceLine(run, 'ARITHMETIC') || `total · ${amount}`,
    cites: [cite('field', 'total', 'total'), cite('rule', 'ARITHMETIC', 'ARITHMETIC')],
    keywords: 'total amount how much where did the total come from sum computed calculated taxable value arithmetic add up numbers',
  });

  push({
    id: 'run.tax',
    source: 'run',
    title: 'The tax charged on this invoice, and how it was read',
    say: run.invoice.taxBundled
      ? `GST is inside the prices, not on its own line. At ${Math.round((run.invoice.declaredRate || 0.18) * 100)}% that makes the taxable value ${money(run.invoice.net)} and the tax inside the price ${money((run.invoice.total || 0) - (run.invoice.net || 0))}. Reading the printed total as the taxable value would have overpaid the tax.`
      : run.invoice.taxTotal
        ? `GST ${money(run.invoice.taxTotal)} is charged separately on a taxable value of ${money(run.invoice.net)}: CGST ${money(run.invoice.taxes.cgst || 0)} and SGST ${money(run.invoice.taxes.sgst || 0)}${run.invoice.taxes.igst ? ` and IGST ${money(run.invoice.taxes.igst)}` : ''}.`
        : 'No GST is charged on this document and none is declared as included in the prices, which fits it not being a tax invoice.',
    action: run.invoice.taxBundled ? 'Read the prices as GST-inclusive and use the derived taxable value.' : 'Take the GST as printed.',
    evidence: evidenceLine(run, 'TAX_TREATMENT'),
    cites: [cite('rule', 'TAX_TREATMENT', 'TAX_TREATMENT')],
    keywords: 'tax on the invoice how much tax gst amount charged cgst sgst igst inclusive bundled embedded reclaim input credit',
  });

  push({
    id: 'run.reading',
    source: 'run',
    title: 'How the page was read',
    say: run.ocrUsed
      ? `The page had no text layer, so it was rendered and read by OCR at ${run.ocrConfidence}% confidence. ${run.fieldCount} of ${run.keyFieldCount} key fields were found across ${run.pageCount} page${run.pageCount === 1 ? '' : 's'}.`
      : `The PDF carries its own text, so every character was read as the sender wrote it. ${run.fieldCount} of ${run.keyFieldCount} key fields were found across ${run.pageCount} page${run.pageCount === 1 ? '' : 's'}.`,
    action: run.ocrUsed ? 'Trust the extraction, but know it came from OCR.' : 'Trust the extraction: it came from the text layer.',
    evidence: evidenceLine(run, 'EXTRACTION_CONFIDENCE'),
    cites: [cite('rule', 'EXTRACTION_CONFIDENCE', 'EXTRACTION_CONFIDENCE'), cite('stage', 'read', 'read stage')],
    keywords: 'ocr scan scanned confidence image text layer read extraction reliable trust',
  });

  push({
    id: 'run.arithmetic',
    source: 'run',
    title: 'Whether the numbers on the page add up',
    say: `${run.arithmetic.checks.length} arithmetic check${run.arithmetic.checks.length === 1 ? '' : 's'} ran: ${run.arithmetic.checks.map((check) => `${check.label} ${check.ok ? 'reconciles' : `fails by ${money(check.delta)}`}`).join('; ') || 'nothing to reconcile'}.`,
    action: run.arithmetic.ok ? 'Nothing to action: the figures reconcile.' : 'Hold it: the figures do not reconcile.',
    evidence: evidenceLine(run, 'ARITHMETIC'),
    cites: [cite('rule', 'ARITHMETIC', 'ARITHMETIC')],
    keywords: 'arithmetic add up adds up reconcile math maths figures difference rounding',
  });

  // one document per rule that ran, so a question about any rule finds its result
  for (const rule of run.rules) {
    push({
      id: `run.rule.${rule.id}`,
      source: 'run',
      title: `Rule ${rule.id} on this invoice: ${rule.status}`,
      say: `${rule.title}. ${rule.message}`,
      action:
        rule.status === 'fail'
          ? 'This rule failed, which is why the invoice is rejected.'
          : rule.status === 'warn'
            ? 'This rule warned, which is why the invoice is held for review.'
            : rule.status === 'na'
              ? 'This rule could not run on this invoice, which is recorded as not applicable rather than as a pass.'
              : 'This rule passed.',
      evidence: evidenceLine(run, rule.id, 3),
      cites: [cite('rule', rule.id, rule.id)],
      keywords: `${rule.id} ${rule.asks} status ${rule.status}`,
    });
  }

  push({
    id: 'run.rules.summary',
    source: 'run',
    title: 'Which rules ran on this invoice, and which did not',
    say: `${run.rules.length} rules ran. Failed: ${run.rules.filter((r) => r.status === 'fail').map((r) => r.id).join(', ') || 'none'}. Warned: ${run.rules.filter((r) => r.status === 'warn').map((r) => r.id).join(', ') || 'none'}. Not applicable: ${run.rules.filter((r) => r.status === 'na').map((r) => `${r.id} (${r.message.replace(/\.$/, '')})`).join('; ') || 'none'}. Passed: ${run.rules.filter((r) => r.status === 'pass').map((r) => r.id).join(', ')}.`,
    action: 'Nothing to action: the rule ledger below shows every one with its evidence.',
    evidence: `pass ${run.tally.pass} · warn ${run.tally.warn} · fail ${run.tally.fail} · n/a ${run.tally.na}`,
    cites: run.rules.filter((r) => r.status === 'na').map((r) => cite('rule', r.id, r.id)),
    keywords: 'which rules did not apply not applicable skipped rules ran list statuses all rules checks performed',
  });

  // one document per ledger row behind this PO, so history questions retrieve
  for (const row of run.billing.invoices) {
    push({
      id: `run.ledger.${row.invoiceNumber}`,
      source: 'run',
      title: `Invoice ${row.invoiceNumber} already posted against ${row.poNumber}`,
      say: `${row.invoiceNumber} from ${row.vendorName} was posted ${formatDate(row.postedOn)} under journal ${row.journal}, ${money(row.net)} net and ${money(row.total)} with tax.${row.note ? ` ${row.note}` : ''}`,
      action: 'Nothing to action: this is history, not a document in front of you.',
      evidence: `AP ledger · ${row.invoiceNumber} · posted ${formatDate(row.postedOn)}`,
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
      keywords: `ledger history posted before ${row.invoiceNumber} ${row.poNumber}`,
    });
  }

  /* ---- 2. the policy ------------------------------------------------ */
  const policy = (data && data.policy) || null;

  for (const rule of run.rules) {
    const severity =
      rule.severity === 'blocking'
        ? 'A failure on this rule rejects the invoice outright.'
        : rule.severity === 'attention'
          ? 'A warning on this rule sends the invoice to review; a failure would reject it.'
          : 'This rule never blocks: it records context that explains the decision.';
    push({
      id: `policy.rule.${rule.id}`,
      source: 'policy',
      title: `What the ${rule.id} rule means`,
      say: `It asks: ${rule.asks} ${severity} On this run it came back ${rule.status}.`,
      action: 'Nothing to action: this is how the policy works.',
      evidence: `policy · ${rule.id} · ${rule.severity}`,
      cites: [cite('rule', rule.id, rule.id)],
      keywords: `policy rule ${rule.id} what does it mean why does the rule exist severity blocking attention note`,
    });
  }

  if (policy) {
    push({
      id: 'policy.tolerance',
      source: 'policy',
      title: 'Why the price tolerance is what it is',
      say: `Price variance is tolerated up to the greater of ${Math.round(policy.priceTolerancePct * 100)}% of the line value or ${formatINR(policy.priceToleranceFloor)}. Below that the invoice can post without a conversation; above it, someone has to agree the new price, which is why it becomes a review and not a rejection.`,
      action: 'Nothing to action: this is how the tolerance works.',
      evidence: `policy · price tolerance · ${Math.round(policy.priceTolerancePct * 100)}% or ${formatINR(policy.priceToleranceFloor)}`,
      cites: [cite('rule', 'PRICE_TOLERANCE', 'PRICE_TOLERANCE')],
      keywords: 'tolerance threshold percent why tolerance price variance how much is allowed overcharge',
    });
    push({
      id: 'policy.ocr',
      source: 'policy',
      title: 'Why OCR confidence has a floor',
      say: `A page read by OCR below ${policy.minOcrConfidence}% confidence goes to a person rather than being paid on. Above it, the extraction is trusted; the floor exists because a misread digit is exactly the kind of error that costs money silently.`,
      action: 'Nothing to action: this is how the OCR floor works.',
      evidence: `policy · OCR floor · ${policy.minOcrConfidence}%`,
      cites: [cite('rule', 'EXTRACTION_CONFIDENCE', 'EXTRACTION_CONFIDENCE')],
      keywords: 'ocr floor confidence threshold why 60 percent scan quality',
    });
    push({
      id: 'policy.duplicate-window',
      source: 'policy',
      title: 'How far back duplicates are looked for',
      say: `Duplicates are looked for across ${policy.duplicateWindowDays} days of ledger history, matched on vendor, invoice number and amount rather than on the filename.`,
      action: 'Nothing to action: this is how the duplicate window works.',
      evidence: `policy · duplicate window · ${policy.duplicateWindowDays} days`,
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
      keywords: 'duplicate window how long history days look back repeat invoice',
    });
    push({
      id: 'policy.arithmetic',
      source: 'policy',
      title: 'The arithmetic tolerance',
      say: `Differences under ${formatINR(policy.arithmeticTolerance)} between the line items, the taxable value and the total are treated as rounding. Anything larger is a review.`,
      action: 'Nothing to action: this is how the arithmetic tolerance works.',
      evidence: `policy · arithmetic tolerance · ${formatINR(policy.arithmeticTolerance)}`,
      cites: [cite('rule', 'ARITHMETIC', 'ARITHMETIC')],
      keywords: 'rounding tolerance arithmetic difference paise one rupee',
    });
  }

  push({
    id: 'policy.precedence',
    source: 'policy',
    title: 'How a verdict is reached',
    say: 'Any blocking rule that fails produces a rejection. Otherwise any attention rule that warns produces a review. If nothing fails or warns, the invoice is approved and the card names the rule that carried the decision. Rules that cannot run are recorded as not applicable, never as a pass, and the order of the rules is the order of that precedence.',
    action: 'Nothing to action: this is how the verdict is reached.',
    evidence: 'policy · precedence · fail > warn > pass',
    cites: [],
    keywords: 'how is the verdict decided precedence order which rule wins approve review reject difference between review and reject',
  });

  push({
    id: 'policy.verdicts',
    source: 'policy',
    title: 'What each verdict means for payment',
    say: `Approve: it posts to the ledger and is paid on the vendor terms. Review: nothing posts, a person decides, and the card names the desk that can clear it. Reject: nothing is paid, the document goes back to the sender with the reason, and the ledger is not touched.`,
    action: 'Nothing to action: this is what the verdicts mean.',
    evidence: 'policy · approve / review / reject',
    cites: [],
    keywords: 'what does approve mean what does review mean what does reject mean verdict meaning payment consequence',
  });

  /* ---- 3. the product ----------------------------------------------- */
  const product = [
    {
      id: 'product.run',
      title: 'How to run an invoice through Docket',
      say: 'Pick any invoice in the scenario set on the left and it runs immediately, or drop your own PDF on the drop zone. "Run all 11 scenarios" runs the whole fixture set end to end and scores each one against the outcome it was built to produce.',
      action: 'Pick a scenario in the left rail, or drop a PDF on the drop zone.',
      keywords: 'how do i run an invoice upload pdf drop start use begin scenario run all',
    },
    {
      id: 'product.stages',
      title: 'What the six stages do',
      say: 'Read the document: the text layer, or OCR if there is none. Extract the fields: label patterns, with the line each value came from. Check the paperwork: GSTIN, required fields, arithmetic. Match vendor and PO: the vendor master, the open POs, and what is already billed. Apply the policy: fourteen rules. Decide: one verdict and the rule that decided it.',
      action: 'Nothing to action: this is what the run view is showing.',
      keywords: 'stages steps what happens pipeline read extract check match rules decide',
    },
    {
      id: 'product.dashboard',
      title: 'What the dashboard shows',
      say: 'Every run in this browser: the verdict, the rule that decided it, the amount, and how long the process took, with counts of approved, reviewed and rejected and the value approved. History is kept in this browser only, and clicking a row runs that invoice again.',
      action: 'Open the Dashboard tab.',
      keywords: 'dashboard history runs stats counts how many approved rejected value time',
    },
    {
      id: 'product.rejected',
      title: 'What happens to a rejected document',
      say: 'Nothing posts and nothing is paid. The document goes back to the sender with the reason, and the ledger is not touched, so the invoice stays outstanding with the vendor until a correct one arrives. The run stays in the dashboard history so the decision is still auditable.',
      action: 'Return it to the vendor with the reason on the card.',
      keywords: 'rejected document what happens to rejected refused return vendor nothing paid outstanding',
    },
    {
      id: 'product.duplicates',
      title: 'How duplicates are detected',
      say: 'By content, not by filename: vendor, invoice number and amount are compared with the AP ledger. The same invoice saved under a different name is still a duplicate; two genuinely different invoices from one vendor are not.',
      action: 'Nothing to action: this is how the check works.',
      keywords: 'duplicate detection fingerprint filename how detected same invoice twice',
    },
    {
      id: 'product.privacy',
      title: 'Where the document goes',
      say: 'Nowhere. The PDF is read in your browser with pdf.js and Tesseract, the rules run in JavaScript on this page, and there is no server, no upload and no account. Run history stays in this browser.',
      action: 'Nothing to action: nothing leaves the browser.',
      keywords: 'privacy upload server data leaves secure where does the pdf go',
    },
    {
      id: 'product.model',
      title: 'The optional model key',
      say: 'Docket answers from the run record with no model call by default. If you paste your own Anthropic API key, each answer is also sent to a model to be rephrased from the same retrieved facts and nothing else; the key stays in this tab and is never stored. Without a key everything above still works identically.',
      action: 'Nothing to action: the key is optional.',
      keywords: 'model llm ai key anthropic api gpt rephrase optional',
    },
    {
      id: 'product.fixtures',
      title: 'What the eleven fixtures are',
      say: 'Eleven synthetic invoices, each breaking something different: a clean one, a scan, tax bundled into prices, a missing invoice number, no PO reference, an unapproved vendor, a duplicate, a part-billed PO, a price above tolerance, a delivery challan and a quantity over the PO. Each has an expected verdict and rule in fixtures/manifest.json.',
      action: 'Nothing to action: these are the test documents.',
      keywords: 'fixtures test set scenarios eleven invoices synthetic sample data',
    },
    {
      id: 'product.selfcheck',
      title: 'The self-check page',
      say: 'verify.html runs all eleven fixtures through the same code in your browser, including the scanned invoice, and compares each verdict and deciding rule with what the fixture was built to produce.',
      action: 'Open the self-check from the footer.',
      keywords: 'self check verify tests pass how do i know it works',
    },
    {
      id: 'product.data',
      title: 'Where the vendor and PO data comes from',
      say: 'Static JSON in the repository: the approved vendor master, the open purchase orders and the invoices already posted to the AP ledger. It is a snapshot, so approving a run does not consume the PO; posting back to the ledger is the next step in a real deployment.',
      action: 'Nothing to action: this is where the reference data comes from.',
      keywords: 'data vendor master purchase orders ledger snapshot source json where does the data come from',
    },
    {
      id: 'product.rulecount',
      title: 'How many rules there are',
      say: 'Fourteen, in a fixed order: document type, required fields, vendor approval, GSTIN validity, GSTIN match, arithmetic, duplicates, PO match, price tolerance, PO quantity, PO balance, tax treatment, part billing and extraction confidence. The Policy tab lists them with the question each one asks.',
      action: 'Open the Policy tab to read them.',
      keywords: 'how many rules list of rules fourteen policy tab',
    },
  ].map((doc) => ({ ...doc, source: 'product', evidence: `product · ${doc.id.replace('product.', '')}`, cites: [] }));

  for (const doc of product) push({ ...doc, text: `${doc.title}. ${doc.say} ${doc.keywords || ''}` });

  return docs;
}

/* --------------------------------------------------------------- retrieval - */

const STOP = new Set(
  'a an the and or of to in on for is are was were be been being do does did i you we they it this that these those with without at by from as if then than so but not no can could should would will shall may might about into over under again more most some any anything anyone something someone else what which who whom whose when where why how much'.split(
    ' ',
  ),
);

const SYNONYMS = {
  pay: ['payment', 'settle', 'release'],
  payment: ['pay'],
  supplier: ['vendor'],
  vendor: ['supplier'],
  po: ['purchase', 'order'],
  dup: ['duplicate'],
  duplicate: ['twice', 'repeat'],
  reject: ['refuse', 'decline'],
  refuse: ['reject'],
  hold: ['review', 'blocked'],
  mean: ['meaning', 'asks'],
  rule: ['policy', 'check'],
  policy: ['rule'],
  history: ['ledger', 'posted'],
  left: ['remaining', 'balance'],
  remaining: ['left', 'balance'],
  amount: ['total', 'value'],
  total: ['amount', 'sum'],
};

function stem(word) {
  const s = word;
  // One suffix only: stripping "ed" and then the trailing "e" would put
  // "rejected" and "reject" in different buckets, which is the one thing a
  // stemmer must not do.
  if (s.length > 4 && s.endsWith('ies')) return `${s.slice(0, -3)}y`;
  if (s.length > 5 && s.endsWith('ing')) return s.slice(0, -3);
  if (s.length > 4 && s.endsWith('ed')) return s.slice(0, -2);
  if (s.length > 4 && s.endsWith('es')) return s.slice(0, -2);
  if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
  if (s.length > 4 && s.endsWith('e')) return s.slice(0, -1);
  return s;
}

/** Synonym keys are looked up in stemmed form, because that is what the query
 *  and the documents are indexed on ("rejected" and "reject" both become "rejec"). */
const SYN_STEMS = new Map(Object.entries(SYNONYMS).map(([key, list]) => [stem(key), list.map(stem)]));

export function tokenise(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !STOP.has(word));
  const expanded = [];
  for (const word of words) {
    expanded.push(stem(word));
    for (const extra of SYN_STEMS.get(stem(word)) || []) expanded.push(extra);
  }
  return expanded;
}

/** BM25 over the corpus. Small, deterministic, and enough for ~50 documents. */
function index(docs) {
  const df = new Map();
  const postings = docs.map((doc) => {
    const tokens = tokenise(doc.text);
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
    for (const token of tf.keys()) df.set(token, (df.get(token) || 0) + 1);
    return { doc, tf, length: tokens.length };
  });
  const avgLength = postings.reduce((sum, entry) => sum + entry.length, 0) / Math.max(1, postings.length);
  return { postings, df, avgLength, total: docs.length };
}

function bm25(indexed, query) {
  const k1 = 1.4;
  const b = 0.72;
  const queryTokens = [...new Set(tokenise(query))];
  const scored = indexed.postings.map((entry) => {
    let score = 0;
    for (const token of queryTokens) {
      const tf = entry.tf.get(token);
      if (!tf) continue;
      const df = indexed.df.get(token) || 0;
      const idf = Math.log(1 + (indexed.total - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * entry.length) / indexed.avgLength)));
    }
    return { doc: entry.doc, score };
  });
  return scored.filter((entry) => entry.score > 0).sort((a, b2) => b2.score - a.score);
}

/* ------------------------------------------------------------- the answer -- */

export const SUGGESTIONS = {
  APPROVE: ['Should I pay this?', "Which PO does it draw on, and what's left on it?", 'Where did the total come from?', 'What happens to a rejected invoice?'],
  REVIEW: ['Should I pay this?', 'What would make this approvable?', 'What do I tell the vendor?', 'Why is the price tolerance 2%?'],
  REJECT: ['Should I pay this?', 'What do I tell the vendor?', 'Why was this rejected?', 'How are duplicates detected?'],
};

export const CAPABILITIES = [
  'anything about the invoice on screen: its fields, its rules, its PO, its ledger history, its verdict',
  'the policy: what any rule means, why the tolerances are set where they are, what each verdict implies for payment',
  'the product: how to run an invoice, what the stages do, what the dashboard shows, what happens to a rejected document, how duplicates are found',
];

const OUT_OF_RECORD = /\b(phone|mobile|contact|email|e mail|address|ifsc|account number|pan number|website|ceo|founder|credit limit|credit period|previous invoices|last year|salary|tax return|gst return)\b/;

/**
 * @param {string} question
 * @param {object} run     the record produced by runPipeline
 * @param {object} [data]  the loaded data (policy numbers); optional
 * @returns {{action:string, reason:string, evidence:string, cites:Array, refused:boolean, source:string|null, retrieved:string[]}}
 */
export function ask(question, run, data = null) {
  const trimmed = String(question || '').trim();

  if (!run) {
    return {
      action: 'Run an invoice first.',
      reason: 'I answer from the record of a run, so there is nothing to answer from yet.',
      evidence: '',
      cites: [],
      refused: true,
      source: null,
      retrieved: [],
    };
  }
  if (trimmed.length < 3) {
    return {
      action: 'Ask me anything about this invoice, the policy, or how Docket works.',
      reason: 'For example: "should I pay this?", "what does the price tolerance mean?", "what happens to a rejected invoice?".',
      evidence: '',
      cites: [],
      refused: true,
      source: null,
      retrieved: [],
    };
  }
  if (OUT_OF_RECORD.test(trimmed.toLowerCase())) {
    return {
      action: "That isn't in this run's record, so I won't guess.",
      reason:
        'This run holds the invoice fields, the vendor master entry, the purchase order and the ledger row, and the policy and product documentation. It holds no contact details or payment history beyond the ledger.',
      evidence: '',
      cites: [],
      refused: true,
      source: null,
      retrieved: [],
    };
  }

  const corpus = buildCorpus(run, data);
  const indexed = index(corpus);
  // "this", "it", "the invoice" point at the document in front of the clerk, so
  // the run's own documents outrank the generic policy and product pages.
  const pointsAtRun = /\b(this|it|its|the invoice|our invoice|the run|this one|the document)\b/i.test(trimmed);
  const ranked = bm25(indexed, trimmed)
    .map((entry) => ({ ...entry, score: pointsAtRun && entry.doc.source === 'run' ? entry.score * 1.6 : entry.score }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];

  // A floor rather than a relative cut-off: one strong document is enough to
  // answer, and a weak match on a single common word is not.
  if (!best || best.score < 1.2) {
    return {
      action: "That isn't in anything I can answer from, so I won't guess.",
      reason: `I answer from three places: ${CAPABILITIES.join('; ')}. Ask me something in one of those and I will cite what I used.`,
      evidence: '',
      cites: [],
      refused: true,
      source: null,
      retrieved: [],
    };
  }

  const chosen = [best];
  const second = ranked[1];
  if (second && second.score >= best.score * 0.7 && second.doc.source !== best.doc.source && second.doc.source !== 'product') chosen.push(second);

  const reason = chosen.map((entry) => entry.doc.say).join(' ');
  const cites = [];
  for (const entry of chosen) {
    for (const citation of entry.doc.cites || []) {
      if (!cites.some((existing) => existing.kind === citation.kind && existing.id === citation.id)) cites.push(citation);
    }
  }

  return {
    action: best.doc.action || 'Nothing to action.',
    reason,
    evidence: best.doc.evidence || '',
    cites,
    refused: false,
    source: best.doc.source,
    retrieved: chosen.map((entry) => entry.doc.id),
  };
}

/* ------------------------------------------------- optional, bring your key */

const MODEL_SYSTEM = `You are the assistant inside an invoice-approval tool, replying to an accounts-payable clerk.
You are given a question, documents retrieved from the tool, and an answer already composed from them.
Rewrite the answer so it reads naturally, keeping this shape: what to do, then why, then the evidence.
Use ONLY what the documents say. Never introduce a number, name, date or identifier that is not in them.
Never change a verdict or a rule id. If the documents do not answer the question, say exactly that and stop.
Under 80 words. No preamble, no bullet points.`;

export async function rephrase(question, grounded, facts, { apiKey, model = 'claude-3-5-haiku-latest' } = {}) {
  if (!apiKey) throw new Error('no key');
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: 340,
      system: MODEL_SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Question: ${question}\n\nRetrieved documents:\n${facts}\n\nComposed answer:\n${grounded}`,
        },
      ],
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`model call failed (${response.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  const data = await response.json();
  const text = (data.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
  if (!text) throw new Error('the model returned nothing');
  return text;
}

/** The documents a model may see: the retrieved ones, verbatim. */
export function factsFor(run, answer, question = '', data = null) {
  const corpus = buildCorpus(run, data);
  const wanted = answer.retrieved && answer.retrieved.length ? answer.retrieved : corpus.slice(0, 4).map((doc) => doc.id);
  return corpus
    .filter((doc) => wanted.includes(doc.id))
    .map((doc) => `- ${doc.title}: ${doc.say}`)
    .join('\n');
}
