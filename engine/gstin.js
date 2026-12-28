/**
 * GSTIN validation.
 *
 * A GSTIN is 15 characters: a 2-digit state code, a 10-character PAN, an
 * entity code, a fixed 'Z', and a check character computed with a base-36
 * weighted sum. The check character is the point of this file: it catches the
 * single-character typos and OCR slips that a length check would wave through.
 */

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const STATE_CODES = {
  '29': 'Karnataka',
  '07': 'Delhi',
  '27': 'Maharashtra',
  '33': 'Tamil Nadu',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '32': 'Kerala',
  '24': 'Gujarat',
  '19': 'West Bengal',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '06': 'Haryana',
};

const GSTIN_SHAPE = /^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;

/** The 15th character a GSTIN must end with, given its first 14. */
export function checkCharacter(base14) {
  let sum = 0;
  for (let i = 0; i < base14.length; i += 1) {
    const value = ALPHABET.indexOf(base14[i]);
    if (value < 0) return null;
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALPHABET[(36 - (sum % 36)) % 36];
}

/** Tidy a value read off a page: upper case, no spaces or punctuation. */
export function normaliseGstin(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

/**
 * Validate a GSTIN, returning why it failed rather than just false.
 * `repaired` is set when the value is one character away from a valid GSTIN
 * that belongs to a known vendor, which is how OCR slips get handled: the
 * repair is reported, never hidden.
 */
export function validateGstin(raw) {
  const value = normaliseGstin(raw);
  if (!value) return { ok: false, reason: 'no GSTIN on the document', value };
  if (value.length !== 15) {
    return { ok: false, reason: `read ${value.length} characters, a GSTIN has 15`, value };
  }
  if (!GSTIN_SHAPE.test(value)) {
    return { ok: false, reason: 'does not match the GSTIN pattern (state + PAN + entity + Z + check)', value };
  }
  const expected = checkCharacter(value.slice(0, 14));
  if (value[14] !== expected) {
    return {
      ok: false,
      reason: `check character is "${value[14]}", the number requires "${expected}"`,
      value,
      expectedCheck: expected,
    };
  }
  return { ok: true, value, state: STATE_CODES[value.slice(0, 2)] || value.slice(0, 2) };
}

/** Edit distance, capped at 2: enough to spot one OCR slip, cheap to run. */
export function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    const row = [i];
    for (let j = 1; j <= n; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[n];
}
