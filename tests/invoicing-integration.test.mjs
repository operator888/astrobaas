#!/usr/bin/env node
/**
 * Core invoicing (#173) and the finance plugin as its issuer (#172), TOGETHER,
 * on all three drivers. Each driver runs in its own child process and
 * database, driven through the real writers (`placeOrder`,
 * `applyVerifiedEvent`, `refundOrder`) and core's own record PDF route.
 *
 *  F  finance active, shop billing on: one paid order — webhook retried with
 *     the same event and with a second event id — ends with exactly ONE
 *     invoice number, finance's. The core record's `number` is that number,
 *     `number_source` is `finance`, no core counter moved, and core's PDF
 *     route serves finance's ARCHIVED PDF (`pdf.private_ref`) byte for byte —
 *     never a core rendering carrying the finance number (#172's B2), and no
 *     core archive is written for the record.
 *  R  a refund: a finance credit note whose number IS the core memo's number,
 *     `number_source: 'finance'`, its PDF the credit note's archive.
 *  C  no issuer (the switch off): core numbering, gapless — invoices
 *     INV-…-00001.., the memo CM-…-00001 — and the PDF is core's archive.
 *
 * Run with:  node tests/invoicing-integration.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs } from './lib/load.mjs';

const j = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash('sha256').update(b).digest('hex');

/* ================================================================ child === */

async function child(M) {
  const { LocalDB, inv, rules } = M;
  const out = {};
  const set = (k, v) => LocalDB.updateSetting(k, v);
  const settingsMap = async () => Object.fromEntries((await LocalDB.getSettings()).map((s) => [s.key, s.value]));
  await set('tax_enabled', true);
  await set('shop_country', 'DE');
  await set('tax_prices_include_tax', true);
  await set('tax_rates', [{ class: 'standard', label: 'Standard', rate_bp: 1900 }]);
  await set('trader_legal_name', 'Test Shop GmbH');
  const product = await LocalDB.createProduct({
    status: 'active', price_cents: 11900, categories: [], images: [], on_sale: false, name: 'Widget',
    slug: `ii-widget-${process.pid}`, stock: 1000, in_stock: true, requires_shipping: false, tax_class: 'standard',
  });
  const refunds = new Map();
  M.registry.setPluginProviders([{
    id: 'ii-stub', label: 'II stub', requiredEnv: [],
    createSession: async () => ({ reference: 'x', redirectUrl: 'https://example.invalid' }),
    verifyWebhook: async () => { throw new Error('unused'); },
    refund: async (_o, amountCents, key) => {
      if (!refunds.has(key)) refunds.set(key, { refundId: `re_${refunds.size + 1}`, amountCents });
      return refunds.get(key);
    },
  }]);
  let n = 0;
  const place = async () => {
    n += 1;
    const r = await M.placeOrder({
      email: `ii${n}@example.com`, name: 'Erika Mustermann', items: [{ product_id: product.id, qty: 2 }],
      shipping_country: 'DE', shipping_postcode: '10115',
      shipping_address: { name: 'Erika Mustermann', line1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'DE' },
      payment_method: 'card',
    });
    if (!r.ok) throw new Error(`placeOrder failed: ${r.message}`);
    await LocalDB.updateOrder(r.value.id, { payment_provider: 'ii-stub', payment_reference: 'x' });
    return r.value;
  };
  const pay = (o, evt) => M.applyVerifiedEvent({
    eventId: evt, reference: o.id, outcome: 'paid', amountCents: o.total_cents, currency: o.currency, rawType: 'ii.paid',
  });
  const settle = async () => {
    await inv.whenInvoiceIssuesSettled();
    await sleep(150);
    await inv.whenInvoiceIssuesSettled();
  };
  const docsOf = async (id) => rules.invoiceDocumentsOf(await LocalDB.getOrder(id));
  const year = String(new Date().getUTCFullYear());
  const counters = async () => ({
    invYear: await LocalDB.peekSequence(`invoice_number:invoice:${year}`),
    inv: await LocalDB.peekSequence('invoice_number:invoice'),
    cmYear: await LocalDB.peekSequence(`invoice_number:credit_memo:${year}`),
    cm: await LocalDB.peekSequence('invoice_number:credit_memo'),
  });
  // Core's record PDF route, as staff and as the buyer (receipt token).
  const getPdf = async (recordId, asBuyerOf) => {
    const url = new URL(`http://localhost/api/invoice-records/${recordId}/pdf${asBuyerOf ? `?token=${M.makeReceiptToken(asBuyerOf)}` : ''}`);
    const res = await M.recordPdfRoute({
      params: { id: recordId }, url, request: new Request(url),
      locals: asBuyerOf ? {} : { user: { id: 'u1', role: 'admin', email: 'admin@example.com' } },
    });
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, type: res.headers.get('content-type'), sha: sha(body), pdf: body.subarray(0, 5).toString() === '%PDF-' };
  };
  const privateRoot = process.env.PRIVATE_UPLOADS_DIR;
  const fileSha = async (rel) => {
    try { return sha(await fs.readFile(path.join(privateRoot, rel))); } catch { return null; }
  };
  const coreArchives = async () => {
    const dir = path.join(privateRoot, 'invoices');
    const walk = async (d) => {
      let names = [];
      try { names = await fs.readdir(d, { withFileTypes: true }); } catch { return []; }
      const outN = [];
      for (const e of names) outN.push(...(e.isDirectory() ? await walk(path.join(d, e.name)) : [e.name]));
      return outN;
    };
    return walk(dir);
  };

  // The finance plugin, active, as the platform would have it.
  M.pluginManager.registerPlugin(M.financePlugin);
  M.pluginManager.activatePlugin('finance');
  await sleep(100);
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
  const fin = () => new M.Finance(store, { fontBytes: async () => new Uint8Array(await fs.readFile(path.join(process.env.II_ROOT, 'public/fonts/DejaVuSans.ttf'))) });
  await call('PUT', '/company', {
    name: 'Test Shop', legal_form: 'GmbH', street: 'Hauptstr. 9', zip: '10115', city: 'Berlin', country: 'DE', vat_id: 'DE123456789', email: 'shop@example.com',
  });
  await call('PUT', '/settings', { auto_invoice_shop_orders: true });
  const map = await settingsMap();
  out.setup = {
    issuers: inv.registeredInvoiceIssuers(map).map((i) => i.id),
    numbering: M.numbering.resolveNumbering(map).mode,
  };

  /* ---- F: finance is the issuer: one number, finance's; finance's PDF ---- */
  const o1 = await place();
  await pay(o1, `evt_${o1.id}`);
  await pay(o1, `evt_${o1.id}`);          // the provider retries the same event
  await pay(o1, `evt_${o1.id}_again`);    // and delivers it again under a new id
  await settle();
  await M.setOrderStatus(o1.id, 'completed');
  await settle();
  const recs1 = (await docsOf(o1.id)).filter((d) => d.kind === 'invoice');
  const r1 = recs1[0];
  const f1 = (await fin().listDocuments({ type: 'invoice' })).filter((d) => d.status !== 'draft' && d.external_ref === `shop:${o1.id}`);
  const finAll = (await fin().listDocuments({ type: 'invoice' })).filter((d) => d.status !== 'draft');
  const pdf1 = await getPdf(r1.id);
  const pdf1Buyer = await getPdf(r1.id, o1.id);
  out.f = {
    records: recs1.length,
    recordId: r1?.id ?? null,
    number: r1?.number ?? null,
    numberSource: r1?.number_source ?? null,
    issuerNumber: r1?.issuer?.number ?? null,
    documentNumber: rules.documentNumberOf(r1),
    financeCount: f1.length,
    financeAll: finAll.length,
    financeNumber: f1[0]?.number ?? null,
    privateRef: r1?.issuer?.pdf?.private_ref ?? null,
    coreArchive: !!r1?.archive,
    counters: await counters(),
    pdf: pdf1,
    buyer: pdf1Buyer,
    printRedirect: rules.issuerPdfRedirect(r1, null),
    printRedirectBuyer: rules.issuerPdfRedirect(r1, 'tok'),
  };
  out.f.refSha = out.f.privateRef ? await fileSha(out.f.privateRef) : null;
  out.f.coreArchiveFiles = (await coreArchives()).filter((x) => x.includes(o1.id)).length;
  out.f.coreArchiveAll = (await coreArchives()).length;

  /* ---- R: refund → finance credit note, its number on the core memo ---- */
  const refund = await M.refundOrder(o1.id, 5000, 'staff', 'http://localhost').catch((e) => ({ ok: false, message: e.message }));
  await settle();
  const memos = (await docsOf(o1.id)).filter((d) => d.kind === 'credit_memo');
  const cns = (await fin().listDocuments({ type: 'credit_note' })).filter((d) => d.refers_to_id === f1[0]?.id);
  const pdfM = memos[0] ? await getPdf(memos[0].id) : null;
  out.r = {
    refundOk: refund?.ok === true, memos: memos.length,
    number: memos[0]?.number ?? null, numberSource: memos[0]?.number_source ?? null,
    cnCount: cns.length, cnNumber: cns[0]?.number ?? null,
    privateRef: memos[0]?.issuer?.pdf?.private_ref ?? null,
    coreArchive: !!memos[0]?.archive,
    pdf: pdfM,
    counters: await counters(),
  };
  out.r.refSha = out.r.privateRef ? await fileSha(out.r.privateRef) : null;

  /* ---- C: no issuer — core numbering, gapless ---- */
  await call('PUT', '/settings', { auto_invoice_shop_orders: false });
  out.c = { issuers: inv.registeredInvoiceIssuers(await settingsMap()).map((i) => i.id) };
  const plain = [];
  for (let i = 0; i < 3; i++) plain.push(await place());
  await Promise.all(plain.map((o) => pay(o, `evt_${o.id}`)));
  await pay(plain[0], `evt_${plain[0].id}`);   // a retried webhook takes no second number
  await settle();
  const cNums = [];
  for (const o of plain) for (const d of (await docsOf(o.id)).filter((x) => x.kind === 'invoice')) cNums.push(`${d.number}|${d.number_source}`);
  await M.refundOrder(plain[1].id, 1000, 'staff', 'http://localhost');
  await settle();
  const cMemo = (await docsOf(plain[1].id)).find((d) => d.kind === 'credit_memo');
  const cInv = (await docsOf(plain[0].id)).find((d) => d.kind === 'invoice');
  const cPdf = cInv ? await getPdf(cInv.id) : null;
  out.c = {
    ...out.c, numbers: cNums.sort(), memo: `${cMemo?.number}|${cMemo?.number_source}`,
    counters: await counters(), archived: !!cInv?.archive,
    pdfMatchesArchive: !!cInv?.archive && cPdf?.sha === cInv.archive.sha256,
    printRedirect: cInv ? rules.issuerPdfRedirect(cInv, null) : 'none',
  };
  // Finance stayed at its one invoice: switching the issuer off made nothing in finance.
  out.c.financeAll = (await fin().listDocuments({ type: 'invoice' })).filter((d) => d.status !== 'draft').length;
  return out;
}

if (process.env.INVOICING_INTEGRATION_CHILD) {
  const M = await loadTs('tests/fixtures/invoicing-integration-entry.ts', 'invint');
  await M.LocalDB.init();
  const result = await child(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* =============================================================== parent === */
let pass = 0;
let fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log(`✓ ${name}`); } else { fail++; console.error(`✗ ${name}`); } };

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'astrobaas-invoicing-integration-'));
const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];
for (const driver of DRIVERS) {
  const dir = path.join(tmpRoot, driver.name);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, INVOICING_INTEGRATION_CHILD: '1', NODE_ENV: 'test', II_ROOT: ROOT,
      AUTH_SECRET: 'invoicing-integration-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: '', FINANCE_PUBLIC_URL: '',
      UPLOADS_DIR: path.join(dir, 'uploads'), PRIVATE_UPLOADS_DIR: path.join(dir, 'private'), ...driver.env(dir),
    },
  });
  const line = (run.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) { fail++; console.error(`✗ [${driver.name}] child produced no result\n${(run.stderr || '').slice(-3000)}\n${(run.stdout || '').slice(-1500)}`); continue; }
  const r = JSON.parse(line.slice('__RESULT__'.length));
  const t = (name, c) => check(`[${driver.name}] ${name}`, c);
  const zero = (c) => c.invYear === 0 && c.inv === 0 && c.cmYear === 0 && c.cm === 0;
  t(`setup: finance is the active issuer, core numbering on (${j(r.setup)})`, j(r.setup.issuers) === '["finance"]' && r.setup.numbering === 'core');
  t(`F: three payment deliveries → ONE record, ONE finance invoice (${j([r.f.records, r.f.financeCount, r.f.financeAll])})`,
    r.f.records === 1 && r.f.financeCount === 1 && r.f.financeAll === 1);
  t(`F: the record's number IS finance's, number_source 'finance' (${j([r.f.number, r.f.numberSource, r.f.financeNumber])})`,
    !!r.f.financeNumber && r.f.number === r.f.financeNumber && r.f.numberSource === 'finance'
    && r.f.issuerNumber === r.f.financeNumber && r.f.documentNumber === r.f.financeNumber);
  t(`F: core took NO number of its own (${j(r.f.counters)})`, zero(r.f.counters));
  t(`F: the record carries finance's archived PDF as private_ref (${r.f.privateRef})`,
    /^finance\/\d{4}\/fa_[0-9a-f]{32}\.pdf$/.test(r.f.privateRef ?? '') && !!r.f.refSha);
  t(`F: core's PDF route serves finance's ARCHIVED PDF byte for byte, as staff (${j([r.f.pdf.status, r.f.pdf.type])})`,
    r.f.pdf.status === 200 && r.f.pdf.pdf && r.f.pdf.sha === r.f.refSha);
  t('F: ...and to the buyer with the receipt token, the same bytes', r.f.buyer.status === 200 && r.f.buyer.sha === r.f.refSha);
  t(`F: no core rendering of the finance-numbered record exists — no core archive on the record, no file under invoices/ (${j([r.f.coreArchive, r.f.coreArchiveFiles, r.f.coreArchiveAll])})`,
    r.f.coreArchive === false && r.f.coreArchiveFiles === 0 && r.f.coreArchiveAll === 0);
  t(`F: the print view sends a finance-issued record to the PDF route, never a core layout (${j([r.f.printRedirect, r.f.printRedirectBuyer])})`,
    r.f.printRedirect === `/api/invoice-records/${encodeURIComponent(r.f.recordId)}/pdf` && r.f.printRedirectBuyer === `${r.f.printRedirect}?token=tok`);
  t(`R: a refund → ONE finance credit note; its number IS the core memo's, number_source 'finance' (${j([r.r.refundOk, r.r.memos, r.r.cnCount, r.r.number, r.r.cnNumber, r.r.numberSource])})`,
    r.r.refundOk && r.r.memos === 1 && r.r.cnCount === 1 && !!r.r.cnNumber && r.r.number === r.r.cnNumber && r.r.numberSource === 'finance');
  t(`R: the memo's PDF is the credit note's archive, no core archive, no core counter (${j([r.r.pdf?.status, r.r.coreArchive, r.r.counters])})`,
    r.r.pdf?.status === 200 && !!r.r.refSha && r.r.pdf.sha === r.r.refSha && r.r.coreArchive === false && zero(r.r.counters));
  const y = '\\d{4}';
  t(`C: no issuer → core numbers 3 orders gaplessly, a retried webhook adds none (${j(r.c.numbers)})`,
    j(r.c.issuers) === '[]' && r.c.numbers.length === 3
    && r.c.numbers.every((x, i) => new RegExp(`^INV-${y}-0000${i + 1}\\|core$`).test(x)));
  t(`C: the memo is CM-…-00001 in its own series (${r.c.memo})`, new RegExp(`^CM-${y}-00001\\|core$`).test(r.c.memo));
  t(`C: the counters agree with the highest numbers (${j(r.c.counters)})`, r.c.counters.invYear === 3 && r.c.counters.inv === 3 && r.c.counters.cmYear === 1 && r.c.counters.cm === 1);
  t(`C: core's PDF is its archive (${j([r.c.archived, r.c.pdfMatchesArchive])}), finance made nothing more (${r.c.financeAll})`,
    r.c.archived && r.c.pdfMatchesArchive && r.c.financeAll === 1);
  t(`C: a core-numbered record is rendered by the print view itself (${r.c.printRedirect})`, r.c.printRedirect === null);
}

// The print page asks the helper BEFORE it renders anything.
{
  const src = await fs.readFile(path.join(ROOT, 'src/pages/invoices/[id]/print.astro'), 'utf8');
  const at = src.indexOf('issuerPdfRedirect(doc');
  check('print.astro redirects an issuer-issued record before rendering it', at > 0 && at < src.indexOf('invoiceHeading(doc') && /if \(issuerPdf\) return new Response\(null, \{ status: 302/.test(src));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
