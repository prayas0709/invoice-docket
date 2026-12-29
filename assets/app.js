/**
 * Docket — the page.
 *
 * No framework: the pipeline emits a stage as each one finishes, and this file
 * renders it. The only state is the data, the runs this browser has made, and
 * the run currently on screen.
 */

import { loadData } from '../engine/data.js';
import { runPipeline, STAGES } from '../engine/pipeline.js';
import { clearRuns, loadRuns, saveRun, summariseRuns } from '../engine/store.js';
import { formatINR } from '../engine/money.js';
import { formatDate } from '../engine/dates.js';
import { RULES } from '../engine/rules.js';
import { ask, factsFor, rephrase, SUGGESTIONS } from '../engine/ask.js';

const state = {
  data: null,
  runs: loadRuns(),
  current: null,
  running: false,
  results: new Map(),
  scorecard: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const verdictClass = (verdict) => ({ APPROVE: 'approve', REVIEW: 'review', REJECT: 'reject' })[verdict] || 'idle';

/* ------------------------------------------------------------------ boot -- */

async function init() {
  renderStagePreview();
  try {
    state.data = await loadData('.');
  } catch (error) {
    $('#rail-foot').innerHTML = `<span class="dot"></span><span>Could not load the procurement data: ${esc(error.message)}</span>`;
    return;
  }
  renderScenarios();
  renderRailFoot();
  renderRunCounter();
  renderDashboard();
  renderPolicy();
  wireEvents();
}

function wireEvents() {
  $$('.tab').forEach((tab) => tab.addEventListener('click', () => setView(tab.dataset.view)));

  $('#run-all').addEventListener('click', runAll);
  $('#file-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) runUpload(file);
    event.target.value = '';
  });

  const dropzone = $('#dropzone');
  ['dragenter', 'dragover'].forEach((type) =>
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('is-over');
    }),
  );
  ['dragleave', 'drop'].forEach((type) =>
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-over');
    }),
  );
  dropzone.addEventListener('drop', (event) => {
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) runUpload(file);
  });

  $('#clear-runs').addEventListener('click', () => {
    clearRuns();
    state.runs = [];
    renderRunCounter();
    renderDashboard();
    renderScenarios();
  });

  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-scenario]');
    if (trigger) {
      const fixture = state.data.fixtures.find((entry) => entry.file === trigger.dataset.scenario);
      if (fixture) runFixture(fixture);
      return;
    }

    const suggestion = event.target.closest('[data-ask]');
    if (suggestion) {
      const input = $('#ask-input');
      if (input) {
        input.value = suggestion.dataset.ask;
        const form = $('#ask-form');
        if (form) form.requestSubmit();
      }
      return;
    }

    const jump = event.target.closest('[data-jump]');
    if (jump) {
      const target = document.getElementById(jump.dataset.jump);
      if (target) {
        if (target.tagName === 'DETAILS') target.open = true;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('is-flash');
        setTimeout(() => target.classList.remove('is-flash'), 1400);
      }
    }
  });
}

function setView(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.view === name));
  $$('.view').forEach((view) => view.classList.toggle('is-active', view.id === `view-${name}`));
  if (name === 'dashboard') renderDashboard();
  if (name === 'policy') renderPolicy();
}

/* --------------------------------------------------------------- render --- */

function renderStagePreview() {
  $('#stage-preview').innerHTML = STAGES.map(
    (stage, index) => `<li>
      <div class="n">${String(index + 1).padStart(2, '0')}</div>
      <div class="t">${esc(stage.title)}</div>
      <div class="h">${esc(stage.hint)}</div>
    </li>`,
  ).join('');
}

function renderRailFoot() {
  const { vendors, purchaseOrders, postedInvoices } = state.data;
  $('#rail-foot').innerHTML = `<span class="dot"></span><span>${vendors.length} approved vendors · ${purchaseOrders.length} open POs · ${postedInvoices.length} invoices already posted</span>`;
}

function renderRunCounter() {
  const count = state.runs.length;
  $('#run-counter').textContent = count ? `${count} run${count === 1 ? '' : 's'} in this browser` : 'no runs yet';
}

function renderScenarios() {
  const fixtures = state.data.fixtures;
  const groups = [
    { title: 'Core set', items: fixtures.slice(0, 8) },
    { title: 'Edge cases', items: fixtures.slice(8) },
  ];

  $('#scenario-list').innerHTML = groups
    .map(
      (group) => `<div class="scenario-group">
        <h3>${esc(group.title)}</h3>
        ${group.items
          .map((fixture) => {
            const last = state.results.get(fixture.file);
            const running = state.running && state.currentFixture === fixture.file;
            return `<button class="scenario${running ? ' is-running' : ''}${state.current && state.current.fixture && state.current.fixture.file === fixture.file ? ' is-current' : ''}" data-scenario="${esc(fixture.file)}">
              <span class="scenario-top">
                <span class="scenario-title">${esc(fixture.title)}</span>
                <span class="chip chip-${verdictClass(fixture.expect.verdict)}" title="the outcome this fixture is designed to produce">${esc(fixture.expect.verdict.toLowerCase())}</span>
              </span>
              <span class="scenario-tests">${esc(fixture.tests)}</span>
              ${last ? `<span class="scenario-meta"><span class="scenario-result">${esc(last.verdict)} · ${esc(last.primaryRule)} · ${last.durationMs} ms</span></span>` : ''}
            </button>`;
          })
          .join('')}
      </div>`,
    )
    .join('');
}

/* ------------------------------------------------------------ running ----- */

function setBusy(busy) {
  state.running = busy;
  const button = $('#run-all');
  button.disabled = busy;
  button.querySelector('span').textContent = busy ? 'Running…' : 'Run all 11 scenarios';
}

function renderShell(file, fixture) {
  const area = $('#stage-area');
  area.innerHTML = `
    <div class="doc-card">
      <div class="doc-thumb-slot" id="thumb-slot"></div>
      <div>
        <div class="doc-name">${esc(file.name)}</div>
        <div class="doc-meta">
          <span>${(file.size / 1024).toFixed(0)} KB</span>
          <span class="src" id="doc-source">reading…</span>
          ${fixture ? `<span>${esc(fixture.title)}</span>` : '<span>uploaded file</span>'}
        </div>
      </div>
      <div class="doc-actions">
        <a class="button button-quiet button-small" id="doc-open" href="./fixtures/${esc(file.name)}" target="_blank" rel="noopener" ${fixture ? '' : 'hidden'}>Open the PDF</a>
      </div>
    </div>
    <div class="result-grid">
      <div>
        <div class="stages" id="stages">
          <div class="stages-head"><h2>The run, stage by stage</h2><span class="meta" id="stages-meta">running…</span></div>
          ${STAGES.map(
            (stage, index) => `<div class="stage" data-stage="${stage.id}" id="stage-${stage.id}">
              <div class="stage-index">${index + 1}</div>
              <div>
                <div class="stage-title">${esc(stage.title)}</div>
                <div class="stage-summary">${esc(stage.hint)}</div>
              </div>
              <div class="stage-ms"></div>
            </div>`,
          ).join('')}
        </div>
      </div>
      <aside class="verdict" id="verdict-slot">
        <div class="decision" id="decision-card">
          <span class="verdict-badge" style="color:var(--muted);background:var(--surface-2)">working</span>
          <h2>Reading the invoice…</h2>
          <p class="why">Six stages, each one measured as it runs.</p>
        </div>
      </aside>
    </div>
    <div id="ask-slot"></div>
    <div id="detail-slot"></div>`;
}

function onStage(stage) {
  const row = $(`.stage[data-stage="${stage.id}"]`);
  if (!row) return;
  const index = STAGES.findIndex((entry) => entry.id === stage.id) + 1;

  if (stage.status === 'running') {
    row.classList.add('is-running');
    const summary = $('.stage-summary', row);
    if (stage.progress !== undefined) {
      summary.textContent = `reading the scan with OCR — ${Math.round((stage.progress || 0) * 100)}%`;
    }
    return;
  }

  row.classList.remove('is-running');
  row.classList.add('is-done');
  $('.stage-index', row).textContent = index;
  $('.stage-summary', row).textContent = stage.summary;
  $('.stage-ms', row).textContent = `${stage.ms} ms`;

  if (stage.facts && stage.facts.length) {
    const facts = document.createElement('dl');
    facts.className = 'stage-facts';
    facts.innerHTML = stage.facts
      .map((fact) => `<div class="fact"><dt>${esc(fact.label)}</dt><dd>${esc(fact.value)}</dd></div>`)
      .join('');
    row.querySelector('div:nth-child(2)').appendChild(facts);
  }
  if (stage.bullets && stage.bullets.length) {
    const list = document.createElement('ul');
    list.className = 'stage-notes';
    list.innerHTML = stage.bullets.map((bullet) => `<li>${esc(bullet)}</li>`).join('');
    row.querySelector('div:nth-child(2)').appendChild(list);
  }

  const meta = $('#stages-meta');
  if (meta) meta.textContent = `${index} of ${STAGES.length}`;
}

async function execute(file, bytes, fixture) {
  state.running = true;
  state.currentFixture = fixture ? fixture.file : null;
  setBusy(true);
  renderScenarios();
  renderShell(file, fixture);

  let run = null;
  try {
    run = await runPipeline({
      file,
      bytes,
      data: state.data,
      fixture,
      emit: onStage,
    });
  } catch (error) {
    $('#decision-card').innerHTML = `<span class="verdict-badge" style="color:var(--reject);background:var(--reject-bg)">failed</span>
      <h2>The run stopped</h2><p class="why">${esc(error.message)}</p>`;
    setBusy(false);
    state.running = false;
    return;
  }

  state.current = run;
  state.currentFixture = null;
  state.results.set(file.name, { verdict: run.verdict, primaryRule: run.primaryRule, durationMs: run.durationMs });
  state.runs = saveRun(run.summary);

  const thumbSlot = $('#thumb-slot');
  if (thumbSlot && run.thumb) {
    thumbSlot.innerHTML = `<img class="doc-thumb" alt="First page of ${esc(file.name)}" src="${run.thumb}">`;
  }
  const source = $('#doc-source');
  if (source) {
    source.textContent = run.ocrUsed ? `scanned · OCR ${run.ocrConfidence}%` : 'text layer';
  }

  renderVerdict(run);
  renderDetail(run);
  renderAsk(run);
  setBusy(false);
  state.running = false;
  renderScenarios();
  renderRunCounter();
  renderDashboard();
}

async function runFixture(fixture) {
  if (state.running) return;
  const response = await fetch(`./fixtures/${fixture.file}`);
  if (!response.ok) {
    $('#rail-foot').innerHTML = `<span class="dot"></span><span>Could not load ${esc(fixture.file)}: HTTP ${response.status}</span>`;
    return;
  }
  const buffer = await response.arrayBuffer();
  await execute({ name: fixture.file, size: buffer.byteLength }, new Uint8Array(buffer), fixture);
}

async function runUpload(file) {
  if (state.running) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    $('#rail-foot').innerHTML = '<span class="dot"></span><span>That is not a PDF. Docket reads PDFs, including scans.</span>';
    return;
  }
  const buffer = await file.arrayBuffer();
  await execute({ name: file.name, size: buffer.byteLength }, new Uint8Array(buffer), null);
}

async function runAll() {
  if (state.running) return;
  const fixtures = state.data.fixtures;
  const results = [];
  state.scorecard = null;
  $('#stage-area').innerHTML = `<div class="empty"><p class="eyebrow">Running the whole set</p><h1 id="all-progress">Starting…</h1><p class="lede">Eleven invoices through the same process, one after another. This takes about a minute: the scanned invoice is read by OCR in the browser.</p></div>`;
  setBusy(true);

  for (let index = 0; index < fixtures.length; index += 1) {
    const fixture = fixtures[index];
    const progress = $('#all-progress');
    if (progress) progress.textContent = `${index + 1} of ${fixtures.length} · ${fixture.title}`;
    const response = await fetch(`./fixtures/${fixture.file}`);
    const buffer = await response.arrayBuffer();
    const run = await runPipeline({
      file: { name: fixture.file, size: buffer.byteLength },
      bytes: new Uint8Array(buffer),
      data: state.data,
      fixture,
      emit: () => {},
    });
    state.runs = saveRun(run.summary);
    state.results.set(fixture.file, { verdict: run.verdict, primaryRule: run.primaryRule, durationMs: run.durationMs });
    results.push({ fixture, run });
    state.current = run;
  }

  state.scorecard = results;
  setBusy(false);
  state.running = false;
  renderScenarios();
  renderRunCounter();
  renderDashboard();
  renderScorecard(results);
}

function renderScorecard(results) {
  const passed = results.filter((row) => row.run.verdict === row.fixture.expect.verdict && row.run.primaryRule === row.fixture.expect.rule).length;
  const total = results.reduce((sum, row) => sum + row.run.durationMs, 0);
  const last = results[results.length - 1].run;

  $('#stage-area').innerHTML = `
    <div class="scorecard">
      <div class="scorecard-head">
        <h2>All eleven fixtures, decided as designed</h2>
        <span class="tally ${passed === results.length ? '' : 'bad'}">${passed} / ${results.length}${passed === results.length ? ' ✓' : ''}</span>
      </div>
      <p class="why" style="font-size:12.5px;color:var(--ink-soft);margin-top:6px">${total.toFixed(0)} ms of processing across the set. Each row compares the verdict and the deciding rule with what the fixture was built to produce.</p>
      <table>
        <thead><tr><th>Invoice</th><th>Expected</th><th>Decided</th><th>By</th><th style="text-align:right">Time</th><th></th></tr></thead>
        <tbody>
          ${results
            .map(({ fixture, run }) => {
              const ok = run.verdict === fixture.expect.verdict && run.primaryRule === fixture.expect.rule;
              return `<tr>
                <td>${esc(fixture.title)}</td>
                <td><span class="chip chip-${verdictClass(fixture.expect.verdict)}">${esc(fixture.expect.verdict)}</span></td>
                <td><span class="chip chip-${verdictClass(run.verdict)}">${esc(run.verdict)}</span></td>
                <td class="mono">${esc(run.primaryRule)}</td>
                <td class="mono" style="text-align:right">${run.durationMs} ms</td>
                <td class="${ok ? 'ok' : 'bad'}">${ok ? 'ok' : 'differs'}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    <div id="last-run-slot"></div>`;

  renderShellInto($('#last-run-slot'), last);
  renderVerdict(last);
  renderDetail(last);
  renderAsk(last);
}

function renderShellInto(container, run) {
  container.innerHTML = `
    <div class="doc-card">
      <img class="doc-thumb" alt="First page" src="${run.thumb}">
      <div>
        <div class="doc-name">${esc(run.fileName)}</div>
        <div class="doc-meta"><span>${run.pageCount} page${run.pageCount > 1 ? 's' : ''}</span><span class="src">${run.ocrUsed ? `scanned · OCR ${run.ocrConfidence}%` : 'text layer'}</span><span>the last run in the set</span></div>
      </div>
      <div class="doc-actions"><a class="button button-quiet button-small" href="./fixtures/${esc(run.fileName)}" target="_blank" rel="noopener">Open the PDF</a></div>
    </div>
    <div class="result-grid">
      <div><div class="stages"><div class="stages-head"><h2>The run, stage by stage</h2><span class="meta">${run.durationMs} ms total</span></div>
        ${run.stages
          .map(
            (stage, index) => `<div class="stage is-done" id="stage-${stage.id}">
              <div class="stage-index">${index + 1}</div>
              <div>
                <div class="stage-title">${esc(stage.title)}</div>
                <div class="stage-summary">${esc(stage.summary)}</div>
                <dl class="stage-facts">${stage.facts.map((fact) => `<div class="fact"><dt>${esc(fact.label)}</dt><dd>${esc(fact.value)}</dd></div>`).join('')}</dl>
                ${stage.bullets.length ? `<ul class="stage-notes">${stage.bullets.map((bullet) => `<li>${esc(bullet)}</li>`).join('')}</ul>` : ''}
              </div>
              <div class="stage-ms">${stage.ms} ms</div>
            </div>`,
          )
          .join('')}
      </div></div>
      <aside class="verdict" id="verdict-slot"></aside>
    </div>
    <div id="ask-slot"></div>
    <div id="detail-slot"></div>`;
}

/* ------------------------------------------------------------- decision --- */

function renderVerdict(run) {
  const slot = $('#verdict-slot');
  if (!slot) return;
  const tone = verdictClass(run.verdict);
  slot.innerHTML = `
    <div class="decision is-${tone}">
      <span class="verdict-badge verdict-${tone}">${esc(run.verdict)}</span>
      <h2>${esc(run.headline)}</h2>
      <div><span class="rule-id">${esc(run.primaryRule)}</span> <span style="font-size:12.5px;color:var(--muted)">${esc(run.primaryRuleTitle)}</span></div>
      <p class="why">${esc(run.primaryMessage)}</p>
      <div class="next"><b>Next:</b> ${esc(run.nextAction)}</div>
    </div>
    <div class="key-facts">
      <div class="row"><span>Amount</span><span>${run.invoice.total === null ? 'not read' : formatINR(run.invoice.total)}</span></div>
      <div class="row"><span>Vendor</span><span>${esc(run.vendor ? run.vendor.name : run.invoice.vendorName || 'not on the master')}</span></div>
      <div class="row"><span>Invoice number</span><span>${esc(run.invoice.invoiceNumber || 'not found')}</span></div>
      <div class="row"><span>Invoice date</span><span>${run.invoice.invoiceDate ? formatDate(run.invoice.invoiceDate) : 'not found'}</span></div>
      <div class="row"><span>Purchase order</span><span>${esc(run.po ? run.po.poNumber : 'none matched')}</span></div>
      <div class="row"><span>Key fields read</span><span>${run.fieldCount} of ${run.keyFieldCount}</span></div>
      <div class="row"><span>Rules</span><span>${run.tally.pass} pass · ${run.tally.warn} warn · ${run.tally.fail} fail</span></div>
      <div class="row"><span>Run time</span><span>${run.durationMs} ms</span></div>
    </div>`;
}

function renderDetail(run) {
  const slot = $('#detail-slot');
  if (!slot) return;

  const ruleRows = run.rules
    .map((rule) => {
      const mark = { pass: '✓', warn: '!', fail: '✗', na: '–' }[rule.status];
      const evidence = rule.evidence.length
        ? `<table class="rule-evidence"><tbody>${rule.evidence
            .map((item) => {
              const got = item.kind === 'money' ? formatINR(item.value) : item.kind === 'rate' ? `${Math.round(item.value * 100)}%` : item.value;
              const expected =
                item.expected === undefined
                  ? ''
                  : item.expected.kind === 'money'
                    ? formatINR(item.expected.value)
                    : item.expected.kind === 'rate'
                      ? `${Math.round(item.expected.value * 100)}%`
                      : item.expected.value;
              const cls = item.ok === undefined ? '' : item.ok ? 'good' : 'bad';
              return `<tr><td>${esc(item.label)}${item.note ? `<br><span style="color:var(--muted)">${esc(item.note)}</span>` : ''}</td><td class="${cls}">${esc(got)}</td><td>${expected === '' ? '' : `vs ${esc(expected)}`}</td></tr>`;
            })
            .join('')}</tbody></table>`
        : '';
      return `<details class="rule-row" id="rule-${rule.id}">
        <summary>
          <span class="rule-mark ${rule.status}">${mark}</span>
          <span class="rule-id">${esc(rule.id)}</span>
          <span class="rule-msg">${esc(rule.message)}</span>
        </summary>
        <div class="rule-body">${evidence || '<p class="rule-msg" style="color:var(--muted)">No evidence recorded for this rule.</p>'}</div>
      </details>`;
    })
    .join('');

  const fieldOrder = ['vendorName', 'vendorGstin', 'invoiceNumber', 'invoiceDate', 'poRef', 'net', 'cgst', 'sgst', 'total'];
  const fieldLabels = {
    vendorName: 'Vendor name',
    vendorGstin: 'Vendor GSTIN',
    invoiceNumber: 'Invoice number',
    invoiceDate: 'Invoice date',
    poRef: 'PO reference',
    net: 'Taxable value',
    cgst: 'CGST',
    sgst: 'SGST',
    total: 'Total',
  };
  const fieldRows = fieldOrder
    .filter((key) => run.invoice.fields[key])
    .map((key) => {
      const field = run.invoice.fields[key];
      const value = ['net', 'cgst', 'sgst', 'total'].includes(key) ? formatINR(field.value) : key === 'invoiceDate' ? formatDate(field.value) : field.value;
      return `<tr id="field-${key}">
        <td>${esc(fieldLabels[key])}</td>
        <td class="v">${esc(value)}</td>
        <td class="conf">${Math.round(field.confidence * 100)}%</td>
        <td><span class="snippet" title="${esc(field.line || '')}">${esc(field.line || 'derived')}</span></td>
        <td class="meth">${esc(field.method)}</td>
      </tr>`;
    })
    .join('');

  const missing = fieldOrder.filter((key) => !run.invoice.fields[key]);
  const missingRow = missing.length
    ? `<tr><td colspan="5" class="meth" style="color:var(--review)">Not found on the page: ${missing.map((key) => esc(fieldLabels[key].toLowerCase())).join(', ')}.</td></tr>`
    : '';

  const lineItems = run.invoice.lineItems.length
    ? `<div class="panel">
        <div class="panel-head"><h2>Line items as read</h2><span class="meta">${run.invoice.lineItems.length} row${run.invoice.lineItems.length === 1 ? '' : 's'}</span></div>
        <table class="field-table">
          <thead><tr><th>Description</th><th>HSN</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead>
          <tbody>${run.invoice.lineItems
            .map(
              (item) => `<tr><td>${esc(item.description)}</td><td class="v">${esc(item.hsn)}</td><td class="v">${item.qty}</td><td class="v">${formatINR(item.rate)}</td><td class="v">${formatINR(item.amount)}</td></tr>`,
            )
            .join('')}</tbody>
        </table>
      </div>`
    : '';

  slot.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h2>The rule ledger</h2><span class="meta">${run.tally.pass} pass · ${run.tally.warn} warn · ${run.tally.fail} fail · ${run.tally.na} not applicable</span></div>
      ${ruleRows}
    </div>
    <div class="panel">
      <div class="panel-head"><h2>Where every field came from</h2><span class="meta">value · confidence · the line it was read from</span></div>
      <table class="field-table">
        <thead><tr><th>Field</th><th>Value</th><th>Conf.</th><th>Read from</th><th>How</th></tr></thead>
        <tbody>${fieldRows}${missingRow}</tbody>
      </table>
    </div>
    ${lineItems}`;
}

/* --------------------------------------------------------------- ask ------ */

const modelState = { key: '', model: 'claude-3-5-haiku-latest' };

function renderExchange(entry) {
  const answer = entry.answer;
  const cites = (answer.cites || [])
    .map((cite) => {
      const target = cite.kind === 'rule' ? `rule-${cite.id}` : cite.kind === 'stage' ? `stage-${cite.id}` : `field-${cite.id}`;
      return `<button class="cite" type="button" data-jump="${esc(target)}">${esc(cite.label)}</button>`;
    })
    .join('');
  return `<div class="exchange${answer.refused ? ' is-refused' : ''}">
    <p class="q">${esc(entry.question)}</p>
    <div class="a">
      <p class="a-action">${esc(answer.action)}</p>
      ${answer.reason ? `<p class="a-reason">${esc(answer.reason)}</p>` : ''}
      <p class="a-foot">${answer.evidence ? `<span class="a-evidence">${esc(answer.evidence)}</span>` : ''}${cites}<span class="mode ${entry.modelText ? 'mode-model' : ''}">${entry.modelText ? 'rephrased by your model' : 'from the record'}</span></p>
      ${entry.modelText ? `<p class="a-model"><span>${esc(entry.model || 'model')}:</span> ${esc(entry.modelText)}</p>` : ''}
      ${entry.modelError ? `<p class="a-model is-error">model rephrasing failed: ${esc(entry.modelError)} — the answer above is the grounded one.</p>` : ''}
    </div>
  </div>`;
}

function paintAskLog() {
  const log = $('#ask-log');
  if (log) log.innerHTML = state.ask.log.map(renderExchange).join('');
}

function renderAsk(run) {
  const slot = $('#ask-slot');
  if (!slot) return;
  if (!state.ask || state.ask.runId !== run.id) state.ask = { runId: run.id, log: [] };

  const suggestions = SUGGESTIONS[run.verdict] || SUGGESTIONS.REVIEW;
  slot.innerHTML = `
    <div class="panel ask">
      <div class="panel-head">
        <h2>Ask Docket</h2>
        <span class="meta" id="ask-mode">${modelState.key ? 'answers from the record, rephrased by your model' : 'answers from the record · no model call'}</span>
      </div>
      <div class="ask-body">
        <div class="ask-chips">
          ${suggestions.map((question) => `<button class="ask-chip" type="button" data-ask="${esc(question)}">${esc(question)}</button>`).join('')}
        </div>
        <form class="ask-form" id="ask-form">
          <input id="ask-input" class="ask-input" type="text" placeholder="Ask anything: this invoice, the policy, or how Docket works…" autocomplete="off" aria-label="Ask Docket">
          <button class="button button-primary button-small" type="submit">Ask</button>
        </form>
        <div class="ask-log" id="ask-log" aria-live="polite">${state.ask.log.map(renderExchange).join('')}</div>
        <details class="ask-key">
          <summary>Rephrase answers with your own model key (optional)</summary>
          <p class="ask-key-note">
            Docket answers from the run record on its own, with no model and no key. If you paste an Anthropic API key,
            each answer is also sent to a model to be rephrased from the same facts and nothing else. The key stays in
            this tab and is never stored or sent anywhere except that call.
          </p>
          <div class="ask-key-row">
            <input id="ask-key" type="password" placeholder="sk-ant-…" autocomplete="off" aria-label="Anthropic API key">
            <input id="ask-model" type="text" value="${esc(modelState.model)}" aria-label="Model name">
          </div>
        </details>
      </div>
    </div>`;

  const form = $('#ask-form');
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('#ask-input');
      if (!input) return;
      const question = input.value;
      input.value = '';
      handleAsk(run, question);
    });
  }

  const keyInput = $('#ask-key');
  if (keyInput) {
    if (modelState.key) keyInput.placeholder = 'key set for this tab';
    keyInput.addEventListener('change', () => {
      modelState.key = keyInput.value.trim();
      keyInput.value = '';
      keyInput.placeholder = modelState.key ? 'key set for this tab' : 'sk-ant-…';
    });
  }
  const modelInput = $('#ask-model');
  if (modelInput) {
    modelInput.addEventListener('change', () => {
      modelState.model = modelInput.value.trim() || 'claude-3-5-haiku-latest';
    });
  }
}

async function handleAsk(run, question) {
  const text = String(question || '').trim();
  if (!text) return;
  const answer = ask(text, run, state.data);
  const entry = { question: text, answer };
  state.ask.log.push(entry);
  paintAskLog();

  if (modelState.key) {
    try {
      entry.modelText = await rephrase(text, `${answer.action} ${answer.reason}`, factsFor(run, answer, text, state.data), {
        apiKey: modelState.key,
        model: modelState.model,
      });
      entry.model = modelState.model;
    } catch (error) {
      entry.modelError = error.message;
    }
    paintAskLog();
  }
}

/* ------------------------------------------------------------ dashboard --- */

function renderDashboard() {
  const body = $('#dashboard-body');
  if (!body || !state.data) return;

  if (!state.runs.length) {
    body.innerHTML = `<div class="empty">
      <p class="eyebrow">Nothing yet</p>
      <h1>No runs in this browser</h1>
      <p class="lede">Run an invoice and it lands here: verdict, the rule that decided it, the amount, and how long the process took. History is kept in this browser only.</p>
      <div class="empty-actions"><button class="button button-primary" data-scenario="01-clean-explicit-po.pdf">Run the clean invoice</button></div>
    </div>`;
    return;
  }

  const summary = summariseRuns(state.runs);
  const ruleHits = Object.entries(summary.byRule).sort((a, b) => b[1] - a[1]);

  body.innerHTML = `
    <div class="kpis">
      <div class="kpi"><div class="label">Runs</div><div class="value">${summary.total}</div><div class="sub">in this browser</div></div>
      <div class="kpi"><div class="label">Approved</div><div class="value" style="color:var(--approve)">${summary.byVerdict.APPROVE}</div><div class="sub">${Math.round(summary.approveRate * 100)}% of runs</div></div>
      <div class="kpi"><div class="label">For review</div><div class="value" style="color:var(--review)">${summary.byVerdict.REVIEW}</div><div class="sub">a person decides</div></div>
      <div class="kpi"><div class="label">Rejected</div><div class="value" style="color:var(--reject)">${summary.byVerdict.REJECT}</div><div class="sub">nothing payable</div></div>
      <div class="kpi"><div class="label">Value approved</div><div class="value">${formatINR(summary.valueApproved)}</div><div class="sub">sum of approved totals</div></div>
      <div class="kpi"><div class="label">Mean run</div><div class="value">${summary.medianMs.toFixed(0)}<span style="font-size:13px"> ms</span></div><div class="sub">read to decision</div></div>
    </div>

    <div class="panel" style="margin-top:0">
      <div class="panel-head"><h2>Runs</h2><span class="meta">click a row to run it again</span></div>
      <table class="runs-table">
        <thead><tr><th>When</th><th>Invoice</th><th>Vendor</th><th>Amount</th><th>Verdict</th><th>Decided by</th><th style="text-align:right">Time</th></tr></thead>
        <tbody>
          ${state.runs
            .map(
              (run) => `<tr ${run.fixture ? `data-scenario="${esc(run.fixture)}"` : ''}>
                <td class="file">${esc(new Date(run.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }))}</td>
                <td>${esc(run.invoiceNumber || '—')}<br><span class="file">${esc(run.fileName)}</span></td>
                <td>${esc(run.vendorName || '—')}</td>
                <td class="num">${run.total === null || run.total === undefined ? '—' : formatINR(run.total)}</td>
                <td><span class="chip chip-${verdictClass(run.verdict)}">${esc(run.verdict)}</span></td>
                <td class="file">${esc(run.primaryRule)}</td>
                <td class="num">${run.durationMs} ms</td>
              </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>What decided the runs</h2><span class="meta">the rule that fired, counted</span></div>
      <div style="padding:12px 16px 16px">
        <div class="rule-hits">${ruleHits.map(([rule, count]) => `<span class="hit">${esc(rule)} · ${count}</span>`).join('')}</div>
      </div>
    </div>`;
}

/* --------------------------------------------------------------- policy --- */

function renderPolicy() {
  const body = $('#policy-body');
  if (!body || !state.data) return;
  const { policy, vendors, purchaseOrders, postedInvoices } = state.data;

  const billed = (poNumber) => postedInvoices.filter((row) => row.poNumber === poNumber).reduce((sum, row) => sum + row.net, 0);

  const ruleRows = RULES.map(
    (rule) => `<tr>
      <td class="code">${esc(rule.id)}</td>
      <td>${esc(rule.asks)}</td>
      <td>${rule.severity === 'blocking' ? 'a failure rejects' : rule.severity === 'attention' ? 'a warning reviews' : 'context only'}</td>
    </tr>`,
  ).join('');

  body.innerHTML = `
    <div class="policy-grid">
      <div class="card">
        <h3>${esc(policy.name)} · ${esc(policy.version)}</h3>
        <ul>
          <li>Price variance is tolerated up to the greater of ${Math.round(policy.priceTolerancePct * 100)}% of the line value or ${formatINR(policy.priceToleranceFloor)}.</li>
          <li>Arithmetic differences under ${formatINR(policy.arithmeticTolerance)} are treated as rounding.</li>
          <li>OCR confidence below ${policy.minOcrConfidence}% sends the invoice to a person.</li>
          <li>Duplicates are looked for across ${policy.duplicateWindowDays} days of ledger history.</li>
          <li>Standard GST rate ${Math.round(policy.taxRateStandard * 100)}% for an intra-state supply.</li>
        </ul>
      </div>
      <div class="card">
        <h3>How a verdict is reached</h3>
        <ul>
          <li><b>Any blocking rule fails</b> → REJECT. Nothing posts.</li>
          <li><b>Any attention rule warns</b> → REVIEW. A person decides; the rule that fired is named.</li>
          <li><b>Everything passes</b> → APPROVE, and the run says which rule carried the decision.</li>
          <li>Rules that could not run are recorded as not applicable, never as a pass.</li>
        </ul>
      </div>
      <div class="card">
        <h3>What this build does not do</h3>
        <ul>
          <li>No server and no API keys: the PDF is read in the browser with pdf.js, and the scan with Tesseract.</li>
          <li>No LLM in the decision path. Extraction is label patterns; the decision is the rules below.</li>
          <li>The ledger is a static snapshot: approving a run does not consume the PO. In production that is the post-back step.</li>
          <li>Ask Docket answers from the run record with no model call. A model is only used to rephrase an answer if you paste your own key, and it sees the same facts and nothing else.</li>
        </ul>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>The fourteen rules, in the order they decide</h2><span class="meta">order is precedence</span></div>
      <table class="data-table">
        <thead><tr><th>Rule</th><th>The question it asks</th><th>If it fails</th></tr></thead>
        <tbody>${ruleRows}</tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Approved vendors</h2><span class="meta">${vendors.length} records</span></div>
      <table class="data-table">
        <thead><tr><th>ID</th><th>Vendor</th><th>GSTIN</th><th>Category</th><th>Terms</th><th>Approved</th></tr></thead>
        <tbody>${vendors
          .map(
            (vendor) => `<tr>
              <td class="code">${esc(vendor.id)}</td>
              <td>${esc(vendor.name)}</td>
              <td class="code">${esc(vendor.gstin)}</td>
              <td>${esc(vendor.category)}</td>
              <td>${esc(vendor.paymentTerms)}</td>
              <td class="ok">${vendor.approved ? '✓' : '—'}</td>
            </tr>`,
          )
          .join('')}</tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Open purchase orders</h2><span class="meta">${purchaseOrders.length} POs · value before tax</span></div>
      <table class="data-table">
        <thead><tr><th>PO</th><th>Vendor</th><th>Requested by</th><th>Issued</th><th style="text-align:right">Value</th><th style="text-align:right">With GST</th><th style="text-align:right">Billed</th><th style="text-align:right">Remaining</th></tr></thead>
        <tbody>${purchaseOrders
          .map((po) => {
            const used = billed(po.poNumber);
            return `<tr>
              <td class="code">${esc(po.poNumber)}</td>
              <td>${esc(po.vendorId)}</td>
              <td>${esc(po.requestedBy)}</td>
              <td>${formatDate(po.issuedOn)}</td>
              <td class="num">${formatINR(po.net)}</td>
              <td class="num">${formatINR(po.gross)}</td>
              <td class="num">${formatINR(used)}</td>
              <td class="num">${formatINR(po.net - used)}</td>
            </tr>`;
          })
          .join('')}</tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-head"><h2>Invoices already posted</h2><span class="meta">${postedInvoices.length} rows · the duplicate check reads this</span></div>
      <table class="data-table">
        <thead><tr><th>Invoice</th><th>Vendor</th><th>PO</th><th>Invoice date</th><th>Posted</th><th>Journal</th><th style="text-align:right">Net</th><th style="text-align:right">Total</th></tr></thead>
        <tbody>${postedInvoices
          .map(
            (row) => `<tr>
              <td class="code">${esc(row.invoiceNumber)}</td>
              <td>${esc(row.vendorName)}</td>
              <td class="code">${esc(row.poNumber)}</td>
              <td>${formatDate(row.invoiceDate)}</td>
              <td>${formatDate(row.postedOn)}</td>
              <td class="code">${esc(row.journal)}</td>
              <td class="num">${formatINR(row.net)}</td>
              <td class="num">${formatINR(row.total)}</td>
            </tr>`,
          )
          .join('')}</tbody>
      </table>
    </div>

    <p class="fineprint">Every company, GSTIN, bank detail and amount here is invented for this case study. No real vendor data is used, and the app makes no network calls after it loads.</p>`;
}

init();
