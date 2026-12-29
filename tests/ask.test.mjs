/**
 * Ask Docket: a retrieval layer over the run, the policy and the product.
 *
 * These tests check that an unseen question lands on the right source, that the
 * numbers in an answer come from the record, and that anything outside the
 * three sources is refused rather than guessed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { ask, SUGGESTIONS, factsFor, buildCorpus, tokenise } from '../engine/ask.js';
import { decideText, asRun, pdfText, data } from './harness.mjs';

const approve = () => asRun(decideText(pdfText('01-clean-explicit-po.pdf')));
const review = () => asRun(decideText(pdfText('09-price-variance.pdf')));
const duplicate = () => asRun(decideText(pdfText('07-duplicate-invoice.pdf')));
const challan = () => asRun(decideText(pdfText('10-not-an-invoice.pdf')));
const partial = () => asRun(decideText(pdfText('08-partial-po-billing.pdf')));

const answer = (question, run) => ask(question, run, data);

test('the corpus covers the run, the policy and the product', () => {
  const corpus = buildCorpus(approve(), data);
  const sources = new Set(corpus.map((doc) => doc.source));
  assert.deepEqual([...sources].sort(), ['policy', 'product', 'run']);
  assert.ok(corpus.some((doc) => doc.id === 'run.rule.PRICE_TOLERANCE'));
  assert.ok(corpus.some((doc) => doc.id === 'policy.rule.PRICE_TOLERANCE'));
  assert.ok(corpus.some((doc) => doc.id === 'product.rejected'));
});

test('tokenising drops question words and stems the rest', () => {
  assert.deepEqual(tokenise('Why was this invoice rejected?'), ['invoic', 'reject', 'refus', 'declin']);
});

test('"should I pay this?" answers from the verdict, with the PO', () => {
  const a = answer('Should I pay this?', approve());
  assert.equal(a.refused, false);
  assert.equal(a.source, 'run');
  assert.match(a.action, /^Pay it/);
  assert.match(a.action, /PO-2026-0148/);
  assert.ok(a.cites.some((c) => c.id === 'PO_MATCH'));
});

test('"should I pay this?" on a duplicate refuses payment and names the ledger', () => {
  const a = answer('Should I pay this?', duplicate());
  assert.match(a.action, /^No\./);
  assert.match(a.reason, /DUPLICATE_INVOICE/);
  assert.match(a.reason, /BL\/2026\/1187/);
});

test('a document with no total never produces a broken amount', () => {
  const a = answer('Should I pay this?', challan());
  assert.doesNotMatch(a.action, /—/);
  assert.match(a.action, /Do not pay/i);
});

test('"why was this rejected?" explains the rule that fired', () => {
  const a = answer('Why was this rejected?', duplicate());
  assert.equal(a.source, 'run');
  assert.match(a.reason, /rejected because DUPLICATE_INVOICE fired/);
  assert.match(a.reason, /AP-2026-12-0114/);
});

test('"what do I tell the vendor?" drafts a message from the record only', () => {
  const a = answer('What do I tell the vendor?', duplicate());
  assert.equal(a.source, 'run');
  assert.match(a.action, /Send this/);
  assert.match(a.reason, /BL\/2026\/1187/);
  assert.match(a.reason, /1,46,320/);
});

test('"which PO does it draw on, and what is left" answers with the balance', () => {
  const a = answer("Which PO does it draw on, and what's left on it?", partial());
  assert.match(a.action, /PO-2026-0170/);
  assert.match(a.reason, /42,000\.00/);
  assert.match(a.reason, /uncommitted/);
});

test('"where did the total come from" quotes the line it was read from', () => {
  const run = approve();
  const a = answer('Where did the total come from?', run);
  assert.match(a.reason, /1,46,320\.00/);
  assert.ok(a.reason.includes(run.invoice.fields.total.line));
});

test('"who should look at it" routes by the rule that fired', () => {
  assert.match(answer('Who should look at it?', review()).action, /requester/i);
  assert.match(answer('Who should look at it?', duplicate()).action, /AP supervisor/i);
  assert.match(answer('Who should look at it?', approve()).action, /Nobody/i);
});

test('"what would make this approvable" lists what has to change', () => {
  const a = answer('What would make this approvable?', review());
  assert.match(a.reason, /PRICE_TOLERANCE/);
  assert.match(answer('What would make this approvable?', approve()).action, /Nothing/i);
});

test('"which rules did not apply" comes from the rule results', () => {
  const a = answer('Which rules did not apply?', approve());
  assert.equal(a.source, 'run');
  assert.match(a.reason, /Not applicable/);
});

test('a policy question is answered from the policy, with its numbers', () => {
  const a = answer('What does the price tolerance mean?', approve());
  assert.equal(a.source, 'policy');
  assert.match(a.reason, /2%/);
  assert.match(a.reason, /500/);
  const ocr = answer('Why is the OCR floor where it is?', approve());
  assert.equal(ocr.source, 'policy');
  assert.match(ocr.reason, /60/);
});

test('a product question is answered from the product documentation', () => {
  assert.equal(answer('What happens to a rejected invoice?', approve()).source, 'product');
  assert.equal(answer('How do I run an invoice?', approve()).source, 'product');
  assert.equal(answer('Does my data leave the browser?', approve()).source, 'product');
  const rejected = answer('What happens to a rejected invoice?', approve());
  assert.match(rejected.reason, /ledger is not touched/);
});

test('a free-form question with no keyword still lands on the verdict', () => {
  const a = answer('is this invoice ok', approve());
  assert.equal(a.refused, false);
  assert.equal(a.source, 'run');
});

test('a question outside all three sources is refused, not guessed', () => {
  const weather = answer('What is the weather in Bangalore?', approve());
  assert.equal(weather.refused, true);
  assert.match(weather.action, /won't guess/);
  assert.equal(weather.cites.length, 0);

  const phone = answer("What is the vendor's phone number?", approve());
  assert.equal(phone.refused, true);
  assert.doesNotMatch(phone.reason, /₹\d/);
});

test('every suggestion in every verdict is answerable', () => {
  const runs = { APPROVE: approve(), REVIEW: review(), REJECT: duplicate() };
  for (const [verdict, questions] of Object.entries(SUGGESTIONS)) {
    for (const question of questions) {
      const a = answer(question, runs[verdict]);
      assert.equal(a.refused, false, `${verdict}: "${question}" was refused`);
      assert.ok(a.action && a.reason, `${verdict}: "${question}" came back empty`);
    }
  }
});

test('the facts handed to a model are only the retrieved documents', () => {
  const run = duplicate();
  const a = answer('Why was this rejected?', run);
  const facts = factsFor(run, a, 'Why was this rejected?', data);
  assert.match(facts, /BL\/2026\/1187/);
  assert.doesNotMatch(facts, /undefined|null/);
  assert.ok(facts.split('\n').length <= 3);
});
