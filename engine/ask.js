/**
 * Ask Docket — the AP clerk's help desk, grounded in one run.
 *
 * There is no model here. A question is matched to an intent, and the reply is
 * composed from values that already exist in the run record: the extracted
 * fields and the lines they came from, the rule results and their evidence, the
 * vendor and PO lookups, the ledger. That is the point: the app claims a
 * decision is defensible, so the assistant must never say anything the record
 * does not contain.
 *
 * Every reply has the same shape a good help desk uses:
 *   action   - what to do, in one line, first
 *   reason   - why, in one or two sentences
 *   evidence - the rule and the field it compared, on one line
 *
 * If the record does not answer the question, the reply says so and names what
 * it can answer. It does not guess, and it never invents a number.
 *
 * A bring-your-own-key field can rephrase a finished reply with a model. It is
 * off by default, optional, and only ever sees the facts already on screen.
 */

import { formatINR } from './money.js';
import { formatDate } from './dates.js';

const money = (value) => (typeof value === 'number' && Number.isFinite(value) ? formatINR(value) : '—');
const ruleOf = (run, id) => run.rules.find((rule) => rule.id === id);
const cite = (kind, id, label) => ({ kind, id, label });

/** Format one rule-evidence value for the evidence line. */
function show(item) {
  if (!item) return '';
  if (item.kind === 'money') return money(item.value);
  if (item.kind === 'rate') return `${Math.round(item.value * 100)}%`;
  return String(item.value);
}

/** "RULE · label value · label value" — the line a clerk can check. */
function evidenceLine(run, ruleId, limit = 2) {
  const rule = ruleOf(run, ruleId);
  if (!rule) return '';
  const items = rule.evidence.slice(0, limit).map((item) => `${item.label}: ${show(item)}`);
  return `${ruleId}${items.length ? ` · ${items.join(' · ')}` : ''}`;
}

function reply({ action, reason, evidence, cites = [] }) {
  return { action, reason, evidence, cites, refused: false };
}

/** Who a held invoice should go to, by the rule that held it. */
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

/* ------------------------------------------------------------------ intents */

function answerPay(run) {
  const amount = money(run.invoice.total);
  const rule = ruleOf(run, run.primaryRule);
  if (run.verdict === 'APPROVE') {
    return reply({
      action: `Pay it: ${amount}${run.po ? ` against ${run.po.poNumber}` : ''}.`,
      reason: `All ${run.rules.length} rules passed and ${run.primaryRule} carried the decision: ${run.primaryMessage}`,
      evidence: evidenceLine(run, 'PO_MATCH') || evidenceLine(run, run.primaryRule),
      cites: [cite('rule', 'PO_MATCH', 'PO_MATCH'), cite('rule', 'PO_BALANCE', 'PO_BALANCE')],
    });
  }
  if (run.verdict === 'REVIEW') {
    return reply({
      action: `Not yet. Hold ${amount} and send it to ${routeFor(run)}.`,
      reason: `${run.primaryRule} fired: ${run.primaryMessage}`,
      evidence: evidenceLine(run, run.primaryRule),
      cites: [cite('rule', run.primaryRule, run.primaryRule)],
    });
  }
  return reply({
    action: `No. Do not pay ${amount === '—' ? 'this one' : amount}.`,
    reason: `${run.primaryRule} fired: ${run.primaryMessage}`,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
  });
}

function answerVendorMessage(run) {
  const inv = run.invoice.invoiceNumber;
  const amount = money(run.invoice.total);
  const ref = inv ? `invoice ${inv}` : 'the invoice you sent';

  if (run.verdict === 'APPROVE') {
    return reply({
      action: 'Nothing to send. It has been approved for payment.',
      reason: `There is no query on this invoice: it matched ${run.po ? run.po.poNumber : 'its purchase order'} and cleared every rule.`,
      evidence: evidenceLine(run, 'PO_MATCH'),
      cites: [cite('rule', 'PO_MATCH', 'PO_MATCH')],
    });
  }

  const drafts = {
    DUPLICATE_INVOICE: `Hello — we have ${ref} for ${amount} on file already${run.duplicate.record && run.duplicate.record.postedOn ? `, posted ${formatDate(run.duplicate.record.postedOn)}` : ''}. If this is a second copy, nothing further is needed. If it is a different invoice, please resend it with the invoice number we do not have yet.`,
    VENDOR_NOT_APPROVED: `Hello — we do not have an approved vendor record for ${run.invoice.vendorName || 'your company'} yet, so we cannot process ${ref} for ${amount}. Please contact our procurement team to complete vendor onboarding.`,
    NOT_AN_INVOICE: `Hello — the document we received${run.invoice.invoiceNumber ? ` (${run.invoice.invoiceNumber})` : ''} is a delivery challan, not a tax invoice, so there is nothing to pay on it. Please send the tax invoice for these goods.`,
    MISSING_REQUIRED_FIELD: `Hello — we cannot post ${ref} because it is missing ${missingFields(run)}. Could you resend it with that on it? Everything else on it reads correctly.`,
    PRICE_VARIANCE: `Hello — ${ref} bills ${priceLine(run)} against ${run.po ? run.po.poNumber : 'our purchase order'}. Could you confirm the rate change, or rebill at the agreed rate?`,
    PO_QUANTITY_EXCEEDED: `Hello — ${ref} covers more units than ${run.po ? run.po.poNumber : 'the purchase order'} still allows. Could you check the quantity and rebill the authorised balance?`,
    PO_OVER_BILLED: `Hello — ${ref} takes ${run.po ? run.po.poNumber : 'the purchase order'} past its approved value. We need a PO amendment or a credit note before this can be paid.`,
    ARITHMETIC_MISMATCH: `Hello — the figures on ${ref} do not add up to the total printed on it. Could you check and reissue it?`,
    GSTIN_MISMATCH: `Hello — the GSTIN on ${ref} does not match the GSTIN we hold for your company. Could you confirm which is correct and reissue if needed?`,
    NO_PO_FOUND: `Hello — we cannot find a purchase order behind ${ref} for ${amount}. Could you quote the PO number on it, or we will need our requester to approve it first.`,
  };

  const body = drafts[run.primaryRule] || `Hello — we are holding ${ref} for ${amount} while we check it. We will come back to you shortly.`;
  return reply({
    action: 'Send this:',
    reason: body,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
  });
}

function missingFields(run) {
  const labels = { invoiceNumber: 'an invoice number', invoiceDate: 'an invoice date', total: 'a payable total' };
  const missing = ['invoiceNumber', 'invoiceDate', 'total'].filter((key) => !run.invoice[key]).map((key) => labels[key]);
  return missing.join(' and ') || 'a required field';
}

function priceLine(run) {
  const rule = ruleOf(run, 'PRICE_TOLERANCE');
  const item = rule && rule.evidence.find((entry) => entry.ok === false);
  if (item) return `${show(item)} against ${show(item.expected)}`;
  return 'a rate above the agreed one';
}

function answerTwice(run) {
  if (run.duplicate.found) {
    const record = run.duplicate.record;
    return reply({
      action: 'They are right: it is already on file. Nothing to pay on this copy.',
      reason: `${record.invoiceNumber} for ${money(record.total)} is already in the ${run.duplicate.source}${record.postedOn ? `, posted ${formatDate(record.postedOn)}${record.journal ? ` (journal ${record.journal})` : ''}` : ''}. Ask which invoice number the second one carries if they believe it is a different invoice.`,
      evidence: evidenceLine(run, 'DUPLICATE_INVOICE'),
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
    });
  }
  if (!run.invoice.invoiceNumber) {
    return reply({
      action: 'Ask them for the invoice number on both copies.',
      reason: 'This document has no invoice number, so there is nothing to match against the ledger, which is one of the reasons it is being held.',
      evidence: evidenceLine(run, 'DUPLICATE_INVOICE') || evidenceLine(run, 'REQUIRED_FIELDS'),
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE'), cite('rule', 'REQUIRED_FIELDS', 'REQUIRED_FIELDS')],
    });
  }
  return reply({
    action: 'Tell them only one copy has arrived, and pay nothing twice.',
    reason: `The ledger has no earlier ${run.invoice.invoiceNumber} from this vendor, so there is one invoice on our side, not two. Ask for the invoice number and date of the copy they mean and it can be checked against the ledger.`,
    evidence: evidenceLine(run, 'DUPLICATE_INVOICE'),
    cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
  });
}

function answerWho(run) {
  const route = routeFor(run);
  if (run.verdict === 'APPROVE') {
    return reply({
      action: 'Nobody needs to look at it. It posts.',
      reason: `Every rule passed, so there is no exception to route. ${run.nextAction}`,
      evidence: evidenceLine(run, 'PO_MATCH'),
      cites: [cite('rule', run.primaryRule, run.primaryRule)],
    });
  }
  return reply({
    action: `Send it to ${route}.`,
    reason: `${run.primaryRule} is what stopped it, and that is the desk that can clear it: ${run.primaryMessage}`,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
  });
}

function answerWhy(run) {
  const rule = ruleOf(run, run.primaryRule);
  const action =
    run.verdict === 'APPROVE'
      ? `Nothing to fix: it is approved.`
      : run.verdict === 'REVIEW'
        ? `Hold it and let ${routeFor(run)} clear it.`
        : `Do not pay it. Return it to the vendor.`;
  const reason =
    run.verdict === 'APPROVE'
      ? `Every rule passed; ${run.primaryRule} carried the decision. ${run.primaryMessage}`
      : `${run.primaryRule}: ${run.primaryMessage}`;
  return reply({
    action,
    reason,
    evidence: evidenceLine(run, rule.id, 3),
    cites: [cite('rule', rule.id, rule.id), ...(run.supporting || []).map((entry) => cite('rule', entry.id, entry.id))],
  });
}

function answerFix(run) {
  if (run.verdict === 'APPROVE') {
    return reply({
      action: 'Nothing: it already clears every rule.',
      reason: `${run.rules.length} rules ran, ${run.tally.pass} passed${run.tally.na ? ` and ${run.tally.na} could not run` : ''}. ${run.nextAction}`,
      evidence: evidenceLine(run, run.primaryRule),
      cites: [cite('rule', run.primaryRule, run.primaryRule)],
    });
  }
  const blockers = run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn');
  const list = blockers.map((rule, index) => `(${index + 1}) ${rule.flags[0] || rule.id}: ${rule.message}`).join(' ');
  return reply({
    action: blockers.length === 1 ? 'One thing has to change before it can be paid.' : `${blockers.length} things have to change before it can be paid.`,
    reason: `${list} ${run.nextAction}`,
    evidence: evidenceLine(run, blockers[0].id),
    cites: blockers.map((rule) => cite('rule', rule.id, rule.id)),
  });
}

function answerPo(run) {
  if (!run.po) {
    return reply({
      action: 'Do not post it: get a purchase order behind it first.',
      reason: `${run.poMatch.method}. Without one there is nothing to check the price, the quantity or the budget against.`,
      evidence: evidenceLine(run, 'PO_MATCH'),
      cites: [cite('rule', 'PO_MATCH', 'PO_MATCH')],
    });
  }
  const before = ruleOf(run, 'PO_BALANCE') ? ruleOf(run, 'PO_BALANCE').evidence.find((e) => e.label === 'PO value (before tax)') : null;
  const after = ruleOf(run, 'PO_BALANCE') ? ruleOf(run, 'PO_BALANCE').evidence.find((e) => e.label === 'PO value after posting') : null;
  const already = ruleOf(run, 'PO_BALANCE') ? ruleOf(run, 'PO_BALANCE').evidence.find((e) => e.label === 'Already billed') : null;
  const poNet = before ? before.value : run.po.net;
  const afterNet = after ? after.value : null;
  const billed = already ? already.value : run.billing.net;
  const remaining = afterNet === null ? null : poNet - afterNet;

  return reply({
    action: `Post it against ${run.po.poNumber}.`,
    reason: `${run.po.poNumber} was requested by ${run.po.requestedBy} for ${money(run.po.net)} before tax (${money(run.po.gross)} with GST), and ${run.billing.count ? `${run.billing.count} invoice${run.billing.count === 1 ? '' : 's'} worth ${money(billed)} net ${run.billing.count === 1 ? 'is' : 'are'} already posted against it` : 'nothing had been billed against it before this run'}. This one takes it to ${money(afterNet)}${remaining !== null ? `, leaving ${money(remaining)} uncommitted` : ''}. The match was found by ${run.poMatch.method}.`,
    evidence: evidenceLine(run, 'PO_BALANCE', 3),
    cites: [cite('rule', 'PO_MATCH', 'PO_MATCH'), cite('rule', 'PO_BALANCE', 'PO_BALANCE')],
  });
}

function answerTotal(run) {
  const field = run.invoice.fields.total;
  if (!field) {
    return reply({
      action: 'Do not post it: there is no payable total on the page.',
      reason: 'No line on the document carries a total, which is why REQUIRED_FIELDS caught it.',
      evidence: evidenceLine(run, 'REQUIRED_FIELDS'),
      cites: [cite('rule', 'REQUIRED_FIELDS', 'REQUIRED_FIELDS'), cite('stage', 'extract', 'extract stage')],
    });
  }
  const net = run.invoice.fields.net;
  let reason = `The total ${money(field.value)} was read from the line "${field.line}".`;
  if (run.invoice.taxBundled) {
    reason += ` There is no separate GST line, so the taxable value was derived, not read: ${money(run.invoice.net)} at ${Math.round((run.invoice.declaredRate || 0.18) * 100)}% GST inside the prices.`;
  } else if (net) {
    reason += ` Taxable value ${money(run.invoice.net)} came from "${net.line}", with GST ${money(run.invoice.taxTotal)} between the two.`;
  }
  const arithmetic = ruleOf(run, 'ARITHMETIC');
  if (arithmetic) reason += ` ${arithmetic.status === 'pass' ? 'The arithmetic reconciles.' : arithmetic.message}`;
  return reply({
    action: run.invoice.taxBundled ? 'Take the taxable value as the derived figure, not the printed total.' : 'Take the total as printed.',
    reason,
    evidence: evidenceLine(run, 'ARITHMETIC') || `total · ${money(field.value)}`,
    cites: [cite('field', 'total', 'total'), cite('rule', 'ARITHMETIC', 'ARITHMETIC')],
  });
}

function answerDuplicate(run) {
  if (!run.invoice.invoiceNumber) {
    return reply({
      action: 'Nothing can be checked until the invoice number is on it.',
      reason: 'There is no invoice number on this document, so it cannot be compared with the ledger at all. That is recorded as not applicable, not as a pass.',
      evidence: evidenceLine(run, 'DUPLICATE_INVOICE') || evidenceLine(run, 'REQUIRED_FIELDS'),
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
    });
  }
  if (run.duplicate.found) {
    const record = run.duplicate.record;
    return reply({
      action: 'Do not pay it: it is already on file.',
      reason: `${record.invoiceNumber} for ${money(record.total)} is in the ${run.duplicate.source}${record.postedOn ? `, posted ${formatDate(record.postedOn)}${record.journal ? ` (journal ${record.journal})` : ''}` : ''}. Same vendor, same invoice number; only the filename differs, which is why the check uses a fingerprint rather than the file name.`,
      evidence: evidenceLine(run, 'DUPLICATE_INVOICE'),
      cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
    });
  }
  return reply({
    action: 'It is not a duplicate. Nothing to do on that count.',
    reason: `There is no earlier ${run.invoice.invoiceNumber} from this vendor in the AP ledger, which is what the duplicate check reads.`,
    evidence: evidenceLine(run, 'DUPLICATE_INVOICE'),
    cites: [cite('rule', 'DUPLICATE_INVOICE', 'DUPLICATE_INVOICE')],
  });
}

function answerVendor(run) {
  if (!run.vendor) {
    return reply({
      action: 'Do not pay it. Send it to procurement for vendor onboarding.',
      reason: `${run.invoice.vendorName || 'This vendor'} has no record on the approved vendor master. The GSTIN may be well formed, but no company, bank account or tax registration has been verified for it.`,
      evidence: evidenceLine(run, 'VENDOR_APPROVED'),
      cites: [cite('rule', 'VENDOR_APPROVED', 'VENDOR_APPROVED'), cite('rule', 'GSTIN_VALID', 'GSTIN_VALID')],
    });
  }
  const gstin = ruleOf(run, 'GSTIN_VALID');
  return reply({
    action: `Pay ${run.vendor.name.split(' ').slice(0, 2).join(' ')} on ${run.vendor.paymentTerms}.`,
    reason: `${run.vendor.name} (${run.vendor.id}), ${run.vendor.category}, approved since ${formatDate(run.vendor.approvedOn)}. Found by ${run.vendorMatch.method}. ${gstin ? gstin.message : ''}${run.vendorMatch.repaired ? ` The OCR read ${run.vendorMatch.repaired.read}; it was matched to the master value ${run.vendorMatch.repaired.matched}.` : ''}`,
    evidence: evidenceLine(run, 'GSTIN_MATCH'),
    cites: [cite('rule', 'VENDOR_APPROVED', 'VENDOR_APPROVED'), cite('rule', 'GSTIN_MATCH', 'GSTIN_MATCH')],
  });
}

function answerTax(run) {
  if (run.invoice.taxBundled) {
    return reply({
      action: 'Read the prices as GST-inclusive, and use the derived taxable value.',
      reason: `There is no separate GST line. At ${Math.round((run.invoice.declaredRate || 0.18) * 100)}% the taxable value is ${money(run.invoice.net)} and the tax inside the price is ${money((run.invoice.total || 0) - (run.invoice.net || 0))}. Reading the printed total as the taxable value would have overpaid the tax.`,
      evidence: evidenceLine(run, 'TAX_TREATMENT'),
      cites: [cite('rule', 'TAX_TREATMENT', 'TAX_TREATMENT'), cite('field', 'net', 'taxable value')],
    });
  }
  if (!run.invoice.taxTotal) {
    return reply({
      action: 'Nothing to reclaim: no GST is charged on this document.',
      reason: 'It carries no tax line and none is declared as included, which fits it not being a tax invoice.',
      evidence: evidenceLine(run, 'TAX_TREATMENT'),
      cites: [cite('rule', 'TAX_TREATMENT', 'TAX_TREATMENT')],
    });
  }
  return reply({
    action: 'Take the GST as printed and reclaim it against the GSTIN on the invoice.',
    reason: `GST ${money(run.invoice.taxTotal)} on a taxable value of ${money(run.invoice.net)}: CGST ${money(run.invoice.taxes.cgst || 0)}, SGST ${money(run.invoice.taxes.sgst || 0)}${run.invoice.taxes.igst ? `, IGST ${money(run.invoice.taxes.igst)}` : ''}.`,
    evidence: evidenceLine(run, 'TAX_TREATMENT'),
    cites: [cite('rule', 'TAX_TREATMENT', 'TAX_TREATMENT')],
  });
}

function answerReading(run) {
  const rule = ruleOf(run, 'EXTRACTION_CONFIDENCE');
  const floorItem = rule && rule.evidence.find((item) => item.label === 'OCR confidence');
  return reply({
    action: run.ocrUsed
      ? `Trust the extraction, but know it came from OCR at ${run.ocrConfidence}%.`
      : 'Trust the extraction: it was read from the text layer, not guessed from an image.',
    reason: `${run.ocrUsed ? `The page had no text layer, so it was rendered and read by OCR at ${run.ocrConfidence}% against a ${floorItem && floorItem.expected ? floorItem.expected.value : 60}% floor.` : 'The PDF carries its own text, so every character is exactly as the sender wrote it.'} ${run.fieldCount} of ${run.keyFieldCount} key fields were found across ${run.pageCount} page${run.pageCount === 1 ? '' : 's'}.`,
    evidence: evidenceLine(run, 'EXTRACTION_CONFIDENCE'),
    cites: [cite('rule', 'EXTRACTION_CONFIDENCE', 'EXTRACTION_CONFIDENCE'), cite('stage', 'read', 'read stage')],
  });
}

function answerRules(run) {
  const by = (status) => run.rules.filter((rule) => rule.status === status).map((rule) => rule.id);
  const parts = [`${run.rules.length} rules ran, in this order: ${run.rules.map((rule) => rule.id).join(', ')}.`];
  if (by('fail').length) parts.push(`Failed: ${by('fail').join(', ')}.`);
  if (by('warn').length) parts.push(`Warned: ${by('warn').join(', ')}.`);
  if (by('na').length) parts.push(`Not applicable: ${by('na').join(', ')}.`);
  return reply({
    action: `Nothing to action here: the rules are on the page below.`,
    reason: parts.join(' '),
    evidence: `pass ${run.tally.pass} · warn ${run.tally.warn} · fail ${run.tally.fail} · n/a ${run.tally.na}`,
    cites: [cite('stage', 'rules', 'rules stage')],
  });
}

function answerQuantity(run) {
  const rule = ruleOf(run, 'PO_QUANTITY');
  if (!rule || rule.status === 'na') {
    return reply({
      action: 'Nothing to check on quantity.',
      reason: rule ? rule.message : 'There is no PO quantity to compare against.',
      evidence: evidenceLine(run, 'PO_QUANTITY'),
      cites: [cite('rule', 'PO_QUANTITY', 'PO_QUANTITY')],
    });
  }
  return reply({
    action: rule.status === 'pass' ? 'The quantity is within what the PO allows.' : 'Do not pay the excess: confirm the quantity or amend the PO.',
    reason: rule.message,
    evidence: evidenceLine(run, 'PO_QUANTITY', 3),
    cites: [cite('rule', 'PO_QUANTITY', 'PO_QUANTITY'), cite('rule', 'PO_BALANCE', 'PO_BALANCE')],
  });
}

function answerNext(run) {
  return reply({
    action: run.nextAction,
    reason: run.verdict === 'APPROVE' ? 'Everything passed, so there is nothing to clear.' : `${run.primaryRule}: ${run.primaryMessage}`,
    evidence: evidenceLine(run, run.primaryRule),
    cites: [cite('rule', run.primaryRule, run.primaryRule)],
  });
}

function answerDate(run) {
  const parts = [];
  if (run.invoice.invoiceDate) parts.push(`The invoice is dated ${formatDate(run.invoice.invoiceDate)}.`);
  else parts.push('No invoice date was read, which is one of the required fields.');
  if (run.po) parts.push(`${run.po.poNumber} was issued ${formatDate(run.po.issuedOn)}.`);
  if (run.vendor) parts.push(`Payment terms for this vendor are ${run.vendor.paymentTerms}.`);
  return reply({
    action: 'Nothing to action on dates.',
    reason: parts.join(' '),
    evidence: evidenceLine(run, 'REQUIRED_FIELDS') || `invoice date · ${run.invoice.invoiceDate || 'not found'}`,
    cites: [cite('field', 'invoiceDate', 'invoice date')],
  });
}

/* -------------------------------------------------------------- the matcher */

const INTENTS = [
  {
    id: 'pay',
    keywords: { 'should i pay': 5, 'do i pay': 5, 'can i pay': 5, 'is it ok to pay': 5, 'shall i pay': 5, pay: 2, 'pay this': 3, 'pay it': 3, 'approve it': 2 },
    run: answerPay,
  },
  {
    id: 'vendor-message',
    keywords: { 'what do i tell': 5, 'tell the vendor': 5, 'say to the vendor': 5, 'message to the vendor': 5, 'what should i say': 5, 'reply to the vendor': 5, 'write to the vendor': 5, tell: 1, say: 1 },
    run: answerVendorMessage,
  },
  {
    id: 'twice',
    keywords: { twice: 3, 'sent it twice': 5, 'two copies': 4, 'says they sent': 4, 'says it was sent': 4, 'duplicate claim': 4 },
    run: answerTwice,
  },
  {
    id: 'who',
    keywords: { 'who should': 4, 'who needs': 3, 'who looks': 3, 'who approves': 4, route: 3, escalate: 3, 'look at it': 3, 'goes to': 2 },
    run: answerWho,
  },
  {
    id: 'fix',
    keywords: { 'what would make': 5, approvable: 4, 'make it': 2, fix: 2, 'what needs': 3, unblock: 3, 'to approve': 3, change: 1 },
    run: answerFix,
  },
  {
    id: 'why',
    keywords: { why: 3, reason: 2, explain: 2, decided: 2, decision: 2, rejected: 2, reject: 1, approved: 2, held: 2, 'held it back': 4, 'which rule': 3, fired: 2 },
    run: answerWhy,
  },
  {
    id: 'po',
    keywords: { po: 2, 'purchase order': 3, remaining: 2, left: 2, balance: 2, budget: 1, committed: 1, 'draws on': 3, match: 1, matched: 1, 'how much is left': 5 },
    run: answerPo,
  },
  {
    id: 'total',
    keywords: { total: 2, amount: 1, 'how much': 2, taxable: 2, sum: 1, 'come from': 3, computed: 2, calculated: 2, 'add up': 2 },
    run: answerTotal,
  },
  {
    id: 'duplicate',
    keywords: { duplicate: 3, 'already paid': 3, 'paid before': 3, 'seen before': 3, 'same invoice': 2 },
    run: answerDuplicate,
  },
  {
    id: 'vendor',
    keywords: { vendor: 2, supplier: 2, 'who is': 3, approved: 1, gstin: 2, onboarded: 2, company: 1 },
    run: answerVendor,
  },
  {
    id: 'tax',
    keywords: { tax: 2, gst: 2, cgst: 2, sgst: 2, igst: 2, inclusive: 2, bundled: 2, embedded: 1 },
    run: answerTax,
  },
  {
    id: 'reading',
    keywords: { ocr: 3, scan: 2, scanned: 3, confidence: 2, 'how was it read': 4, image: 2, 'text layer': 3 },
    run: answerReading,
  },
  {
    id: 'rules',
    keywords: { rules: 2, checks: 2, checked: 2, policy: 2, 'what did you check': 4, 'which rules': 4 },
    run: answerRules,
  },
  {
    id: 'quantity',
    keywords: { quantity: 2, quantities: 2, units: 2, consignments: 2, 'how many': 2, ordered: 2 },
    run: answerQuantity,
  },
  {
    id: 'next',
    keywords: { next: 2, 'what happens': 4, 'what do i do': 4, action: 1, proceed: 1 },
    run: answerNext,
  },
  {
    id: 'date',
    keywords: { date: 2, dated: 2, due: 2, issued: 2 },
    run: answerDate,
  },
];

/** Starter questions, both families, chosen by the verdict. */
export const SUGGESTIONS = {
  APPROVE: ['Should I pay this?', "Which PO does it draw on, and what's left on it?", 'Where did the total come from?', 'Is this a duplicate of anything?'],
  REVIEW: ['Should I pay this?', 'What would make this approvable?', 'What do I tell the vendor?', 'Who should look at it?'],
  REJECT: ['Should I pay this?', 'What do I tell the vendor?', 'Why was this rejected?', 'Is this a duplicate of anything?'],
};

export const CAPABILITIES = [
  'whether to pay it and what to do next',
  'why this verdict, and which rule decided it',
  'the PO behind it and what is left on that PO',
  'where each number came from',
  'whether it duplicates anything already posted',
  'the vendor, its GSTIN and its terms',
  'how tax was read',
  'how the page was read, text layer or OCR',
  'which rules ran and which could not',
  'what to tell the vendor',
  'who should look at it',
];

function score(question, keywords) {
  const text = ` ${question.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()} `;
  let total = 0;
  for (const [keyword, weight] of Object.entries(keywords)) {
    if (text.includes(` ${keyword} `) || (keyword.includes(' ') && text.includes(keyword))) total += weight;
  }
  return total;
}

/**
 * @param {string} question
 * @param {object} run the record produced by runPipeline
 * @returns {{action:string, reason:string, evidence:string, cites:Array, refused:boolean, intent:string|null}}
 */
export function ask(question, run) {
  const trimmed = String(question || '').trim();
  if (!run) {
    return { action: 'Run an invoice first.', reason: 'I answer from the record of a run, and there is no run on screen.', evidence: '', cites: [], refused: true, intent: null };
  }
  if (trimmed.length < 3) {
    return { action: 'Ask me something about this invoice.', reason: 'Short questions work best, like "should I pay this?" or "what do I tell the vendor?".', evidence: '', cites: [], refused: true, intent: null };
  }

  // Some questions mention a topic this run knows about but ask for a kind of
  // fact it never holds (a phone number, an email, a bank account). Matching the
  // topic would produce a confident non-answer, so those are refused up front.
  const OUT_OF_RECORD = /\b(phone|mobile|contact|email|e mail|address|ifsc|account number|pan number|website|ceo|founder|filing|credit limit|credit period|previous invoices|last year)\b/;
  if (OUT_OF_RECORD.test(trimmed.toLowerCase())) {
    return {
      action: "That isn't in this run's record, so I won't guess.",
      reason:
        'This run holds the invoice fields, the vendor master entry, the purchase order and the ledger row, and nothing else. Ask me about the decision, the PO, the numbers, or what to do next.',
      evidence: '',
      cites: [],
      refused: true,
      intent: null,
    };
  }

  const scored = INTENTS.map((intent) => ({ intent, total: score(trimmed, intent.keywords) })).sort((a, b) => b.total - a.total);
  const best = scored[0];

  if (!best || best.total < 2) {
    return {
      action: "That isn't in this run's record, so I won't guess.",
      reason: `I can only answer from what this run produced: ${CAPABILITIES.slice(0, -1).join(', ')}, and ${CAPABILITIES.slice(-1)}. Ask me one of those and I will cite the rule or field I used.`,
      evidence: '',
      cites: [],
      refused: true,
      intent: null,
    };
  }

  const answer = best.intent.run(run);
  return { ...answer, intent: best.intent.id };
}

/* ------------------------------------------------- optional, bring your key */

const MODEL_SYSTEM = `You are the assistant inside an invoice-approval tool, replying to an accounts-payable clerk.
You are given a question, facts taken from one processed invoice, and an answer already composed from those facts.
Rewrite that answer so it reads naturally, keeping this shape: what to do, then why, then the evidence.
Never introduce a number, name, date or identifier that is not in the facts. Never change a verdict or a rule id.
If the facts do not answer the question, say exactly that and stop. Under 80 words. No preamble, no bullet points.`;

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
          content: `Question: ${question}\n\nFacts from the run record:\n${facts}\n\nComposed answer:\n${grounded}`,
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

/** The facts block handed to the model: only what the record already says. */
export function factsFor(run, answer) {
  const fired = run.rules.filter((rule) => rule.status === 'fail' || rule.status === 'warn');
  return [
    `Verdict: ${run.verdict} (decided by ${run.primaryRule})`,
    `Vendor: ${run.vendor ? run.vendor.name : run.invoice.vendorName || 'unknown'}`,
    `Invoice number: ${run.invoice.invoiceNumber || 'not found'}`,
    `Invoice date: ${run.invoice.invoiceDate || 'not found'}`,
    `Purchase order: ${run.po ? run.po.poNumber : 'none matched'}`,
    `Taxable value: ${money(run.invoice.net)}`,
    `Total: ${money(run.invoice.total)}`,
    `Rules that fired: ${fired.length ? fired.map((rule) => `${rule.id}: ${rule.message}`).join(' | ') : 'none'}`,
    `Next action: ${run.nextAction}`,
    `Composed answer: ${answer.action} ${answer.reason}`,
  ].join('\n');
}
