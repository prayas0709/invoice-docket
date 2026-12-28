/**
 * Run history, kept in the browser.
 *
 * The dashboard reads this. Nothing leaves the page: a reviewer's runs are
 * theirs, and the app has no server to send them to.
 */

const KEY = 'docket.runs.v1';
const LIMIT = 60;

function safeParse(raw, fallback) {
  try {
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function loadRuns() {
  try {
    const runs = safeParse(window.localStorage.getItem(KEY), []);
    return Array.isArray(runs) ? runs : [];
  } catch {
    return [];
  }
}

export function saveRun(run) {
  const runs = [run, ...loadRuns().filter((row) => row.id !== run.id)].slice(0, LIMIT);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(runs));
  } catch {
    // Private mode or a full quota: the run still renders, it just will not
    // survive a reload. Better than failing the run.
  }
  return runs;
}

export function clearRuns() {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

export function summariseRuns(runs) {
  const total = runs.length;
  const byVerdict = { APPROVE: 0, REVIEW: 0, REJECT: 0 };
  let duration = 0;
  let value = 0;
  const byRule = {};
  for (const run of runs) {
    byVerdict[run.verdict] = (byVerdict[run.verdict] || 0) + 1;
    duration += run.durationMs || 0;
    if (run.verdict === 'APPROVE') value += run.total || 0;
    byRule[run.primaryRule] = (byRule[run.primaryRule] || 0) + 1;
  }
  return {
    total,
    byVerdict,
    approveRate: total ? byVerdict.APPROVE / total : 0,
    medianMs: total ? duration / total : 0,
    valueApproved: value,
    byRule,
  };
}
