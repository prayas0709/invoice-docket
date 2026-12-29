/**
 * Ask Docket: the help desk has to be right about the record, and quiet when
 * the record does not answer.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { ask, SUGGESTIONS, factsFor } from '../engine/ask.js';
import { decideText, asRun, pdfText } from './harness.mjs';

const approve = () => asRun(decideText(pdfText('01-clean-explicit-po.pdf')));
const review = () => asRun(decideText(pdfText('09-price-variance.pdf')));
const duplicate = () => asRun(decideText(pdfText('07-duplicate-invoice.pdf')));
const challan = () => asRun(decideText(pdfText('10-not-an-invoice.pdf')));
const partial = () => asRun(decideText(pdfText('08-partial-po-billing.pdf')));

test('"should I pay this?" on an approved invoice answers pay, with the PO', () => {
  const answer = ask('Should I pay this?', approve());
  assert.equal(answer.refused, false);
  assert.match(answer.action, /^Pay it/);
  assert.match(answer.action, /PO-2026-0148/);
  assert.match(answer.evidence, /PO_MATCH/);
  assert.ok(answer.cites.some((c) => c.id === 'PO_MATCH'));
});

test('"should I pay this?" on a duplicate refuses payment and names the ledger', () => {
  const answer = ask('Should I pay this?', duplicate());
  assert.match(answer.action, /^No\./);
  assert.match(answer.reason, /already|duplicate/i);
  assert.match(answer.reason, /BL\/2026\/1187/);
});

test('"should I pay this?" on a review says hold, and who to send it to', () => {
  const answer = ask('Should I pay this?', review());
  assert.match(answer.action, /^Not yet/);
  assert.match(answer.action, /requester/i);
});

test('"what do I tell the vendor?" drafts a message from the record only', () => {
  const answer = ask('What do I tell the vendor?', duplicate());
  assert.equal(answer.refused, false);
  assert.match(answer.action, /Send this/);
  assert.match(answer.reason, /BL\/2026\/1187/);
  assert.match(answer.reason, /1,46,320/);
});

test('"the vendor says they sent it twice" is answered from the ledger', () => {
  const answer = ask('The vendor says they sent it twice', duplicate());
  assert.equal(answer.refused, false);
  assert.match(answer.action, /already on file/i);
  const notDup = ask('The vendor says they sent it twice', approve());
  assert.match(notDup.action, /only one copy/i);
});

test('"which PO does it draw on, and what is left" answers with the balance', () => {
  const answer = ask("Which PO does it draw on, and what's left on it?", partial());
  assert.match(answer.action, /PO-2026-0170/);
  assert.match(answer.reason, /42,000\.00/);
  assert.match(answer.reason, /0\.00 uncommitted/);
});

test('"where did the total come from" quotes the line it was read from', () => {
  const run = approve();
  const answer = ask('Where did the total come from?', run);
  assert.match(answer.reason, /1,46,320\.00/);
  assert.ok(answer.reason.includes(run.invoice.fields.total.line));
  assert.ok(answer.cites.some((c) => c.id === 'total'));
});

test('a document with no total never produces a broken amount', () => {
  const answer = ask('Should I pay this?', challan());
  assert.doesNotMatch(answer.action, /—/);
  assert.match(answer.action, /Do not pay/i);
});

test('"who should look at it" routes by the rule that fired', () => {
  assert.match(ask('Who should look at it?', review()).action, /requester/i);
  assert.match(ask('Who should look at it?', duplicate()).action, /AP supervisor/i);
  assert.match(ask('Who should look at it?', approve()).action, /Nobody/i);
});

test('"what would make this approvable" lists the rules that fired', () => {
  const answer = ask('What would make this approvable?', review());
  assert.match(answer.reason, /PRICE_VARIANCE/);
  const clean = ask('What would make this approvable?', approve());
  assert.match(clean.action, /Nothing/i);
});

test('a question the record cannot answer is refused, not guessed', () => {
  const answer = ask("What is the vendor's phone number?", approve());
  assert.equal(answer.refused, true);
  assert.match(answer.action, /won't guess|isn't in this run/i);
  assert.equal(answer.cites.length, 0);
  // and it never invents a number while refusing
  assert.doesNotMatch(answer.reason, /₹\d/);
});

test('every suggestion in every verdict is answerable from the record', () => {
  for (const [verdict, questions] of Object.entries(SUGGESTIONS)) {
    const run = { APPROVE: approve(), REVIEW: review(), REJECT: duplicate() }[verdict];
    for (const question of questions) {
      const answer = ask(question, run);
      assert.equal(answer.refused, false, `${verdict}: "${question}" was refused`);
      assert.ok(answer.action.length > 0 && answer.reason.length > 0, `${verdict}: "${question}" came back empty`);
    }
  }
});

test('the facts handed to a model contain only record values', () => {
  const run = duplicate();
  const answer = ask('Why was this rejected?', run);
  const facts = factsFor(run, answer);
  assert.match(facts, /BL\/2026\/1187/);
  assert.match(facts, /DUPLICATE_INVOICE/);
  assert.doesNotMatch(facts, /undefined|null/);
});
