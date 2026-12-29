# Docket

**An invoice arrives as a PDF. Docket decides what to do with it.**

Invoice in, decision out: **approve**, **hold for a person**, or **refuse**. Every step between the PDF and the decision is on screen — the text that was read, the fields that were pulled out of it, the vendor and purchase order it was matched against, the fourteen rules that ran, and the one rule that decided it.

Built as the case study for Zamp's AI Solutions Associate role (PS-1: invoice processing, from PDF to decision).

- **Live:** https://prayas0709.github.io/invoice-docket/
- **Self-check (runs all eleven fixtures end to end in your browser):** https://prayas0709.github.io/invoice-docket/verify.html
- Static app. No server, no API keys, no accounts. The PDF never leaves the browser.

![All eleven fixtures, decided as designed](assets/screenshots/run-all.png)

![The dashboard: every run, its verdict, the rule that decided it and the time it took](assets/screenshots/dashboard.png)

---

## What it does, in one run

| Stage | What happens |
| --- | --- |
| **1. Read** | pdf.js pulls the text layer. If the page has no text (a scan), it renders at 2.2× and Tesseract reads it, and every field afterwards carries that OCR confidence. |
| **2. Extract** | Label patterns pull out vendor, GSTIN, invoice number, date, PO reference, taxable value, CGST/SGST/IGST, total and line items. Each field keeps the line it came from. |
| **3. Check the paperwork** | Required fields present, GSTIN check character, line items vs taxable value, tax + taxable value vs total. |
| **4. Match** | Vendor by GSTIN, then by name. Purchase order by the reference printed on the invoice, or inferred from vendor and value when there is none. What has already been billed against that PO comes from the AP ledger. |
| **5. Apply the policy** | Fourteen rules, each returning pass, warn, fail or *not applicable*. |
| **6. Decide** | Any fail → REJECT. Otherwise any warn → REVIEW. Otherwise APPROVE. The rule that carried the decision is named on the card. |

The run view shows each stage as it finishes, with the real millisecond count for that stage. The dashboard keeps every run in `localStorage` with its verdict, the rule that decided it, the amount and the time.

## Ask Docket

The run view carries a help desk. Ask it anything and it answers from what it actually holds:

- **the invoice in front of you** - the verdict and the rule behind it, any field and the line it was read from, the PO and what is left on it, the ledger history behind it, whether it is a duplicate;
- **the policy** - what any rule means, why the tolerances are set where they are, what approve / review / reject each imply for payment;
- **the product** - how to run an invoice, what the six stages do, what the dashboard shows, what happens to a rejected document, how duplicates are found, where the document goes.

It is a **retrieval layer, not a menu**. Every run builds a corpus of about fifty documents: one per field, one per rule result, one per ledger row, plus a policy document per rule, the tolerance numbers, and the product pages. A question is tokenised (light stemming, a small synonym map), scored against every document with BM25, and the best matches are composed into one reply in the shape a help desk uses:

> **Pay it: ₹1,46,320.00 against PO-2026-0148.**
> It was approved because every rule passed, and PO_MATCH carried the decision: PO-2026-0148 is printed on the invoice, is open, and belongs to this vendor.
> `PO_BALANCE · PO value (before tax): ₹1,24,000.00 · This invoice: ₹1,24,000.00` `PO_MATCH` `PO_BALANCE`

Citations are clickable: a rule chip opens that row of the ledger, a field chip jumps to it. There is **no model in this path** - the answer can only contain numbers that exist in the corpus, which is why it cannot invent one.

When a question falls outside all three sources it says so and names what it can answer. Ask for the vendor's phone number and it tells you the record holds no contact details rather than producing a plausible one.

**Optional, off by default:** paste your own Anthropic API key and the retrieved documents for each answer are also sent to a model to phrase the reply, which is what makes an unusually phrased question read better. The grounded answer is always composed first and stays on screen; the model's version appears under it, labelled, and if the call fails the grounded answer stands. The key stays in this tab, is never stored, and every answer is tagged `from the record` or `rephrased by your model` so it is always clear which mode replied.

## The eleven fixtures

Each one breaks something different. The expected verdict and the expected deciding rule are in `fixtures/manifest.json`, and both are checked on every run.

| # | Fixture | What it breaks | Designed outcome |
| --- | --- | --- | --- |
| 1 | Clean invoice, explicit PO | nothing: the happy path | APPROVE · `PO_MATCH` |
| 2 | Scanned image | no text layer at all, so the page has to be read by OCR | APPROVE · `PO_MATCH` |
| 3 | Tax bundled into prices | no CGST/SGST lines; the total includes GST, so the taxable value has to be derived rather than read | APPROVE · `TAX_TREATMENT` |
| 4 | Missing invoice number | everything reconciles, but the invoice cannot be posted or deduplicated | REVIEW · `REQUIRED_FIELDS` |
| 5 | No PO reference | the match has to be inferred from vendor and amount | APPROVE · `PO_MATCH` |
| 6 | Vendor not on the approved list | a well-formed invoice from a company nobody onboarded | REJECT · `VENDOR_APPROVED` |
| 7 | Duplicate under a different filename | the same invoice number already posted in December, saved as `scan_2026-12-14_001.pdf` | REJECT · `DUPLICATE_INVOICE` |
| 8 | Second invoice against a part-billed PO | one PO billed in two goes; only the balance is payable | APPROVE · `PO_PARTIALLY_BILLED` |
| 9 | Unit price 3% above the PO | price creep past a 2% tolerance | REVIEW · `PRICE_TOLERANCE` |
| 10 | Delivery challan | a document that looks like an invoice and is not one | REJECT · `DOCUMENT_TYPE` |
| 11 | More units than the PO allows | the rate is right, the quantity is not: 14 consignments against a 12-consignment PO | REVIEW · `PO_QUANTITY` |

### Why these edge cases

The brief asked for edge cases that show judgement, not difficulty. These are the four questions I think an AP team actually argues about:

- **Is this even an invoice?** (10) A challan in the invoice queue is the cheapest way to pay for something twice.
- **Is this the same invoice I already paid?** (7) Not by filename — by vendor, invoice number and amount. Filenames are whatever the sender's scanner chose.
- **Is this spend authorised?** (5, 11) A missing PO is common; the wrong answer is a confident guess. Docket infers only when exactly one open PO fits the amount, and says so on the card. A quantity over the PO is the case where the price is right and the authority is not.
- **Is the tax being read the right way round?** (3) Reading an inclusive total as a taxable value overpays the GST on every invoice from that vendor.

## How the decision is made

Verdicts, in precedence order:

- **REJECT** — a blocking rule failed: not an invoice, vendor not approved, GSTIN belongs to a different entity, duplicate, no invoice at all. Nothing posts.
- **REVIEW** — an attention rule warned: missing field, price over tolerance, quantity over the PO, PO value exceeded, arithmetic off, OCR confidence low, no PO found. A person decides, and the card says what to check.
- **APPROVE** — every rule passed. The card names the rule that carried the decision, and its message says what it found (a PO printed on the invoice, one inferred from the value, tax read from inclusive prices, or a balance against a part-billed PO).

Rules that cannot run — no vendor to compare a GSTIN against, no PO to compare quantities with — are recorded as **not applicable**, never as a pass. That distinction is most of what makes an audit trail worth having.

The rules are in `engine/rules.js`, one object each: the question it asks, its severity, its logic, and the evidence it returns. The policy numbers (tolerance, floors, OCR floor, duplicate window) are in `data/policy.json` and shown on the Policy page.

## The build

```
index.html            the app
verify.html           end-to-end self-check: all eleven fixtures, in the browser
assets/style.css      the whole visual system
assets/app.js         rendering: run view, dashboard, policy
engine/extract.js     pdf.js text layer, Tesseract OCR fallback, page thumbnail
engine/parse.js       label patterns -> fields, each with its source line
engine/gstin.js       GSTIN shape + check character + one-character repair
engine/money.js       Indian digit grouping, OCR digit repair
engine/validate.js    arithmetic and tax reconciliation
engine/match.js       vendor, PO (explicit or inferred), duplicates, PO balance
engine/rules.js       the fourteen rules, the verdict, the next action
engine/ask.js         Ask Docket: corpus, BM25 retrieval, composition, refusals, optional rephrasing
engine/pipeline.js    the six stages, measured
engine/store.js       run history in localStorage
data/                 vendor master, purchase orders, posted invoices, policy
fixtures/             the eleven invoice PDFs + manifest.json (expected outcomes)
tools/gen_fixtures.py generates the data and the PDFs, deterministically
tests/                unit tests, and the fixture harness
```

**Why static, on GitHub Pages.** The reviewer opens a link and it works: no cold start, no 502 on the first request, no container to wake. The logic runs in their browser, so a run is a real run of the real code, not a video or a mock. It also means the whole process is auditable by reading the repo.

**Why no LLM in the decision.** The decision has to be explainable to a finance controller and identical tomorrow. Fourteen deterministic rules can be read, tested and argued with. Extraction is the part where a model earns its place, and the seam for it is `engine/parse.js`: it returns fields with confidence and provenance, so a model-assisted extractor could be dropped in behind the same interface, with the rules unchanged. That is the trade I would defend in the interview: **models for reading, rules for deciding.**

**No third-party runtime dependency.** pdf.js and Tesseract are vendored into `vendor/`, so the app has no CDN dependency and works offline.

## Run it

```bash
git clone https://github.com/prayas0709/invoice-docket
cd invoice-docket
python3 -m http.server 8000     # any static server; ES modules need http, not file://
# open http://localhost:8000
```

Tests and fixtures:

```bash
npm test                  # 38 unit tests: GSTIN, amounts, dates, parsing, matching, rules, Ask Docket
node tests/fixtures.mjs   # all ten text fixtures through the real engine
python3 tools/gen_fixtures.py   # regenerate the data and the eleven PDFs
```

`verify.html` is the end-to-end check for all eleven, including the scanned invoice, and it needs a browser because OCR does.

## What this build does not do

- **The ledger is a snapshot.** Approving a run does not consume the PO, and a second run of the same PDF is not treated as a duplicate, because nothing was posted. Posting back to the ledger is the next step in a real deployment; the duplicate check already reads it, so the moment approval posts, the second submission is caught. Keeping it that way is what makes every fixture decide the same way whether it is run first or last.
- **One currency, one tax jurisdiction.** INR with CGST/SGST at 18% for an intra-state supply. IGST and multi-rate invoices are parsed but not modelled in the fixtures.
- **Layout patterns, not layout understanding.** The parser handles a family of invoice layouts (six in this set). A vendor with a wildly different layout would need a new pattern or the model-assisted path described above.
- **OCR confidence is per page, not per field.** Tesseract reports both; the app uses the page figure, which is the conservative one.
- **Everything is synthetic.** Vendor names, GSTINs, bank details, purchase orders and amounts were invented for this case study. No real company data is used.
- **Run history is per browser.** It is in `localStorage`, not a database, because there is no server.

## If I took this further

1. **Post back to the ledger** on approval, so PO balances move and duplicates are caught by the same mechanism that pays.
2. **An override log**: when a person clears a REVIEW, record why, and let the tolerance rules learn from the pattern of overrides rather than being hand-tuned.
3. **Email intake**: a mailbox rule that drops invoices into the queue, with the sender domain checked against the vendor master — a spoofed sender is the cheapest attack on this whole process.
4. **Per-field OCR confidence** so a single badly-read digit can be re-read rather than sending the whole invoice to a person.

---

Built by [Prayas Mohanty](https://github.com/prayas0709). MIT licensed.
