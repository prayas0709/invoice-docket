/**
 * Date parsing for invoice dates.
 *
 * Indian invoices use "18 Dec 2026", "18/12/2026" and occasionally ISO. Day
 * first is the convention here; a value that cannot be day-first is reported
 * as unread rather than guessed.
 */

const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const MONTH_NAMES = Object.keys(MONTHS).filter((k) => k.length > 3).join('|');

function iso(year, month, day) {
  if (!year || !month || !day) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const y = year < 100 ? (year < 70 ? 2000 + year : 1900 + year) : year;
  const pad = (v) => String(v).padStart(2, '0');
  const candidate = `${y}-${pad(month)}-${pad(day)}`;
  const parsed = new Date(`${candidate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.getUTCMonth() + 1 !== month || parsed.getUTCDate() !== day) return null;
  return candidate;
}

/** Pull the first date out of a string, or null. */
export function parseDate(raw) {
  if (!raw) return null;
  const text = String(raw).replace(/\s+/g, ' ').trim();

  // 18 Dec 2026 / 18-Dec-26
  let m = text.match(new RegExp(`\\b(\\d{1,2})[\\s\\-\\/.]([A-Za-z]{3,9})[\\s\\-\\/.,]+(\\d{2,4})\\b`));
  if (m) {
    const month = MONTHS[m[2].toLowerCase()];
    if (month) return iso(Number(m[3]), month, Number(m[1]));
  }

  // Dec 18, 2026
  m = text.match(new RegExp(`\\b([A-Za-z]{3,9})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`));
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month) return iso(Number(m[3]), month, Number(m[2]));
  }

  // 2026-12-18
  m = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));

  // 18/12/2026 or 18-12-26 (day first)
  m = text.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/);
  if (m) return iso(Number(m[3]), Number(m[2]), Number(m[1]));

  return null;
}

export function daysBetween(fromIso, toIso) {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

export function formatDate(isoDate) {
  if (!isoDate) return '-';
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
