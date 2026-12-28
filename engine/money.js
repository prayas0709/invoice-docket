/**
 * Money helpers.
 *
 * Invoices arrive with Indian digit grouping (1,24,000.00), currency symbols,
 * and the occasional OCR slip where a zero came through as the letter O. Every
 * amount in the app goes through parseAmount, so those cases are handled once.
 */

const OCR_DIGIT_FIXES = [
  [/[Oo]/g, '0'],
  [/[lI|]/g, '1'],
  [/[Ss]/g, '5'],
  [/[Bb]/g, '8'],
];

/** Parse an amount from a page. Returns null when the token is not a number. */
export function parseAmount(token) {
  if (typeof token === 'number') return Number.isFinite(token) ? token : null;
  if (token === null || token === undefined) return null;

  let text = String(token).trim().replace(/[₹$€£]/g, '').replace(/\s/g, '');
  if (!text) return null;

  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (text.startsWith('-')) {
    negative = true;
    text = text.slice(1);
  }

  // Repair letter-for-digit OCR slips, but only inside something that is
  // already almost entirely numeric.
  if (/[A-Za-z]/.test(text) && /^[0-9OolISsBb,.]{2,}$/.test(text)) {
    for (const [pattern, replacement] of OCR_DIGIT_FIXES) text = text.replace(pattern, replacement);
  }

  text = text.replace(/,/g, '');
  if (!/^\d+(\.\d{1,4})?$/.test(text)) return null;

  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

export function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** ₹1,24,000.00 - Indian grouping, always two decimals. */
export function formatINR(value, { symbol = true } = {}) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '-';
  const n = Number(value);
  const negative = n < 0;
  const [whole, fraction] = Math.abs(n).toFixed(2).split('.');
  let grouped = whole;
  if (whole.length > 3) {
    const head = whole.slice(0, -3);
    const tail = whole.slice(-3);
    grouped = head.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + tail;
  }
  return `${negative ? '-' : ''}${symbol ? '₹' : ''}${grouped}.${fraction}`;
}

/** Compact form for tables: ₹1.46L, ₹28.3K. */
export function formatCompactINR(value) {
  if (value === null || value === undefined) return '-';
  const n = Number(value);
  const abs = Math.abs(n);
  if (abs >= 1e7) return `₹${(n / 1e7).toFixed(2)}Cr`;
  if (abs >= 1e5) return `₹${(n / 1e5).toFixed(2)}L`;
  if (abs >= 1e3) return `₹${(n / 1e3).toFixed(1)}K`;
  return formatINR(n);
}

export function percent(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '-';
  return `${(Number(value) * 100).toFixed(digits)}%`;
}

export function pctChange(from, to) {
  if (!from) return null;
  return (to - from) / from;
}
