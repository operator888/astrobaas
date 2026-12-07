#!/usr/bin/env node
/**
 * "Finance plugin ready" (src/plugins/finance) — the readiness audit's fixes
 * and the issuer integration. Every check below was watched FAILING with its
 * fix reverted (see the PR for the list).
 *
 *  - U: the fixes that are pure or need only the module's own store (an
 *    in-memory one, as tests/finance.test.mjs uses): parsers, VAT, DATEV,
 *    numbering across two "processes", archive integrity, English documents
 *    and portal, receipts attached later, inbound sales that resume.
 *  - S: the module as core's invoice ISSUER, on ALL THREE drivers, each in
 *    its own child process and database, driven through the real writers —
 *    `placeOrder`, `applyVerifiedEvent` (paid, a retried webhook, a second
 *    event id), `setOrderStatus`, `refundOrder`, `createInvoiceRecord`. One
 *    order ends with exactly ONE finance invoice and ONE number, which is the
 *    core record's number.
 *
 * Run with:  node tests/finance-ready.test.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs } from './lib/load.mjs';

const j = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll for an effect instead of guessing how long a fire-and-forget plugin
// action takes: a fixed pause passed on an idle machine and failed under load.
// If the effect never comes, the check after it still fails — just later.
const until = async (fn, ms = 10_000) => {
  const start = Date.now();
  while (!(await fn()) && Date.now() - start < ms) await sleep(50);
};

/* ================================================================ child === */

async function child(M) {
  const { LocalDB, inv, rules } = M;
  const out = {};
  const set = (k, v) => LocalDB.updateSetting(k, v);
  await set('tax_enabled', true);
  await set('shop_country', 'DE');
  await set('tax_prices_include_tax', true);
  await set('tax_rates', [{ class: 'standard', label: 'Standard', rate_bp: 1900 }]);
  await set('trader_legal_name', 'Test Shop GmbH');
  const product = await LocalDB.createProduct({
    status: 'active', price_cents: 11900, categories: [], images: [], on_sale: false, name: 'Widget',
    slug: `fr-widget-${process.pid}`, stock: 1000, in_stock: true, requires_shipping: false, tax_class: 'standard',
  });
  const issued = new Map();
  M.registry.setPluginProviders([{
    id: 'fr-stub', label: 'FR stub', requiredEnv: [],
    createSession: async () => ({ reference: 'x', redirectUrl: 'https://example.invalid' }),
    verifyWebhook: async () => { throw new Error('unused'); },
    refund: async (_o, amountCents, key) => {
      if (!issued.has(key)) issued.set(key, { refundId: `re_${issued.size + 1}`, amountCents });
      return issued.get(key);
    },
  }]);
  let n = 0;
  const place = async (extra = {}) => {
    n += 1;
    const r = await M.placeOrder({
      email: `fr${n}@example.com`, name: 'Erika Mustermann', items: [{ product_id: product.id, qty: 2 }],
      shipping_country: 'DE', shipping_postcode: '10115',
      shipping_address: { name: 'Erika Mustermann', line1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'DE' },
      payment_method: 'card', ...extra,
    });
    if (!r.ok) throw new Error(`placeOrder failed: ${r.message}`);
    await LocalDB.updateOrder(r.value.id, { payment_provider: 'fr-stub', payment_reference: 'x' });
    return r.value;
  };
  const pay = (o, evt) => M.applyVerifiedEvent({
    eventId: evt, reference: o.id, outcome: 'paid', amountCents: o.total_cents, currency: o.currency, rawType: 'fr.paid',
  });
  const settle = async () => {
    await inv.whenInvoiceIssuesSettled();
    // Plugin ACTIONS (the status-change hook) are fire-and-forget; give them
    // their turn, then wait for whatever issue they started.
    await sleep(150);
    await inv.whenInvoiceIssuesSettled();
  };
  const docsOf = async (id) => rules.invoiceDocumentsOf(await LocalDB.getOrder(id));

  // The finance plugin, active, as the platform would have it.
  M.pluginManager.registerPlugin(M.financePlugin);
  M.pluginManager.activatePlugin('finance');
  await sleep(100); // activate() re-mirrors the switch; let it land before the scenarios
  const store = M.createPluginStore('finance', LocalDB);
  const route = (method, p) => M.financePlugin.routes.find((r) => r.method === method && r.path === `/api/plugin/finance${p}`);
  const call = async (method, p, body) => {
    const url = new URL(`http://localhost/api/plugin/finance${p}`);
    const res = await route(method, p).handler({
      request: new Request(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }),
      url, params: {}, user: { id: 'u1', role: 'admin', email: 'admin@example.com' }, locals: {}, store,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const fin = () => new M.Finance(store, { fontBytes: async () => new Uint8Array(await fs.readFile(path.join(process.env.FR_ROOT, 'public/fonts/DejaVuSans.ttf'))) });
  const financeInvoices = async () => (await fin().listDocuments({ type: 'invoice' })).filter((d) => d.status !== 'draft');

  // S0: the v2 migration mirrors a switch that was already on into core.
  await store.put('config', 'settings', { auto_invoice_shop_orders: true });
  await M.financePlugin.migrations.find((m) => m.version === 2).up(store);
  out.s0 = { mirrored: (await LocalDB.getSettings()).find((s) => s.key === M.issuer.SHOP_BILLING_SETTING)?.value };
  // S0b: a mirror that drifted (the core write failed, a restored database)
  // is repaired on activation — every start.
  await LocalDB.updateSetting(M.issuer.SHOP_BILLING_SETTING, false);
  M.financePlugin.activate();
  await sleep(150);
  out.s0.repaired = (await LocalDB.getSettings()).find((s) => s.key === M.issuer.SHOP_BILLING_SETTING)?.value;
  await store.delete('config', 'settings');

  // Company profile + switch, through the module's own routes (the mirror runs there).
  const company = await call('PUT', '/company', {
    name: 'Test Shop', legal_form: 'GmbH', street: 'Hauptstr. 9', zip: '10115', city: 'Berlin', country: 'DE', vat_id: 'DE123456789', email: 'shop@example.com',
  });
  const off = await call('PUT', '/settings', { auto_invoice_shop_orders: false });
  out.s1 = {
    company: company.status, off: off.status,
    issuersOff: inv.registeredInvoiceIssuers(Object.fromEntries((await LocalDB.getSettings()).map((s) => [s.key, s.value]))).map((i) => i.id),
  };
  await call('PUT', '/settings', { auto_invoice_shop_orders: true });
  out.s1.issuersOn = inv.registeredInvoiceIssuers(Object.fromEntries((await LocalDB.getSettings()).map((s) => [s.key, s.value]))).map((i) => i.id);

  // S2: pay, a retried webhook (same event), a second delivery (new event id),
  // both at once on another order, then "completed" — ONE invoice, ONE number.
  const o1 = await place();
  await pay(o1, `evt_${o1.id}`);
  await pay(o1, `evt_${o1.id}`);
  await pay(o1, `evt_${o1.id}_again`);
  await settle();
  await M.setOrderStatus(o1.id, 'completed');
  await settle();
  const r1 = (await docsOf(o1.id)).filter((d) => d.kind === 'invoice');
  const f1 = (await financeInvoices()).filter((d) => d.external_ref === `shop:${o1.id}`);
  out.s2 = {
    records: r1.length, issuer: r1[0]?.issuer?.id, status: r1[0]?.issuer?.status, recordNumber: r1[0]?.issuer?.number,
    financeCount: f1.length, financeNumber: f1[0]?.number, financeStatus: f1[0]?.status, total: o1.total_cents, gross: f1[0]?.totals?.gross_cents,
    allInvoices: (await financeInvoices()).length,
    numbers: (await store.list('numbers', { uncapped: true })).filter((r) => r.id.startsWith('RE-')).length,
  };
  // "Issue again", and the issuer called directly again under the same record: still one.
  const again = await inv.issueInvoiceDocument(o1.id, r1[0].id);
  const direct = await M.financePlugin.filters[M.PLUGIN_HOOKS.INVOICE_ISSUERS]([], { settings: { [M.issuer.SHOP_BILLING_SETTING]: true } })[0]
    .issue(r1[0], { order: await LocalDB.getOrder(o1.id), key: `astrobaas:${r1[0].id}` });
  out.s2.againCalled = again.ok ? again.called : 'err';
  out.s2.directNumber = direct.number;
  out.s2.directPdf = direct.pdf?.private_ref ?? null;
  out.s2.afterAgain = (await financeInvoices()).filter((d) => d.external_ref === `shop:${o1.id}`).length;

  // S3: two payment webhooks for one order AT ONCE.
  const o2 = await place();
  await Promise.all([pay(o2, `evt_${o2.id}_a`), pay(o2, `evt_${o2.id}_b`)]);
  await settle();
  const r2 = (await docsOf(o2.id)).filter((d) => d.kind === 'invoice');
  const f2 = (await financeInvoices()).filter((d) => d.external_ref === `shop:${o2.id}`);
  out.s3 = { records: r2.length, financeCount: f2.length, same: !!f2[0] && r2[0]?.issuer?.number === f2[0].number, distinct: f2[0]?.number !== f1[0]?.number };

  // S4: a refund becomes a finance credit note against that invoice, refunded.
  const ref = await M.refundOrder(o1.id, 5000, 'staff', 'http://localhost').catch((e) => ({ ok: false, error: e.message }));
  await settle();
  const memos = (await docsOf(o1.id)).filter((d) => d.kind === 'credit_memo');
  const cns = (await fin().listDocuments({ type: 'credit_note' })).filter((d) => d.refers_to_id === f1[0]?.id);
  out.s4 = {
    refundOk: ref?.ok === true, refundMsg: ref?.message ?? ref?.error, memos: memos.length, memoIssuer: memos[0]?.issuer?.status, memoNumber: memos[0]?.issuer?.number,
    cnCount: cns.length, cnNumber: cns[0]?.number, cnGross: cns[0]?.totals?.gross_cents, memoTotal: memos[0]?.total_cents, cnStatus: cns[0]?.status,
  };

  // S5: an order invoiced by the OLD path (records "by hand only"), then a
  // record made by hand: the record is LINKED to that invoice, not re-issued.
  await set('invoice_record_on', 'manual');
  const o3 = await place();
  await pay(o3, `evt_${o3.id}`);
  await settle();
  await M.setOrderStatus(o3.id, 'completed');
  await settle();
  await until(async () => (await financeInvoices()).some((d) => d.external_ref === `shop:${o3.id}` && d.number));
  const legacy = (await financeInvoices()).filter((d) => d.external_ref === `shop:${o3.id}`);
  const made = await inv.createInvoiceRecord(o3.id, { finalise: true });
  await settle();
  const r3 = (await docsOf(o3.id)).filter((d) => d.kind === 'invoice');
  out.s5 = {
    legacyBefore: legacy.length, created: made.ok, recordNumber: r3[0]?.issuer?.number, legacyNumber: legacy[0]?.number,
    after: (await financeInvoices()).filter((d) => d.external_ref === `shop:${o3.id}`).length,
  };

  // S6: an order whose record was issued ELSEWHERE (the shop's POS) is never
  // invoiced by the module, not even on "completed".
  await set('invoice_record_on', 'paid');
  const o4 = await place();
  await LocalDB.updateOrder(o4.id, { external_receipt_no: 'POS-77' });
  await pay(o4, `evt_${o4.id}`);
  await settle();
  await M.setOrderStatus(o4.id, 'completed');
  await settle();
  const r4 = (await docsOf(o4.id)).filter((d) => d.kind === 'invoice');
  out.s6 = { records: r4.length, external: !!r4[0]?.issued_externally, finance: (await financeInvoices()).filter((d) => d.external_ref === `shop:${o4.id}`).length };

  const shopDocs = async (orderId) => (await fin().listDocuments()).filter((d) => d.external_ref === `shop:${orderId}` || d.external_ref?.startsWith(`shop:${orderId}:`));

  // S8 (review blocker 1): a draft record CANCELLED before the real one. The
  // sale is then `inv-2`: it carries the payment and the order's ref — with
  // and without an invoice from the old path in between.
  await set('invoice_record_on', 'manual');
  const o5 = await place();
  await pay(o5, `evt_${o5.id}`);
  await settle();
  const d5 = await inv.createInvoiceRecord(o5.id, { finalise: false });
  await inv.cancelInvoiceRecord(o5.id, d5.value.record.id);
  await M.setOrderStatus(o5.id, 'completed');
  await settle();
  await until(async () => (await shopDocs(o5.id)).some((x) => x.number));
  const legacy5 = (await shopDocs(o5.id)).map((d) => d.number);
  await inv.createInvoiceRecord(o5.id, { finalise: true });
  await settle();
  const r5 = (await docsOf(o5.id)).filter((d) => d.kind === 'invoice' && d.status === 'final');
  const f5 = (await shopDocs(o5.id)).filter((d) => d.type === 'invoice');
  const o6 = await place();
  await pay(o6, `evt_${o6.id}`);
  await settle();
  const d6 = await inv.createInvoiceRecord(o6.id, { finalise: false });
  await inv.cancelInvoiceRecord(o6.id, d6.value.record.id);
  await inv.createInvoiceRecord(o6.id, { finalise: true });
  await settle();
  const r6 = (await docsOf(o6.id)).filter((d) => d.kind === 'invoice' && d.status === 'final');
  const f6 = (await shopDocs(o6.id)).filter((d) => d.type === 'invoice');
  out.s8 = {
    legacy: legacy5, rec5: r5.map((d) => `${d.id.split('.').pop()}:${d.issuer?.number}`), fin5: f5.map((d) => `${d.number}:${d.status}:${d.external_ref === `shop:${o5.id}`}`),
    rec6: r6.map((d) => `${d.id.split('.').pop()}:${d.issuer?.number}`), fin6: f6.map((d) => `${d.number}:${d.status}:${d.external_ref === `shop:${o6.id}`}`),
  };

  // S9 (review should-fix 1, and "Issue again" after a refusal): a staff
  // correction — credit in full, then a corrected record — with the credit
  // REFUSED first (company profile emptied), the corrected invoice issued
  // meanwhile, and the credit issued again by hand afterwards. The money was
  // received once: nothing is left open, nothing is paid twice.
  await set('invoice_record_on', 'paid');
  const o7 = await place();
  await pay(o7, `evt_${o7.id}`);
  await settle();
  const sale7 = (await docsOf(o7.id)).find((d) => d.kind === 'invoice');
  const goodCompany = await fin().company();
  await store.put('config', 'company', { ...goodCompany, name: '' });
  const memo7 = await inv.creditInvoiceInFull(o7.id, sale7.id);
  await settle();
  const refused = (await docsOf(o7.id)).find((d) => d.id === memo7.value?.id);
  await store.put('config', 'company', goodCompany);
  await inv.createInvoiceRecord(o7.id, { finalise: true });
  await settle();
  const again7 = await inv.issueInvoiceDocument(o7.id, memo7.value.id);
  await settle();
  const all7 = await shopDocs(o7.id);
  const credits7 = (await fin().listDocuments({ type: 'credit_note' })).filter((d) => d.external_ref?.startsWith(`shop-credit:${o7.id}.`));
  const payments7 = (await fin().listPayments()).filter((p) => all7.some((d) => d.id === p.document_id) && p.method !== 'offset');
  out.s9 = {
    refusedStatus: refused?.issuer?.status, refusedError: refused?.issuer?.error ?? '', againOk: again7.ok && again7.state?.status,
    invoices: all7.filter((d) => d.type === 'invoice').map((d) => `${d.status}:${d.external_ref === `shop:${o7.id}` ? 'sale' : 'correction'}`),
    credits: credits7.map((d) => d.status), cash: payments7.reduce((x, p) => x + p.amount_cents, 0), total: o7.total_cents,
    open: [...all7, ...credits7].map((d) => (d.totals.due_cents ?? d.totals.gross_cents) - d.paid_cents),
  };

  // S10 (review should-fix 2): a refund against an invoice already cancelled
  // in the module (Storno) is refused, not credited a second time.
  const o8 = await place();
  await pay(o8, `evt_${o8.id}`);
  await settle();
  const f8 = (await shopDocs(o8.id))[0];
  await fin().cancelInvoice(f8.id, 'admin@example.com', 'storniert');
  const ref8 = await M.refundOrder(o8.id, 1000, 'staff', 'http://localhost');
  await settle();
  const memo8 = (await docsOf(o8.id)).find((d) => d.kind === 'credit_memo');
  out.s10 = {
    refund: ref8?.ok === true, memoStatus: memo8?.issuer?.status, memoError: memo8?.issuer?.error ?? '',
    credits: (await fin().listDocuments({ type: 'credit_note' })).filter((d) => d.refers_to_id === f8.id).length,
  };

  // S11 (review should-fix 3): a record whose 0 % line has no treatment on
  // file is refused with the reason — not invoiced as a German sale.
  const issuerObj = M.financePlugin.filters[M.PLUGIN_HOOKS.INVOICE_ISSUERS]([], { settings: { [M.issuer.SHOP_BILLING_SETTING]: true } })[0];
  const o9 = await LocalDB.getOrder(o1.id);
  const fake = { ...r1[0], id: `${o9.id}.inv-9`, lines: [{ ...r1[0].lines[0], tax_rate_bp: 0, tax_cents: 0, tax_treatment: undefined }] };
  const ans9 = await issuerObj.issue(fake, { order: { ...o9, invoice_records: [] }, key: 'astrobaas:x' });
  out.s11 = { ok: ans9.ok, error: ans9.error ?? '' };

  // S7: the books stay whole.
  const report = await M.integrityReport(fin());
  out.s7 = { ok: report.ok, problems: report.problems.filter((p) => p.severity === 'error').map((p) => p.message) };
  return out;
}

if (process.env.FINANCE_READY_CHILD) {
  const M = await loadTs('tests/fixtures/finance-ready-entry.ts', 'finready');
  await M.LocalDB.init();
  const result = await child(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* =============================================================== parent === */
let pass = 0;
let fail = 0;
const check = (name, cond) => { if (cond) pass++; else { fail++; console.error(`✗ ${name}`); } };
async function rejects(name, fn, re) {
  try { await fn(); fail++; console.error(`✗ ${name}: did not throw`); } catch (err) { check(`${name} (${err.message.slice(0, 70)})`, !re || re.test(err.message)); }
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'finance-ready-'));
process.env.PRIVATE_UPLOADS_DIR = tmp;
const font = new Uint8Array(await fs.readFile(path.join(ROOT, 'public/fonts/DejaVuSans.ttf')));

const Z = await loadTs('src/plugins/finance/lib/zip.ts', 'fr-zip');
const F = await loadTs('src/plugins/finance/lib/format.ts', 'fr-format');
const X = await loadTs('src/plugins/finance/lib/xml.ts', 'fr-xml');
const B = await loadTs('src/plugins/finance/lib/bank-parse.ts', 'fr-bank');
const T = await loadTs('src/plugins/finance/lib/tax.ts', 'fr-tax');
const R = await loadTs('src/plugins/finance/lib/reports.ts', 'fr-reports');
const LX = await loadTs('src/plugins/finance/lib/lexware.ts', 'fr-lx');
const C = await loadTs('src/plugins/finance/lib/einvoice-cii.ts', 'fr-cii');
const P = await loadTs('src/plugins/finance/lib/portal.ts', 'fr-portal');
const D = await loadTs('src/plugins/finance/lib/defaults.ts', 'fr-defaults');
const S = await loadTs('src/plugins/finance/lib/service.ts', 'fr-service');
const S2 = await loadTs('src/plugins/finance/lib/service.ts', 'fr-service-2');
const SAFE = await loadTs('src/plugins/finance/lib/safety.ts', 'fr-safety');
const RT = await loadTs('src/plugins/finance/routes.ts', 'fr-routes');
const ISS = await loadTs('src/plugins/finance/lib/issuer.ts', 'fr-issuer');
const AR = await loadTs('src/plugins/finance/lib/archive.ts', 'fr-archive');

function memoryStore(shared) {
  const data = shared ?? new Map();
  const ns = (c) => { if (!data.has(c)) data.set(c, new Map()); return data.get(c); };
  return {
    data,
    async list(c) { return [...ns(c)].map(([id, d]) => ({ id, data: JSON.parse(JSON.stringify(d)) })); },
    async get(c, id) { const v = ns(c).get(id); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
    async put(c, id, d) { ns(c).set(id, JSON.parse(JSON.stringify(d))); return d; },
    async delete(c, id) { return ns(c).delete(id); },
    async clear(c) { ns(c).clear(); },
  };
}
const seller = {
  name: 'Muster Agentur', legal_form: 'UG (haftungsbeschränkt)', street: 'Steinerne Furt 1', zip: '86167', city: 'Augsburg', country: 'DE',
  vat_id: 'DE123456789', tax_number: '103/123/45678', email: 'info@example.de', iban: 'DE02120300000000202051', bic: 'BYLADEM1001',
  phone: '+49 821 1234567', contact_person: 'Max Muster', default_payment_days: 14, document_language: 'de',
};
const A = 'tester@example.com';
const baseDeps = (over = {}) => ({ fontBytes: async () => font, sendEmail: async () => {}, emailStatus: () => ({ active: true, label: 'smtp' }), siteUrl: async () => 'https://cms.example.com', now: () => new Date('2026-10-13T09:00:00Z'), ...over });
async function newFinance(over = {}, store = memoryStore(), Svc = S) {
  const fin = new Svc.Finance(store, baseDeps(over));
  await fin.saveCompany(seller, A);
  return fin;
}
const customer = async (fin, extra = {}) => fin.createContact({ company_name: 'Kunde GmbH', email: 'ap@kunde.de', billing_address: { street: 'Weg 1', zip: '80331', city: 'München', country: 'DE' }, ...extra }, A);
const invoiceFor = async (fin, c, extra = {}) => fin.finalize((await fin.createDocument({ type: 'invoice', contact_id: c.id, lines: [{ name: 'Beratung', quantity: 1, unit: 'HUR', unit_price_cents: 10000, tax_rate: 19 }], ...extra }, A)).id, A);

/* ---- U1: ZIP entry names stay inside the archive (#18) ---- */
{
  check('U1: "....//....//etc/x.pdf" cannot climb out', Z.cleanEntryName('....//....//etc/x.pdf') === 'etc/x.pdf');
  check('U1: "/abs/../../x" loses its leading slash and its ".."', Z.cleanEntryName('/abs/../../x.pdf') === 'abs/x.pdf');
  const zip = Buffer.from(Z.buildZip([{ name: '/abs.pdf', data: new Uint8Array([1]) }, { name: '/abs.pdf', data: new Uint8Array([2]) }, { name: '....//../evil.pdf', data: new Uint8Array([3]) }]));
  check('U1: a duplicate is suffixed from the CLEANED name (no leading slash)', zip.includes(Buffer.from('abs-2.pdf')) && !zip.includes(Buffer.from('/abs-2.pdf')));
  check('U1: nothing in the archive names a parent directory', !zip.includes(Buffer.from('../')) && !zip.includes(Buffer.from('..\\')));
}

/* ---- U2: characters XML 1.0 forbids never reach an e-invoice (#19) ---- */
{
  const esc = F.escapeXml('A￾B￿C\uD800D\uDC00E 😀 \u0007');
  check(`U2: U+FFFE, U+FFFF, lone surrogates and C0 controls are removed, a real emoji kept (${j(esc)})`, esc === 'ABCDE 😀 ');
  const doc = {
    id: 'doc_x', type: 'invoice', status: 'open', number: 'RE-2026-0001', seller: { ...seller, name: 'Muster￾ Agentur' }, currency: 'EUR', price_mode: 'net', tax_treatment: 'domestic',
    recipient: { name: 'Kunde\uD800 GmbH', street: 'Weg 1', zip: '80331', city: 'München', country: 'DE', email: 'a@b.de' },
    lines: [{ id: 'a', type: 'item', name: 'Line￿', quantity: 1, unit: 'C62', unit_price_cents: 100, tax_rate: 19 }],
    issue_date: '2026-10-13', service_date: '2026-10-13', due_date: '2026-10-27', paid_cents: 0, einvoice_format: 'zugferd', created_at: '', updated_at: '',
  };
  doc.totals = T.computeTotals(doc.lines, 'domestic');
  const xml = C.buildCii(doc, 'en16931');
  check('U2: the generated CII carries none of them', !/[￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(xml));
}

/* ---- U3: the XML reader is linear on a long tag (#1) ---- */
{
  const big = `<a ${'x'.repeat(60_000)} b="1"><c/></a>`;
  const t0 = Date.now();
  const node = X.parseXml(big);
  const ms = Date.now() - t0;
  check(`U3: a 60 000-character tag parses in under a second (${ms} ms)`, ms < 1000);
  check('U3: ...and the attribute after the junk is still read', node.attrs.b === '1');
  const q = X.parseXml(`<r a='1' ns:b = "2&amp;3" c="x>y"/>`);
  check(`U3: quotes, namespaced names, entities and ">" inside a value (${j(q.attrs)})`, q.attrs.a === '1' && q.attrs.b === '2&3' && q.attrs.c === 'x>y');
}

/* ---- U4: MT940 amounts without decimals (#2) ---- */
{
  const mt = [':20:STARTUMS', ':25:DE02120300000000202051', ':28C:00001/001', ':60F:C261013EUR0,',
    ':61:2610131013C1500,NTRFNONREF', ':86:166?20RE-2026-0001?32Kunde GmbH',
    ':61:2610131013D12,5NTRFNONREF', ':86:105?20Gebuehr?32Bank',
    ':61:2610131013C1500,00NTRFNONREF', ':86:166?20RE-2026-0002?32Kunde GmbH', ':62F:C261013EUR0,', '-'].join('\n');
  const st = B.parseStatement(mt);
  const amounts = st.transactions.map((t) => t.amount_cents);
  check(`U4: "1500," is 1500.00, "12,5" is 12.50, "1500,00" is 1500.00 (${j(amounts)})`, j(amounts) === j([150000, -1250, 150000]));
  check('U4: mt940Cents refuses what is not an MT940 amount', B.mt940Cents('1.500,00') === null && B.mt940Cents('abc') === null && B.mt940Cents('12,345') === null);
}

/* ---- U5: VAT return ---- */
{
  // #3: a reverse-charge purchase read from an e-invoice declares the VAT owed and deducted.
  const fin = await newFinance();
  const rcDoc = {
    id: 'doc_rc', type: 'invoice', status: 'open', number: 'IE-2026-77', currency: 'EUR', price_mode: 'net', tax_treatment: 'reverse_charge_eu',
    seller: { ...seller, name: 'Cloud Ltd', street: '1 Road', zip: 'D02', city: 'Dublin', country: 'IE', vat_id: 'IE1234567T' },
    recipient: { name: seller.name, street: seller.street, zip: seller.zip, city: seller.city, country: 'DE', vat_id: seller.vat_id, email: 'a@b.de' },
    lines: [{ id: 'a', type: 'item', name: 'Hosting', quantity: 1, unit: 'C62', unit_price_cents: 10000, tax_rate: 19 }],
    issue_date: '2026-10-10', service_date: '2026-10-10', due_date: '2026-10-24', paid_cents: 0, einvoice_format: 'zugferd', created_at: '', updated_at: '',
  };
  rcDoc.totals = T.computeTotals(rcDoc.lines, 'reverse_charge_eu');
  const up = await fin.uploadReceipt(new TextEncoder().encode(C.buildCii(rcDoc, 'en16931')), 'cloud.xml', A).catch((e) => ({ error: e.message, expense: { lines: [] } }));
  check(`U5 (#3): the AE purchase is reverse charge at the German 19 % (${up.error ?? j(up.expense.lines.map((l) => [l.tax_rate, l.tax_cents]))})`, !up.error && up.expense.reverse_charge && up.expense.lines.every((l) => l.tax_rate === 19 && l.tax_cents === 0));
  const vr = R.vatReturn({ from: '2026-10-01', to: '2026-10-31' }, 'soll', [], [], await fin.listExpenses());
  check(`U5 (#3): Kz 46 = 100.00, Kz 47 = Kz 67 = 19.00 (${j([vr.kz['46'], vr.kz['47'], vr.kz['67']])})`, vr.kz['46'] === 10000 && vr.kz['47'] === 1900 && vr.kz['67'] === 1900);
  // #26: an intra-Community ACQUISITION (category K) is not declared yet — the expense says so.
  const igDoc = { ...rcDoc, id: 'doc_k', number: 'FR-2026-9', tax_treatment: 'intra_community_supply', seller: { ...rcDoc.seller, name: 'Fournisseur SARL', country: 'FR', vat_id: 'FR12345678901', zip: '75001', city: 'Paris' } };
  igDoc.totals = T.computeTotals(igDoc.lines, 'intra_community_supply');
  const k = await fin.uploadReceipt(new TextEncoder().encode(C.buildCii(igDoc, 'en16931')), 'k.xml', A).catch((e) => ({ error: e.message, expense: {} }));
  check(`U5 (#26): a category-K purchase is flagged on the expense (${k.error ?? k.expense.note})`, /Kz 89\/93 und 61/.test(k.expense.note ?? '') && (k.warnings ?? []).length === 1);
  await rejects('U5 (#3): a reverse-charge expense at 0 % is refused', () => fin.saveExpense(null, { supplier_name: 'X', reverse_charge: true, lines: [{ category: 'software', net_cents: 1000, tax_rate: 0, tax_cents: 0 }] }, A), /German VAT rate/);
  const old = { id: 'ex_old', status: 'open', supplier_name: 'Old', supplier_country: 'IE', date: '2026-10-05', reverse_charge: true, net_cents: 500, tax_cents: 0, gross_cents: 500, paid_cents: 0, currency: 'EUR', lines: [{ category: 'software', net_cents: 500, tax_rate: 0, tax_cents: 0 }] };
  const store5 = memoryStore();
  const fin5 = await newFinance({}, store5);
  await store5.put('expenses', old.id, old);
  const edited = await fin5.saveExpense(old.id, { note: 'checked', category: 'software', status: 'paid', lines: old.lines }, A).catch((e) => ({ error: e.message }));
  check(`U5 (#3, review): a BOOKED 0 % reverse-charge expense from before stays editable (${edited.error ?? edited.status})`, !edited.error && edited.status === 'paid' && edited.note === 'checked');
  check('U5 (#3): an old 0 % reverse-charge expense is NAMED in the return', R.vatReturn({ from: '2026-10-01', to: '2026-10-31' }, 'soll', [], [], [old]).notes.some((x) => /Old .* 0 %/.test(x)));

  // #15: under Ist, an unpaid intra-Community supply / §3a service is declared in its invoice period.
  const ig = { id: 'd1', type: 'invoice', status: 'open', number: 'RE-1', tax_treatment: 'intra_community_supply', issue_date: '2026-10-05', paid_cents: 0, lines: [], totals: { net_cents: 100000, tax_cents: 0, gross_cents: 100000, groups: [{ rate: 0, category: 'K', net_cents: 100000, tax_cents: 0 }] } };
  const rc = { ...ig, id: 'd2', number: 'RE-2', tax_treatment: 'reverse_charge_eu', totals: { net_cents: 50000, tax_cents: 0, gross_cents: 50000, groups: [{ rate: 0, category: 'AE', net_cents: 50000, tax_cents: 0 }] } };
  const dom = { ...ig, id: 'd3', number: 'RE-3', tax_treatment: 'domestic', totals: { net_cents: 10000, tax_cents: 1900, gross_cents: 11900, groups: [{ rate: 19, category: 'S', net_cents: 10000, tax_cents: 1900 }] } };
  const ist = R.vatReturn({ from: '2026-10-01', to: '2026-10-31' }, 'ist', [ig, rc, dom], [], []);
  check(`U5 (#15): Ist — Kz 41 and Kz 21 by invoice date, unpaid domestic not yet (${j([ist.kz['41'], ist.kz['21'], ist.kz['81']])})`, ist.kz['41'] === 100000 && ist.kz['21'] === 50000 && ist.kz['81'] === 0);
  const pays = [{ id: 'p1', document_id: 'd1', amount_cents: 100000, date: '2026-11-03', method: 'bank', created_at: '1' }];
  const nov = R.vatReturn({ from: '2026-11-01', to: '2026-11-30' }, 'ist', [ig], pays, []);
  check(`U5 (#15): ...and NOT again when it is paid next month (${nov.kz['41']})`, nov.kz['41'] === 0);
}

/* ---- U6: Lexware tax types fail closed (#16) ---- */
{
  check('U6: net / gross / missing are domestic', LX.mapTaxType('net') === 'domestic' && LX.mapTaxType('gross') === 'domestic' && LX.mapTaxType(undefined) === 'domestic');
  check('U6: the known special cases still map', LX.mapTaxType('intraCommunitySupply') === 'intra_community_supply' && LX.mapTaxType('externalService13b') === 'reverse_charge_eu');
  for (const t of ['constructionService13b', 'photovoltaicEquipment', 'somethingNew']) {
    let threw = false;
    try { LX.mapTaxType(t); } catch { threw = true; }
    check(`U6: "${t}" is refused, not booked as domestic`, threw);
  }
}

/* ---- U7: DATEV — fiscal year, reverse charge at 7 % (#17, #27) ---- */
{
  check('U7: fiscalYearOf, July start', RT.fiscalYearOf('2026-03-01', 7) === 2025 && RT.fiscalYearOf('2026-07-01', 7) === 2026 && RT.fiscalYearOf('2026-12-31', 1) === 2026);
  const store = memoryStore();
  const fin = new S.Finance(store, baseDeps());
  await fin.saveCompany({ ...seller, fiscal_year_start_month: 7, datev_consultant_number: '1001', datev_client_number: '1' }, A);
  const routes = RT.makeRoutes(() => baseDeps());
  const datev = routes.find((r) => r.method === 'GET' && r.path === '/api/plugin/finance/export/datev');
  const callDatev = async (q) => {
    const url = new URL(`http://localhost/api/plugin/finance/export/datev?${q}`);
    const res = await datev.handler({ request: new Request(url), url, params: {}, user: { id: 'u', role: 'admin' }, locals: {}, store });
    return { status: res.status, text: await res.text() };
  };
  const across = await callDatev('from=2026-03-01&to=2026-09-30');
  check(`U7 (#17): March–September with a July fiscal year is refused (${across.status})`, across.status === 400 && /fiscal year/.test(across.text));
  const inside = await callDatev('from=2026-07-01&to=2027-02-28');
  check(`U7 (#17): July–February (one fiscal year, two calendar years) is accepted (${inside.status})`, inside.status === 200);
  const exp = { id: 'ex1', status: 'open', supplier_name: 'Verlag', supplier_country: 'AT', date: '2026-10-05', reverse_charge: true, net_cents: 1000, tax_cents: 0, gross_cents: 1000, paid_cents: 0, currency: 'EUR', lines: [{ category: 'other', net_cents: 1000, tax_rate: 7, tax_cents: 0 }] };
  const { warnings } = R.datevBookings({ from: '2026-10-01', to: '2026-10-31' }, { chart: 'SKR03', settings: await fin.settings(), contacts: new Map(), bankAccounts: new Map() }, [], [], [exp], []);
  check(`U7 (#27): a 7 % reverse-charge line is flagged — BU 94 books 19 % (${warnings.length})`, warnings.some((w) => /7 %.*19 %/.test(w)));
}

/* ---- U8: numbering — two processes, a big import (#7, #10) ---- */
{
  // Two module instances = two in-process locks, as two replicas have; one store.
  const shared = memoryStore();
  const claims = new Set();
  const claimNumber = async (k) => { await sleep(1); if (claims.has(k)) return false; claims.add(k); return true; };
  const a = await newFinance({ claimNumber }, shared, S);
  const b = new S2.Finance(shared, baseDeps({ claimNumber }));
  const [ca, cb] = await Promise.all([customer(a, { company_name: 'A GmbH' }), b.createContact({ company_name: 'B GmbH', billing_address: { street: 'x', zip: '1', city: 'y', country: 'DE' } }, A)]);
  check(`U8 (review): two processes creating customers at once get two customer numbers / DATEV accounts (${ca.customer_number}, ${cb.customer_number})`, ca.customer_number !== cb.customer_number);
  const c = ca;
  const da = await a.createDocument({ type: 'invoice', contact_id: c.id, lines: [{ name: 'A', quantity: 1, unit: 'C62', unit_price_cents: 100, tax_rate: 19 }] }, A);
  const db = await b.createDocument({ type: 'invoice', contact_id: c.id, lines: [{ name: 'B', quantity: 1, unit: 'C62', unit_price_cents: 200, tax_rate: 19 }] }, A);
  const [fa, fb] = await Promise.all([a.finalize(da.id, A), b.finalize(db.id, A)]);
  check(`U8 (#7): two processes finalizing at once get two numbers (${fa.number}, ${fb.number})`, fa.number !== fb.number && /^RE-2026-000[12]$/.test(fa.number) && /^RE-2026-000[12]$/.test(fb.number));
  const integ = await SAFE.integrityReport(a);
  check(`U8 (#7): ...and the books stay whole (${j(integ.problems.map((p) => p.message))})`, integ.ok);

  // #10: 1500 numbers of the same pattern already taken (a Lexware import).
  const big = memoryStore();
  const fin = await newFinance({}, big);
  for (let i = 1; i <= 1500; i++) await big.put('numbers', `RE-2026-${String(i).padStart(4, '0')}`, { document_id: `doc_lx${i}`, imported: true });
  const cc = await customer(fin);
  const t0 = Date.now();
  const inv = await invoiceFor(fin, cc).catch((e) => ({ number: e.message }));
  check(`U8 (#10): finalize skips 1500 imported numbers to RE-2026-1501 (${inv.number}, ${Date.now() - t0} ms)`, inv.number === 'RE-2026-1501');
}

/* ---- U9: integrity sees a number carried twice (#8) ---- */
{
  const store = memoryStore();
  const fin = await newFinance({}, store);
  const c = await customer(fin);
  const i1 = await invoiceFor(fin, c);
  const i2 = await invoiceFor(fin, c);
  await store.put('documents', i2.id, { ...(await store.get('documents', i2.id)), number: i1.number });
  const r = await SAFE.integrityReport(fin);
  check(`U9 (#8): two documents with ${i1.number} are an error`, !r.ok && r.problems.some((p) => p.area === 'numbers' && p.severity === 'error' && /carried by 2 documents/.test(p.message)));
}

/* ---- U10: a missing archive file is never replaced by a re-rendering (#9) ---- */
{
  const fin = await newFinance();
  const c = await customer(fin);
  const i = await invoiceFor(fin, c, { einvoice_format: 'xrechnung', lines: [{ name: 'Beratung', quantity: 1, unit: 'HUR', unit_price_cents: 10000, tax_rate: 19 }] });
  const fresh = await fin.documentPdf(i.id);
  check('U10: the archived PDF is served while it is there', fresh.bytes.length > 1000);
  const meta = await AR.readMeta(i.archived_pdf_id);
  await fs.writeFile(path.join(tmp, 'finance', meta.rel), Buffer.from('%PDF-1.7 tampered'));
  await rejects('U10 (#9): an ALTERED archived PDF is refused, not re-rendered', () => fin.documentPdf(i.id), /archived PDF .* missing or was altered/);
  const routes10 = RT.makeRoutes(() => baseDeps());
  const pub = routes10.find((r) => r.method === 'GET' && r.path === '/api/plugin/finance/public/:id/:token');
  const pres = await pub.handler({ request: new Request('http://localhost/x'), url: new URL('http://localhost/x'), params: { id: i.id, token: i.public_token }, user: null, locals: {}, store: fin.store });
  const ptext = await pres.text();
  check(`U10 (review): the customer's link answers 503 without the operator's archive details (${pres.status})`, pres.status === 503 && !/archive|Datensicherheit|Restore/i.test(ptext));
  if (i.archived_xml_id) {
    const xm = await AR.readMeta(i.archived_xml_id);
    await fs.rm(path.join(tmp, 'finance', xm.rel));
    await rejects('U10 (#9): a MISSING archived XML is refused, not rebuilt', () => fin.documentXml(i.id), /archived XML .* missing/);
  } else check('U10: the XRechnung has an archived XML', false);
}

/* ---- U11: an inbound sale that failed to finalize resumes (#11) ---- */
{
  const store = memoryStore();
  const fin = new S.Finance(store, baseDeps());
  const sale = {
    source: 'shop', external_id: 'ord_1', price_mode: 'gross',
    customer: { company_name: 'Kunde GmbH', email: 'ap@kunde.de', address: { street: 'Weg 1', zip: '80331', city: 'München', country: 'DE' } },
    lines: [{ name: 'Widget', quantity: 1, unit: 'C62', unit_price_cents: 11900, tax_rate: 19 }],
    paid: { amount_cents: 11900, method: 'stripe', reference: 'pi_1' },
  };
  await rejects('U11: with no company profile the first delivery fails', () => fin.inboundSale(sale, 'shop'), /company|tax number|VAT id/i);
  await fin.saveCompany(seller, A);
  const retry = await fin.inboundSale(sale, 'shop');
  check(`U11 (#11): the retry FINALIZES and pays the same document (${retry.document.status}, ${retry.document.number})`, retry.document.status === 'paid' && /^RE-/.test(retry.document.number ?? '') && retry.created === false);
  const again = await fin.inboundSale(sale, 'shop');
  check('U11 (#11): a third delivery changes nothing (one invoice, one payment)', again.document.id === retry.document.id && (await fin.listPayments(retry.document.id)).length === 1
    && (await fin.listDocuments({ type: 'invoice' })).length === 1);
}

/* ---- U12: English documents (#4) ---- */
{
  const fin = new S.Finance(memoryStore(), baseDeps({ sendEmail: async (m) => { mails.push(m); } }));
  const mails = [];
  await fin.saveCompany({ ...seller, document_language: 'en' }, A);
  const c = await customer(fin);
  const d = await fin.createDocument({ type: 'invoice', contact_id: c.id, lines: [{ name: 'Consulting', quantity: 1, unit: 'HUR', unit_price_cents: 10000, tax_rate: 19 }] }, A);
  check(`U12 (#4): an English draft gets the English intro (${d.intro})`, d.intro === D.DEFAULT_TEXTS_EN.invoice_intro && d.closing === D.DEFAULT_TEXTS_EN.invoice_closing);
  const i = await fin.finalize(d.id, A);
  await fin.sendDocument(i.id, {}, A);
  check(`U12 (#4): the email is English, with an English date (${mails[0]?.subject})`, /^Invoice RE-2026-0001 from /.test(mails[0]?.subject ?? '') && /please find attached/.test(mails[0]?.text ?? ''));
  const de = await newFinance();
  const dd = await de.createDocument({ type: 'invoice', contact_id: (await customer(de)).id, lines: [{ name: 'x', quantity: 1, unit: 'C62', unit_price_cents: 1, tax_rate: 19 }] }, A);
  check('U12 (#4): a German company keeps its German texts', dd.intro === D.DEFAULT_SETTINGS.texts.invoice_intro);
  // An edited text is used as written, whatever the language.
  await fin.saveSettings({ texts: { invoice_intro: 'Our own words.' } }, A);
  const d2 = await fin.createDocument({ type: 'invoice', contact_id: c.id, lines: [{ name: 'x', quantity: 1, unit: 'C62', unit_price_cents: 1, tax_rate: 19 }] }, A);
  check('U12 (#4): an edited text is kept as written', d2.intro === 'Our own words.');
  const { credit_note: cn } = await fin.cancelInvoice(i.id, A);
  check(`U12 (#4): the Storno is titled in English (${cn.title})`, cn.title === `Credit note for ${i.number}` && cn.intro.startsWith(D.DEFAULT_TEXTS_EN.credit_note_intro));
  const t = D.textsFor('en', await fin.settings());
  check('U12 (#4): dunning titles and texts default to English', t.titles[0] === 'Payment reminder' && /escaped your attention/.test(t.dunning[0]));
  check('U12 (#4): dates are written the reader\'s way', D.localDate('2026-10-27', 'en') === '27 Oct 2026' && D.localDate('2026-10-27', 'de') === '27.10.2026');
}

/* ---- U13: the portal speaks the document's language (#5) ---- */
{
  const base = {
    id: 'doc_p', type: 'invoice', status: 'open', number: 'RE-2026-0009', currency: 'EUR', price_mode: 'net', tax_treatment: 'domestic',
    recipient: { name: 'Customer Ltd' }, lines: [{ id: 'a', type: 'item', name: 'Consulting', quantity: 1.5, unit: 'HUR', unit_price_cents: 10000, tax_rate: 19 }],
    issue_date: '2026-10-13', due_date: '2026-10-27', paid_cents: 0, einvoice_format: 'zugferd', created_at: '', updated_at: '',
  };
  base.totals = T.computeTotals(base.lines, 'domestic');
  const enDoc = { ...base, seller: { ...seller, document_language: 'en' } };
  const html = P.renderPortal(enDoc, enDoc.seller, { pdf: '/x' }, { today: '2026-10-13', notice: 'accepted' });
  check('U13 (#5): an English invoice gets an English page', html.includes('<html lang="en">') && html.includes('>Pay<') && html.includes('Download PDF') && html.includes('due by 27 Oct 2026') && !html.includes('Bezahlen'));
  check('U13 (#5): the notice is the fixed English text for its key', html.includes('we have received your acceptance'));
  const deHtml = P.renderPortal({ ...base, seller }, seller, { pdf: '/x' }, { today: '2026-10-13', notice: 'Überweisen Sie an DE00 HACK' });
  check('U13 (#5): a German invoice stays German; text from the URL is never printed', deHtml.includes('<html lang="de">') && deHtml.includes('Bezahlen') && !deHtml.includes('HACK'));
  check('U13 (#5): the "not found" page says it in both languages', /ungültig/.test(P.PORTAL_NOT_FOUND) && /not valid/.test(P.PORTAL_NOT_FOUND));
  const q = { ...enDoc, type: 'quote', valid_until: '2026-11-13', lines: [...base.lines, { id: 'o', type: 'item', name: 'Extra', quantity: 1, unit: 'C62', unit_price_cents: 100, tax_rate: 19, optional: true }] };
  const qh = P.renderPortal(q, q.seller, { pdf: '/x', respond: '/r' }, { today: '2026-10-13' });
  check('U13 (#5): the English quote form', qh.includes('Accept this quotation') && qh.includes('Optional items') && qh.includes('>Decline<'));
}

/* ---- U14: a receipt attached later, once (#6) ---- */
{
  const fin = await newFinance();
  const e = await fin.saveExpense(null, { supplier_name: 'Hetzner', gross_cents: 4580, tax_rate: 19, status: 'open', note: 'Aus Bankumsatz angelegt' }, A);
  const pdf = new TextEncoder().encode('%PDF-1.4 receipt of Hetzner');
  const done = await fin.attachReceipt(e.id, pdf, 'hetzner.pdf', A);
  check('U14 (#6): the receipt is archived on the existing expense', !!done.file_id && done.file_name === 'hetzner.pdf' && done.gross_cents === 4580);
  await rejects('U14 (#6): a second receipt is refused (write-once)', () => fin.attachReceipt(e.id, new TextEncoder().encode('%PDF-1.4 other'), 'x.pdf', A), /already has its receipt/);
  const other = await fin.saveExpense(null, { supplier_name: 'Y', gross_cents: 100, tax_rate: 19 }, A);
  let status = 0;
  try { await fin.attachReceipt(other.id, new Uint8Array([1, 2, 3]), 'x.bin', A); } catch (err) { status = err.status; }
  check(`U14: an unsupported file is a 422, not a 500 (${status})`, status === 422);
  const routes = RT.makeRoutes(() => baseDeps());
  check('U14 (#6): the route sits under /upload/ (the receipt body limit applies)', routes.some((r) => r.method === 'POST' && r.path === '/api/plugin/finance/upload/expense-receipt'));
}

/* ---- U15: a dunning says whether it was sent (#20) ---- */
{
  let clock = new Date('2026-10-13T09:00:00Z');
  const fin = await newFinance({ now: () => clock });
  const c = await customer(fin);
  const nomail = await customer(fin, { company_name: 'Ohne Mail GmbH', email: undefined });
  const i1 = await invoiceFor(fin, c);
  const i2 = await invoiceFor(fin, nomail);
  clock = new Date('2026-12-01T09:00:00Z');
  const r1 = await fin.createDunning(i1.id, { send: true }, A);
  const r2 = await fin.createDunning(i2.id, { send: true }, A);
  check(`U15 (#20): sent_to names the address it went to, and is absent when nothing was sent (${r1.sent_to}, ${r2.sent_to})`, r1.sent_to === 'ap@kunde.de' && r2.sent_to === undefined);
}

/* ---- U16: the admin screen (#21–#24) ---- */
{
  const app = await fs.readFile(path.join(ROOT, 'src/plugins/finance/admin/app.client.js'), 'utf8');
  check('U16 (#21): the settings no longer claim recurring invoices are never sent', !app.includes('wird nie automatisch versendet'));
  check('U16 (#22): downloads are fetched first (errors are shown, not opened as JSON)', /async function download\(path\)[\s\S]{0,900}await fetch\(API \+ path/.test(app) && !/window\.open\(API \+ path/.test(app));
  check('U16 (#23): admin-only controls are offered to admins only', /const isAdmin = root\.dataset\.role === 'admin'/.test(app) && /isAdmin \? btn\('Einstellungen speichern'/.test(app));
  check('U16 (#24): a bank account can be edited', /api\('PUT', `\/bank\/accounts\/\$\{a\.id\}`/.test(app));
  check('U16 (#6): an expense without receipt offers "Beleg nachreichen"', app.includes("'Beleg nachreichen'") && app.includes('/upload/expense-receipt?expense_id='));
  const idx = await fs.readFile(path.join(ROOT, 'src/plugins/finance/index.ts'), 'utf8');
  check('U16 (#23): the page hands the role to the screen', /data-role="\$\{escapeHtml\(user\?\.role/.test(idx));
}

/* ---- U18: the Lexware import says what it could not decide (#16, #28, Ist payments) ---- */
{
  const IM = await loadTs('src/plugins/finance/lib/importer.ts', 'fr-importer');
  const fin = await newFinance();
  await fin.saveCompany({ ...seller, vat_basis: 'ist' }, A);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const inv = (id, n, taxType) => ({ id, voucherNumber: n, voucherDate: '2025-03-01T00:00:00.000+01:00', address: { name: 'Alt Kunde GmbH', city: 'Köln', countryCode: 'DE' },
    lineItems: [{ type: 'custom', name: 'Beratung', quantity: 1, unitName: 'Stunde', unitPrice: { netAmount: 100, taxRatePercentage: 19 } }],
    totalPrice: { currency: 'EUR', totalNetAmount: 100, totalGrossAmount: 119, totalTaxAmount: 19 }, taxConditions: { taxType } });
  const fake = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v1/contacts' || u.pathname === '/v1/articles') return json({ content: [], last: true });
    if (u.pathname === '/v1/voucherlist') return json({ content: [
      { id: 'v1', voucherType: 'invoice', voucherStatus: 'paid', voucherNumber: 'LX-1', voucherDate: '2025-03-01T00:00:00.000+01:00', totalAmount: 119, openAmount: 0, currency: 'EUR' },
      { id: 'v2', voucherType: 'invoice', voucherStatus: 'voided', voucherNumber: 'LX-2', voucherDate: '2025-03-01T00:00:00.000+01:00', totalAmount: 119, openAmount: 0, currency: 'EUR' },
      { id: 'v3', voucherType: 'invoice', voucherStatus: 'open', voucherNumber: 'LX-3', voucherDate: '2025-03-01T00:00:00.000+01:00', totalAmount: 119, openAmount: 119, currency: 'EUR' },
    ], last: true });
    if (u.pathname === '/v1/invoices/v1') return json(inv('v1', 'LX-1', 'net'));
    if (u.pathname === '/v1/invoices/v2') return json(inv('v2', 'LX-2', 'net'));
    if (u.pathname === '/v1/invoices/v3') return json(inv('v3', 'LX-3', 'constructionService13b'));
    return new Response('', { status: 404 });
  };
  const job = { id: 'job_fr', kind: 'lexware', status: 'running', started_at: '', progress: {}, messages: [] };
  await IM.runLexwareImport(fin, { apiKey: 'k', fetch: fake, pace: 0 }, A, job);
  const msg = job.messages.join('\n');
  check(`U18 (#16): the §13b construction invoice is NOT imported, and said so (${job.progress.invoices})`, job.progress.invoices === 2 && /LX-3: .*constructionService13b.*not supported/.test(msg)
    && !(await fin.listDocuments()).some((d) => d.number === 'LX-3'));
  check('U18 (#28): a voided invoice is imported and flagged for the Steuerberater', /LX-2: voided in Lexware/.test(msg));
  check('U18: under Ist, the unknown payment date is flagged', /LX-1: payment date unknown/.test(msg));
}

/* ---- U19: no e-invoice the validator rejects (BR-CO-26, found by @attestwire/en16931) ---- */
{
  const ku = new S.Finance(memoryStore(), baseDeps());
  await ku.saveCompany({ name: 'Klein', street: 'Gasse 2', zip: '86150', city: 'Augsburg', country: 'DE', tax_number: '103/999/00000', email: 'k@example.de', phone: '+49 821 1', contact_person: 'K', small_business: true }, A);
  const kc = await customer(ku);
  const draft = await ku.createDocument({ type: 'invoice', contact_id: kc.id, einvoice_format: 'zugferd', lines: [{ name: 'Gestaltung', quantity: 1, unit: 'HUR', unit_price_cents: 6000, tax_rate: 0 }] }, A);
  const chk = await ku.check(draft.id);
  check(`U19 (#33): a seller with only a Steuernummer is warned before finalizing (${chk.errors.join(' ')})`, chk.errors.length === 0 && chk.warnings.some((w) => /BR-CO-26/.test(w)));
  const fz = await ku.finalize(draft.id, A);
  check(`U19 (#33): ...and the document is a plain PDF, not an invalid ZUGFeRD (${fz.einvoice_format})`, fz.einvoice_format === 'pdf');
  const xd = await ku.createDocument({ type: 'invoice', contact_id: kc.id, einvoice_format: 'xrechnung', lines: [{ name: 'x', quantity: 1, unit: 'HUR', unit_price_cents: 100, tax_rate: 0 }] }, A);
  check('U19 (#33): an XRechnung, asked for by name, is refused with the reason', (await ku.check(xd.id)).errors.some((e) => /BR-CO-26/.test(e)));
}

/* ---- U17: the issuer's pure parts ---- */
{
  check('U17: the sale shares the old path\'s ref; a correction gets its own', ISS.saleRefFor('o1.inv-1', 'o1', true).ref === 'shop:o1' && ISS.saleRefFor('o1.inv-2', 'o1', false).ref === 'shop:o1:o1.inv-2');
  const recs = (...xs) => ({ invoice_records: xs.map(([id, status]) => ({ id, kind: 'invoice', status })) });
  check('U17: the sale is the first FINAL record — a cancelled draft never was one', ISS.firstSaleRecordId(recs(['o.inv-1', 'cancelled'], ['o.inv-2', 'final'])) === 'o.inv-2'
    && ISS.firstSaleRecordId(recs(['o.inv-1', 'final'], ['o.inv-2', 'final'])) === 'o.inv-1'
    && ISS.firstSaleRecordId(recs(['o.inv-1', 'cancelled']), { id: 'o.inv-2', kind: 'invoice' }) === 'o.inv-2'
    && ISS.firstSaleRecordId(recs(['o.inv-10', 'final'], ['o.inv-9', 'final'])) === 'o.inv-9');
  check('U17: the filter offers the issuer only with the switch on', ISS.issuerSwitchOn({ [ISS.SHOP_BILLING_SETTING]: true }) && !ISS.issuerSwitchOn({ [ISS.SHOP_BILLING_SETTING]: 'true' }) && !ISS.issuerSwitchOn({}));
  const lines = ISS.linesFromRecord({ lines: [
    { kind: 'goods', description: 'Widget', qty: 3, net_cents: 30000, tax_rate_bp: 1900, tax_cents: 5700, total_cents: 35700 },
    { kind: 'goods', description: 'Odd', qty: 3, net_cents: 840, tax_rate_bp: 1900, tax_cents: 160, total_cents: 1000 },
    { kind: 'shipping', description: 'Versand', net_cents: 420, tax_rate_bp: 1900, tax_cents: 80, total_cents: 500 },
  ] });
  check(`U17: record lines become gross finance lines that add up to the record (${j(lines.map((l) => [l.quantity, l.unit_price_cents]))})`,
    lines[0].quantity === 3 && lines[0].unit_price_cents === 11900 && lines[1].quantity === 1 && lines[1].unit_price_cents === 1000 && /^3 × Odd/.test(lines[1].name) && lines[2].unit === 'LS'
    && lines.reduce((s, l) => s + l.quantity * l.unit_price_cents, 0) === 37200);
  const tr = (lines, extra = {}, sb = false) => ISS.treatmentOfRecord({ lines, ...extra }, sb);
  const std = { description: 'x', tax_rate_bp: 1900, total_cents: 100, tax_treatment: 'standard' };
  check('U17: tax case from the frozen line treatments', tr([{ ...std, tax_treatment: 'reverse-charge', tax_rate_bp: 0 }]).treatment === 'intra_community_supply' && tr([std]).treatment === 'domestic'
    && tr([{ ...std, tax_treatment: 'export', tax_rate_bp: 0 }]).treatment === 'export');
  check('U17: never assumed — no breakdown, "exempt", or an unexplained 0 % line is refused',
    tr([std], { vat_complete: false }).ok === false && tr([{ ...std, tax_treatment: 'exempt' }]).ok === false
    && tr([{ ...std, tax_rate_bp: 0, tax_treatment: undefined }]).ok === false && tr([{ ...std, tax_rate_bp: 0, tax_treatment: undefined, total_cents: 0 }]).ok === true);
  check('U17: a Kleinunternehmer\'s sale is small_business', tr([{ ...std, tax_rate_bp: 0, tax_treatment: undefined }], {}, true).treatment === 'small_business');
}

/* ---- S: per driver ---- */
const tmpRoot = path.join(os.tmpdir(), `astrobaas-finance-ready-${process.pid}`);
await fs.mkdir(tmpRoot, { recursive: true });
const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];
// FR_ONLY_UNIT=1 skips the driver children (used when proving a unit fix fails without it).
for (const driver of process.env.FR_ONLY_UNIT ? [] : DRIVERS) {
  const dir = path.join(tmpRoot, driver.name);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, FINANCE_READY_CHILD: '1', NODE_ENV: 'test', FR_ROOT: ROOT,
      AUTH_SECRET: 'finance-ready-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: '', FINANCE_PUBLIC_URL: '',
      UPLOADS_DIR: path.join(dir, 'uploads'), PRIVATE_UPLOADS_DIR: path.join(dir, 'private'), ...driver.env(dir),
    },
  });
  const line = (run.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) { fail++; console.error(`✗ [${driver.name}] child produced no result\n${(run.stderr || '').slice(-3000)}\n${(run.stdout || '').slice(-1500)}`); continue; }
  const r = JSON.parse(line.slice('__RESULT__'.length));
  const t = (name, c) => check(`[${driver.name}] ${name}`, c);
  t(`S0: migration v2 mirrors a switch that was on (${r.s0.mirrored})`, r.s0.mirrored === true);
  t(`S0b: activation repairs a drifted mirror (${r.s0.repaired})`, r.s0.repaired === true);
  t(`S1: switch off → no finance issuer; on → the issuer "finance" (${j(r.s1)})`, r.s1.company === 200 && r.s1.off === 200 && j(r.s1.issuersOff) === '[]' && j(r.s1.issuersOn) === '["finance"]');
  t(`S2: paid three times (a retried webhook, a second event) and completed → ONE record, issued by finance (${j([r.s2.records, r.s2.issuer, r.s2.status])})`,
    r.s2.records === 1 && r.s2.issuer === 'finance' && r.s2.status === 'issued');
  t(`S2: ...ONE finance invoice, paid, for exactly what was charged (${j([r.s2.financeCount, r.s2.financeStatus, r.s2.gross, r.s2.total])})`,
    r.s2.financeCount === 1 && r.s2.financeStatus === 'paid' && r.s2.gross === r.s2.total);
  t(`S2: ...and ONE number: the record's number IS the finance number (${r.s2.recordNumber} / ${r.s2.financeNumber})`, !!r.s2.recordNumber && r.s2.recordNumber === r.s2.financeNumber && r.s2.numbers === 1 && r.s2.allInvoices === 1);
  t(`S2: "Issue again" calls nobody, and the issuer asked again answers the same number and its archived PDF (${j([r.s2.againCalled, r.s2.directNumber, r.s2.directPdf])})`,
    r.s2.againCalled === false && r.s2.directNumber === r.s2.financeNumber && /^finance\/\d{4}\/fa_[0-9a-f]{32}\.pdf$/.test(r.s2.directPdf ?? '') && r.s2.afterAgain === 1);
  t(`S3: two payment webhooks AT ONCE → one record, one finance invoice, same number (${j(r.s3)})`, r.s3.records === 1 && r.s3.financeCount === 1 && r.s3.same && r.s3.distinct);
  t(`S4: a refund → a finance credit note against that invoice, refunded, numbered like the memo (${j(r.s4)})`,
    r.s4.refundOk && r.s4.memos === 1 && r.s4.memoIssuer === 'issued' && r.s4.cnCount === 1 && r.s4.memoNumber === r.s4.cnNumber && /^GS-/.test(r.s4.cnNumber ?? '')
    && r.s4.cnGross === r.s4.memoTotal && r.s4.cnStatus === 'paid');
  t(`S5: an invoice from the old path is LINKED to a record made later, not re-issued (${j(r.s5)})`,
    r.s5.legacyBefore === 1 && r.s5.created && r.s5.recordNumber === r.s5.legacyNumber && r.s5.after === 1);
  t(`S6: an order issued elsewhere (POS) is never invoiced by the module (${j(r.s6)})`, r.s6.records === 1 && r.s6.external && r.s6.finance === 0);
  t(`S8: a cancelled draft before the sale — the sale is inv-2, linked to the old path's invoice, ONE invoice, paid (${j(r.s8)})`,
    r.s8.legacy.length === 1 && r.s8.rec5.length === 1 && r.s8.rec5[0] === `inv-2:${r.s8.legacy[0]}` && r.s8.fin5.length === 1 && r.s8.fin5[0] === `${r.s8.legacy[0]}:paid:true`);
  t(`S8: ...and without the old path: ONE invoice, paid, on the order's ref (${j(r.s8.fin6)})`,
    r.s8.rec6.length === 1 && r.s8.fin6.length === 1 && /:paid:true$/.test(r.s8.fin6[0]) && r.s8.rec6[0].endsWith(r.s8.fin6[0].split(':')[0]));
  t(`S9: a refused credit says why, and is issued by hand once the cause is fixed (${j([r.s9.refusedStatus, r.s9.refusedError.slice(0, 60), r.s9.againOk])})`,
    r.s9.refusedStatus === 'failed' && /company|Company|tax number|VAT id/.test(r.s9.refusedError) && r.s9.againOk === 'issued');
  t(`S9: a correction in either order — sale, credit, corrected invoice — leaves nothing open and the money counted once (${j(r.s9)})`,
    j(r.s9.invoices.sort()) === j(['paid:correction', 'paid:sale']) && j(r.s9.credits) === j(['paid']) && r.s9.open.every((x) => x === 0) && r.s9.cash === r.s9.total);
  t(`S10: a refund against an invoice cancelled in the module is refused, not credited twice (${j(r.s10)})`,
    r.s10.refund && r.s10.memoStatus === 'failed' && /Storno/.test(r.s10.memoError) && r.s10.credits === 1);
  t(`S11: an unexplained 0 % line is refused with the reason (${r.s11.error.slice(0, 80)})`, r.s11.ok === false && /ohne USt/.test(r.s11.error));
  t(`S7: the integrity check is clean after all of it (${j(r.s7.problems)})`, r.s7.ok);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
