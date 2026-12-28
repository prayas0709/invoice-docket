/**
 * Arithmetic and tax sanity.
 *
 * The point is not to re-add the numbers for the reader; it is to notice when
 * they do not add up, and to say by how much. Every check reports the value it
 * found, the value it expected, and the difference, so a reviewer can see that
 * a ₹1 gap was rounding and a ₹4,000 gap was not.
 */

import { round2 } from './money.js';

export function reconcileArithmetic(invoice, policy) {
  const tolerance = policy.arithmeticTolerance ?? 1;
  const checks = [];

  const linesTotal = invoice.lineItems.length
    ? round2(invoice.lineItems.reduce((sum, item) => sum + item.amount, 0))
    : null;

  // 1. The line items add up to the taxable value (or to the gross total when
  //    tax is embedded in the rates and there is no separate taxable line).
  if (linesTotal !== null) {
    const expected = invoice.taxBundled ? invoice.total : invoice.net;
    if (expected !== null && expected !== undefined) {
      const delta = round2(linesTotal - expected);
      checks.push({
        id: 'lines',
        label: invoice.taxBundled ? 'Line items add up to the printed total' : 'Line items add up to the taxable value',
        got: linesTotal,
        expected,
        delta,
        ok: Math.abs(delta) <= tolerance,
      });
    }
  }

  // 2. Taxable value + tax equals the printed total.
  if (!invoice.taxBundled && invoice.total !== null && invoice.net !== null) {
    const expected = round2(invoice.net + invoice.taxTotal);
    const delta = round2(invoice.total - expected);
    checks.push({
      id: 'total',
      label: 'Taxable value + tax equals the printed total',
      got: invoice.total,
      expected,
      delta,
      ok: Math.abs(delta) <= tolerance,
    });
  }

  // 3. Declared GST rates add up to the standard rate for an intra-state supply.
  const declared = Object.values(invoice.taxRates || {}).filter((r) => typeof r === 'number');
  if (declared.length) {
    const sum = round2(declared.reduce((a, b) => a + b, 0));
    checks.push({
      id: 'rates',
      label: 'Declared GST rates match the standard rate',
      got: sum,
      expected: policy.taxRateStandard ?? 0.18,
      delta: round2(sum - (policy.taxRateStandard ?? 0.18)),
      ok: Math.abs(sum - (policy.taxRateStandard ?? 0.18)) < 0.001,
      isRate: true,
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    checks,
    linesTotal,
  };
}

/** Does a tax amount agree with the rate applied to the taxable value? */
export function taxAgrees(amount, rate, base, tolerance = 1) {
  if (amount === null || amount === undefined || !rate || base === null) return null;
  const expected = round2(base * rate);
  return { expected, delta: round2(amount - expected), ok: Math.abs(amount - expected) <= tolerance };
}
