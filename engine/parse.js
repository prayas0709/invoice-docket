/**
 * Turning page text into invoice fields.
 *
 * The input is a list of reconstructed lines (see extract.js): for a text-layer
 * PDF these are text runs grouped by their y position, for a scan they are the
 * lines OCR returned. Everything below works on that one shape, so a scanned
 * invoice and a digital one go through the same parser.
 *
 * Every field keeps the line it was read from. That is what the evidence view
 * shows: not "we found a total", but "we read 1,46,320.00 from this line".
 */

import { parseAmount } from './money.js';
import { parseDate } from './dates.js';
import { normaliseGstin } from './gstin.js';

const TITLE_WORDS = /^(tax\s+invoice|invoice|bill|delivery\s+challan|challan|proforma\s+invoice|original\s+for\s+recipient)$/i;

const INVOICE_NUMBER_PATTERNS = [
  /^(?:tax\s+)?invoice\s*(?:no\.?|number|num|#)\s*[:.\-]?\s*(.+)$/i,
  /^(?:bill|inv)\s*(?:no\.?|number|num|#)\s*[:.\-]?\s*(.+)$/i,
  /^invoice\s*[:#]\s*(.+)$/i,
];

const DATE_PATTERNS = [
  /^(?:invoice|bill)\s*date\s*[:.\-]?\s*(.+)$/i,
  /^dated\s*[:.\-]?\s*(.+)$/i,
  /^date\s*[:.\-]?\s*(.+)$/i,
];

const PO_PATTERNS = [
  /^(?:purchase\s+order|p\.?o\.?)\s*(?:no\.?|number|num|#|ref(?:erence)?)?\s*[:.\-]?\s*(.+)$/i,
  /^(?:our|against|your)\s+(?:purchase\s+order|p\.?o\.?)\s*(?:no\.?|number|ref(?:erence)?)?\s*[:.\-]?\s*(.+)$/i,
  /^(?:order|po)\s*ref(?:erence)?\s*[:.\-]?\s*(.+)$/i,
];

const NET_PATTERNS = [
  /^(?:taxable\s+value|taxable\s+amount|net\s+amount|basic\s+value|basic\s+amount)\b/i,
  /^sub\s*-?\s*total\b/i,
];

const TOTAL_PATTERNS = [
  /^(?:grand\s+total|invoice\s+total|total\s+amount|amount\s+payable|amount\s+due|net\s+payable)\b/i,
  /^total\s*\(?\s*incl/i,
  /^total\b/i,
];

const TAX_PATTERNS = [
  { kind: 'cgst', re: /^(?:cgst|central\s+tax|central\s+gst)\b/i },
  { kind: 'sgst', re: /^(?:sgst|state\s+tax|state\s+gst|utgst)\b/i },
  { kind: 'igst', re: /^(?:igst|integrated\s+tax|integrated\s+gst)\b/i },
];

const GSTIN_PATTERN = /\b\d{2}\s?[A-Z]{5}\s?\d{4}\s?[A-Z]\s?[0-9A-Z]\s?Z\s?[0-9A-Z]\b/g;

/** The amount at the end of a line: "CGST @ 9%   11,160.00" -> 11160 */
export function trailingAmount(line) {
  const matches = String(line).match(/(\d[\d,]*(?:\.\d{1,2})?)\s*$/);
  return matches ? parseAmount(matches[1]) : null;
}

function cleanReference(raw) {
  const first = String(raw || '')
    .trim()
    .split(/\s+/)[0]
    .replace(/[.,;:]+$/, '');
  if (!first) return null;
  if (!/\d/.test(first)) return null;
  if (first.length < 4 || first.length > 34) return null;
  return first;
}

function stripTitleWords(text) {
  const cleaned = String(text || '')
    .replace(/\b(tax\s+invoice|invoice|bill|delivery\s+challan|challan)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // A logo drawn as initials ("BO", "VPM") sits on the same baseline as the
  // letterhead, so drop a short all-caps token when a longer name follows it.
  const parts = cleaned.split(' ');
  if (parts.length >= 4 && /^[A-Z&.]{2,3}$/.test(parts[0])) return parts.slice(1).join(' ');
  return cleaned;
}

/**
 * @param {object} input
 * @param {string[]} input.lines   reconstructed lines, top to bottom
 * @param {string}   input.text    the whole document text
 * @param {string}   [input.headline] the largest text at the top of page 1
 * @param {object}   [input.ocr]   { used, confidence } when the page was read by OCR
 */
export function parseInvoice({ lines, text, headline, ocr }) {
  const cleaned = lines.map((l) => String(l).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const fields = {};
  const notes = [];

  const confidence = ocr && ocr.used ? Math.max(0, Math.min(100, Math.round(ocr.confidence || 0))) / 100 : 1;
  const method = ocr && ocr.used ? 'OCR + pattern' : 'text layer + pattern';

  const record = (key, value, line, index, extra = {}) => {
    fields[key] = {
      value,
      line: line || null,
      lineIndex: index,
      confidence: extra.confidence !== undefined ? extra.confidence : confidence,
      method: extra.method || method,
      note: extra.note || null,
    };
  };

  // ---- what kind of document is this --------------------------------
  const upper = `${headline || ''}\n${text}`.toUpperCase();
  let docType = 'unknown';
  if (/DELIVERY\s+CHALLAN|CONSIGNMENT\s+NOTE/.test(upper)) docType = 'challan';
  else if (/TAX\s+INVOICE|\bINVOICE\b/.test(upper)) docType = 'invoice';
  const titleMatch = upper.match(/DELIVERY\s+CHALLAN|CONSIGNMENT\s+NOTE|PROFORMA\s+INVOICE|TAX\s+INVOICE|INVOICE/);
  const docTitle = titleMatch ? titleMatch[0].replace(/\s+/g, ' ') : '';

  // ---- vendor name ---------------------------------------------------
  const candidates = [headline, ...cleaned.slice(0, 4)].filter(Boolean);
  let vendorName = null;
  for (const candidate of candidates) {
    const stripped = stripTitleWords(candidate);
    if (stripped && !TITLE_WORDS.test(stripped) && stripped.length > 3) {
      vendorName = stripped;
      break;
    }
  }
  if (vendorName) {
    const idx = cleaned.findIndex((l) => l.includes(vendorName.slice(0, 12)));
    record('vendorName', vendorName, cleaned[idx >= 0 ? idx : 0], idx, {
      method: (ocr && ocr.used ? 'OCR, largest text' : 'largest text on page 1'),
    });
  }

  // ---- GSTINs --------------------------------------------------------
  const gstins = [];
  cleaned.forEach((line, index) => {
    const found = line.match(GSTIN_PATTERN);
    if (found) found.forEach((g) => gstins.push({ value: normaliseGstin(g), line, lineIndex: index }));
  });
  if (gstins.length) {
    record('vendorGstin', gstins[0].value, gstins[0].line, gstins[0].lineIndex, { method });
    if (gstins[1]) {
      record('buyerGstin', gstins[1].value, gstins[1].line, gstins[1].lineIndex, { method });
    }
  }

  // ---- invoice number ------------------------------------------------
  for (const pattern of INVOICE_NUMBER_PATTERNS) {
    const hit = firstMatch(cleaned, pattern);
    if (hit) {
      const value = cleanReference(hit.tail);
      if (value) {
        record('invoiceNumber', value, hit.line, hit.index, { method });
        break;
      }
    }
  }

  // ---- invoice date --------------------------------------------------
  for (const pattern of DATE_PATTERNS) {
    const hit = firstMatch(cleaned, pattern);
    if (hit) {
      const iso = parseDate(hit.tail);
      if (iso) {
        record('invoiceDate', iso, hit.line, hit.index, { method });
        break;
      }
    }
  }

  // ---- purchase order reference --------------------------------------
  for (const pattern of PO_PATTERNS) {
    const hit = firstMatch(cleaned, pattern);
    if (hit) {
      const value = cleanReference(hit.tail);
      if (value) {
        record('poRef', value, hit.line, hit.index, { method });
        break;
      }
    }
  }

  // ---- tax lines -----------------------------------------------------
  const taxes = { cgst: null, sgst: null, igst: null };
  const taxRates = {};
  cleaned.forEach((line, index) => {
    for (const { kind, re } of TAX_PATTERNS) {
      if (!re.test(line)) continue;
      const amount = trailingAmount(line);
      if (amount === null) continue;
      if (taxes[kind] === null) {
        taxes[kind] = amount;
        record(kind, amount, line, index, { method });
        const rate = line.match(/@\s*([\d.]+)\s*%/);
        if (rate) taxRates[kind] = Number(rate[1]) / 100;
      }
      break;
    }
  });

  // ---- net (taxable value) -------------------------------------------
  let net = null;
  for (const pattern of NET_PATTERNS) {
    const hit = lastMatch(cleaned, pattern);
    if (hit) {
      const amount = trailingAmount(hit.line);
      if (amount !== null) {
        net = amount;
        record('net', amount, hit.line, hit.index, { method });
        break;
      }
    }
  }

  // ---- total ---------------------------------------------------------
  let total = null;
  for (const pattern of TOTAL_PATTERNS) {
    const hit = lastMatch(cleaned, pattern);
    if (hit) {
      const amount = trailingAmount(hit.line);
      if (amount !== null) {
        total = amount;
        record('total', amount, hit.line, hit.index, { method });
        break;
      }
    }
  }

  // ---- declared tax rate, for invoices that bundle it ----------------
  let declaredRate = null;
  const rateHit = cleaned.find((l) => /gst\s*@?\s*([\d.]+)\s*%/i.test(l) || /@\s*([\d.]+)\s*%\s*(?:gst|tax)/i.test(l));
  if (rateHit) {
    const m = rateHit.match(/([\d.]+)\s*%/);
    if (m) declaredRate = Number(m[1]) / 100;
  }
  const taxTotal = (taxes.cgst || 0) + (taxes.sgst || 0) + (taxes.igst || 0);
  const taxBundled = net === null && total !== null && taxTotal === 0;
  if (taxBundled) {
    const rate = declaredRate || 0.18;
    const derived = Math.round((total / (1 + rate)) * 100) / 100;
    net = derived;
    record('net', derived, fields.total.line, fields.total.lineIndex, {
      method: 'derived: total ÷ (1 + GST rate)',
      confidence: fields.total.confidence * 0.95,
      note: `No separate tax line: the total includes GST at ${(rate * 100).toFixed(0)}%.`,
    });
    notes.push({
      kind: 'tax-bundled',
      message: `Tax is embedded in the line prices; taxable value derived as ${derived.toFixed(2)} at ${(rate * 100).toFixed(0)}%.`,
    });
  }

  // ---- line items ----------------------------------------------------
  const lineItems = [];
  cleaned.forEach((line, index) => {
    const row = line.match(/^(.{4,}?)\s+(\d{4,8})\s+([\d,]+(?:\.\d+)?)\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})$/);
    if (!row) return;
    const qty = parseAmount(row[3]);
    const rate = parseAmount(row[4]);
    const amount = parseAmount(row[5]);
    if (qty === null || rate === null || amount === null) return;
    if (Math.abs(qty * rate - amount) > Math.max(1, amount * 0.001)) {
      // A row that does not multiply out is still recorded, and flagged later.
      notes.push({ kind: 'row-arithmetic', message: `Line "${row[1].trim()}" reads ${qty} × ${rate} = ${amount}.` });
    }
    lineItems.push({
      description: row[1].trim(),
      hsn: row[2],
      qty,
      rate,
      amount,
      line,
      lineIndex: index,
      confidence,
    });
  });

  return {
    docType,
    docTitle,
    vendorName,
    vendorGstin: fields.vendorGstin ? fields.vendorGstin.value : null,
    invoiceNumber: fields.invoiceNumber ? fields.invoiceNumber.value : null,
    invoiceDate: fields.invoiceDate ? fields.invoiceDate.value : null,
    poRef: fields.poRef ? fields.poRef.value : null,
    net,
    taxes,
    taxRates,
    taxTotal,
    taxBundled,
    declaredRate,
    total,
    lineItems,
    gstins,
    fields,
    notes,
    confidence,
    ocrUsed: Boolean(ocr && ocr.used),
  };
}

function firstMatch(lines, pattern) {
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(pattern);
    if (m) return { line: lines[i], index: i, tail: (m[1] || '').trim() };
  }
  return null;
}

function lastMatch(lines, pattern) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (pattern.test(lines[i])) return { line: lines[i], index: i };
  }
  return null;
}
