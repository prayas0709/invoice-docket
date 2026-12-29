/**
 * Fixture harness, run from Node.
 *
 * It takes the same text a browser would get from the PDF, runs it through the
 * same parser, matcher and rule engine, and checks the verdict and the deciding
 * rule against fixtures/manifest.json. The scanned fixture is skipped here
 * because its text only exists after OCR; verify.html covers it end to end.
 *
 *   node tests/fixtures.mjs
 */

import { decideText, manifest, pdfText } from './harness.mjs';

let failures = 0;
console.log('fixture                                  expect            actual            decided by');
console.log('-'.repeat(104));

for (const fixture of manifest) {
  if (fixture.file.includes('scanned')) {
    console.log(`${fixture.file.padEnd(40)} ${fixture.expect.verdict.padEnd(17)} (OCR fixture: checked in the browser)`);
    continue;
  }
  const result = decideText(pdfText(fixture.file));
  const actualRule = result.decision.primary.finding || result.decision.primary.id;
  const verdictOk = result.decision.verdict === fixture.expect.verdict;
  const ruleOk = actualRule === fixture.expect.rule;
  if (!verdictOk || !ruleOk) failures += 1;
  console.log(
    `${fixture.file.padEnd(40)} ${`${fixture.expect.verdict}/${fixture.expect.rule}`.padEnd(17)} ${`${result.decision.verdict}/${actualRule}`.padEnd(17)} ${verdictOk && ruleOk ? 'ok  ' : 'FAIL'}`,
  );
  if (!verdictOk || !ruleOk) {
    console.log(`   invoice: ${result.invoice.invoiceNumber} · ${result.invoice.vendorName} · net ${result.invoice.net} · tax ${result.invoice.taxTotal} · total ${result.invoice.total}`);
    console.log(`   vendor: ${result.vendor ? result.vendor.id : 'none'} via ${result.vendorMatch.method}`);
    console.log(`   po: ${result.po ? result.po.poNumber : 'none'} via ${result.poMatch.method}`);
    console.log(`   warns/fails: ${result.rules.filter((r) => r.status === 'warn' || r.status === 'fail').map((r) => `${r.id}(${r.status})`).join(', ') || 'none'}`);
    console.log(`   primary message: ${result.decision.primary.message}`);
  }
}

console.log('-'.repeat(104));
console.log(failures ? `${failures} fixture(s) did not land where the manifest says` : 'every text fixture lands where the manifest says');
process.exit(failures ? 1 : 0);
