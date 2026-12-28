/**
 * Matching: vendor master, purchase order, duplicate check, and what has
 * already been billed against a PO.
 *
 * Two decisions live here that a reviewer will ask about:
 *  - an invoice with no PO number may still be matched, but only when exactly
 *    one open PO for that vendor fits the amount. Anything else is a human's
 *    problem, not a guess.
 *  - a duplicate is a content fingerprint (vendor + invoice number + total),
 *    never a filename.
 */

import { round2 } from './money.js';
import { editDistance, validateGstin } from './gstin.js';

const NAME_NOISE = /\b(pvt|private|ltd|limited|llp|inc|co|company|india|enterprises?|services?|works|and|&)\b/g;

export function normaliseName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(NAME_NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(name) {
  return new Set(normaliseName(name).split(' ').filter(Boolean));
}

export function nameSimilarity(a, b) {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared += 1;
  return shared / Math.max(ta.size, tb.size);
}

/** PO references are compared on letters and digits only, with P0 repaired to PO. */
export function poKey(reference) {
  if (!reference) return null;
  const raw = String(reference).toUpperCase().replace(/[^0-9A-Z]/g, '');
  return raw.replace(/^P0/, 'PO');
}

export function invoiceKey(reference) {
  return String(reference || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

/**
 * Find the vendor behind an invoice.
 * GSTIN first: it is a stronger identifier than a trading name. The name is the
 * fallback, and an OCR slip in the GSTIN is repaired only when it lands exactly
 * one character away from a known vendor's GSTIN.
 */
export function matchVendor(invoice, vendors) {
  const gstinCheck = validateGstin(invoice.vendorGstin);
  if (gstinCheck.ok) {
    const exact = vendors.find((v) => v.gstin === gstinCheck.value);
    if (exact) return { vendor: exact, method: 'GSTIN matches the vendor master', confidence: 'exact', gstinCheck };
  }

  if (invoice.vendorGstin) {
    const near = vendors
      .map((v) => ({ vendor: v, distance: editDistance(invoice.vendorGstin, v.gstin) }))
      .filter((row) => row.distance === 1);
    if (near.length === 1 && invoice.ocrUsed) {
      return {
        vendor: near[0].vendor,
        method: 'OCR read a GSTIN one character off the vendor master',
        confidence: 'repaired',
        gstinCheck,
        repaired: { read: invoice.vendorGstin, matched: near[0].vendor.gstin },
      };
    }
  }

  const scored = vendors
    .map((v) => ({ vendor: v, score: nameSimilarity(invoice.vendorName, v.name) }))
    .sort((a, b) => b.score - a.score);

  if (scored.length && scored[0].score >= 0.6) {
    return {
      vendor: scored[0].vendor,
      method: `name match (${Math.round(scored[0].score * 100)}% of the vendor's name tokens)`,
      confidence: 'name',
      gstinCheck,
      alternatives: scored.slice(1, 3).filter((row) => row.score > 0.3),
    };
  }

  return { vendor: null, method: 'no vendor on the master matches this invoice', confidence: 'none', gstinCheck, alternatives: scored.slice(0, 3).filter((row) => row.score > 0.3) };
}

/** What has already been billed against a PO, from the AP ledger. */
export function billedAgainst(poNumber, postedInvoices) {
  const rows = postedInvoices.filter((invoice) => invoice.poNumber === poNumber);
  const net = round2(rows.reduce((sum, row) => sum + (row.net || 0), 0));
  const qtyByHsn = {};
  for (const row of rows) {
    for (const line of row.lines || []) {
      qtyByHsn[line.hsn] = (qtyByHsn[line.hsn] || 0) + Number(line.qty || 0);
    }
  }
  return { invoices: rows, net, qtyByHsn, count: rows.length };
}

export function poValueTolerance(po, policy) {
  const pct = policy.priceTolerancePct ?? 0.02;
  const floor = policy.priceToleranceFloor ?? 500;
  return Math.max(round2(po.net * pct), floor);
}

/**
 * Match an invoice to a purchase order.
 * Explicit reference wins. Without one, the match is inferred only when exactly
 * one open PO for the vendor fits the amount.
 */
export function matchPurchaseOrder(invoice, vendor, { purchaseOrders, postedInvoices, policy }) {
  if (!vendor) return { po: null, method: 'no vendor, so no PO to look for', candidates: [] };

  const openPos = purchaseOrders.filter((po) => po.vendorId === vendor.id);

  if (invoice.poRef) {
    const key = poKey(invoice.poRef);
    const po = openPos.find((candidate) => poKey(candidate.poNumber) === key);
    if (po) {
      return {
        po,
        method: 'PO number printed on the invoice',
        matchType: 'explicit',
        candidates: openPos,
        vendorMismatch: false,
      };
    }
    const anywhere = purchaseOrders.find((candidate) => poKey(candidate.poNumber) === key);
    if (anywhere) {
      return {
        po: anywhere,
        method: 'PO number printed on the invoice',
        matchType: 'explicit',
        candidates: openPos,
        vendorMismatch: anywhere.vendorId !== vendor.id,
      };
    }
    return { po: null, method: 'the PO number on the invoice is not on the purchase order master', matchType: 'explicit-missing', candidates: openPos };
  }

  // No reference: infer from vendor and amount.
  const toleranceOf = (po) => poValueTolerance(po, policy);
  const fits = openPos.filter((po) => {
    const tolerance = toleranceOf(po);
    const againstGross = invoice.total !== null && Math.abs(po.gross - invoice.total) <= tolerance;
    const againstNet = invoice.net !== null && Math.abs(po.net - invoice.net) <= tolerance;
    return againstGross || againstNet;
  });

  if (fits.length === 1) {
    return {
      po: fits[0],
      method: `inferred: the only open PO for this vendor that fits ₹${invoice.total?.toFixed(2)}`,
      matchType: 'inferred',
      candidates: openPos,
      considered: openPos.length,
    };
  }
  return {
    po: null,
    method: fits.length
      ? `${fits.length} open POs for this vendor fit the amount, so the match is ambiguous`
      : 'no open PO for this vendor fits the amount',
    matchType: fits.length ? 'ambiguous' : 'none',
    candidates: openPos,
    considered: openPos.length,
  };
}

/** vendor + invoice number + total, with the filename deliberately absent. */
export function fingerprint(invoice, vendor) {
  if (!invoice.invoiceNumber || invoice.total === null) return null;
  return [vendor ? vendor.id : normaliseName(invoice.vendorName), invoiceKey(invoice.invoiceNumber), invoice.total.toFixed(2)].join('|');
}

/**
 * Look for the same invoice already in the ledger, or already decided in this
 * session. A match on invoice number plus vendor is enough; the total is only
 * used to explain a difference.
 */
export function findDuplicate(invoice, vendor, { postedInvoices, history }) {
  if (!invoice.invoiceNumber) return { found: false, reason: 'no invoice number, so nothing to compare' };

  const key = invoiceKey(invoice.invoiceNumber);
  const vendorKey = vendor ? vendor.id : normaliseName(invoice.vendorName);

  const ledgerHit = postedInvoices.find(
    (row) => invoiceKey(row.invoiceNumber) === key && (row.vendorId === vendorKey || normaliseName(row.vendorName) === normaliseName(invoice.vendorName)),
  );
  if (ledgerHit) {
    return { found: true, source: 'AP ledger', record: ledgerHit };
  }

  const runHit = (history || []).find(
    (run) => run.invoiceNumber && invoiceKey(run.invoiceNumber) === key && run.vendorName === (vendor ? vendor.name : invoice.vendorName) && run.verdict !== 'REJECT',
  );
  if (runHit) {
    return { found: true, source: 'earlier run in this session', record: runHit };
  }

  return { found: false };
}
