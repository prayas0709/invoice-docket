/**
 * The procurement data the process works against.
 *
 * Three masters: approved vendors, open purchase orders, and the AP ledger of
 * invoices already posted. All of it is static JSON in the repo, so a run is
 * reproducible and a reviewer can read the ground truth next to the decision.
 */

const CACHE = new Map();

async function loadJson(path) {
  if (CACHE.has(path)) return CACHE.get(path);
  const response = await fetch(path, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const data = await response.json();
  CACHE.set(path, data);
  return data;
}

export async function loadData(base = '.') {
  const [vendorsFile, poFile, ledgerFile, policyFile, manifestFile] = await Promise.all([
    loadJson(`${base}/data/vendors.json`),
    loadJson(`${base}/data/purchase-orders.json`),
    loadJson(`${base}/data/posted-invoices.json`),
    loadJson(`${base}/data/policy.json`),
    loadJson(`${base}/fixtures/manifest.json`),
  ]);

  return {
    buyer: vendorsFile.buyer,
    vendors: vendorsFile.vendors,
    unapprovedExample: vendorsFile.unapprovedExample,
    purchaseOrders: poFile.purchaseOrders,
    postedInvoices: ledgerFile.postedInvoices,
    policy: policyFile,
    fixtures: manifestFile.fixtures,
  };
}
