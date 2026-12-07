#!/usr/bin/env node
/**
 * Two coordinator decisions on core invoice numbering (2026-10-26), on all
 * three drivers, through a real boot: `LocalDB.init()` runs the migrations
 * exactly as a server start does. Each scenario is its own database; an
 * UPGRADE is a database written by one process at schema v16 and booted by a
 * second.
 *
 *  D  Numbering does NOT switch on for an existing shop on upgrade.
 *     - an upgraded shop that never used the old internal reference: numbering
 *       off, a paid order's invoice has no number;
 *     - an upgraded shop that used it: numbering continues its count;
 *     - a fresh install: numbering on, the first paid order is INV-…-00001.
 *
 *  T  The numbering YEAR follows `shop_timezone`, not UTC. With the clock at
 *     2026-12-31T22:30Z (00:30 on 1 January 2027 in Athens) and the shop in
 *     Europe/Athens, the invoice is INV-2027-00001 and its credit memo
 *     CM-2027-00001, dated 2027-01-01 and due 14 days after that day; the
 *     same instant in a UTC shop is INV-2026-00001. The day is frozen on the
 *     record (`document_date`), so a later timezone change never moves it.
 *
 * Run with:  node tests/invoicing-defaults.test.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs } from './lib/load.mjs';

const j = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PRE_INVOICING_VERSION = 16;

/* ================================================================ child === */

async function shop(M) {
  const { LocalDB, inv, rules } = M;
  const set = (k, v) => LocalDB.updateSetting(k, v);
  await set('tax_enabled', true);
  await set('shop_country', 'DE');
  await set('tax_prices_include_tax', true);
  await set('tax_rates', [{ class: 'standard', label: 'Standard', rate_bp: 1900 }]);
  await set('trader_legal_name', 'Test Shop GmbH');
  const product = await LocalDB.createProduct({
    status: 'active', price_cents: 11900, categories: [], images: [], on_sale: false, name: 'Widget',
    slug: `idf-widget-${process.pid}`, stock: 1000, in_stock: true, requires_shipping: false, tax_class: 'standard',
  });
  const refunds = new Map();
  M.registry.setPluginProviders([{
    id: 'idf-stub', label: 'IDF stub', requiredEnv: [],
    createSession: async () => ({ reference: 'x', redirectUrl: 'https://example.invalid' }),
    verifyWebhook: async () => { throw new Error('unused'); },
    refund: async (_o, amountCents, key) => {
      if (!refunds.has(key)) refunds.set(key, { refundId: `re_${refunds.size + 1}`, amountCents });
      return refunds.get(key);
    },
  }]);
  let n = 0;
  const paidOrder = async () => {
    n += 1;
    const r = await M.placeOrder({
      email: `idf${n}@example.com`, name: 'Erika Mustermann', items: [{ product_id: product.id, qty: 1 }],
      shipping_country: 'DE', shipping_postcode: '10115',
      shipping_address: { name: 'Erika Mustermann', line1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'DE' },
      payment_method: 'card',
    });
    if (!r.ok) throw new Error(`placeOrder failed: ${r.message}`);
    await LocalDB.updateOrder(r.value.id, { payment_provider: 'idf-stub', payment_reference: 'x' });
    await M.applyVerifiedEvent({
      eventId: `evt_${r.value.id}`, reference: r.value.id, outcome: 'paid', amountCents: r.value.total_cents, currency: r.value.currency, rawType: 'idf.paid',
    });
    await inv.whenInvoiceIssuesSettled();
    await sleep(100);
    await inv.whenInvoiceIssuesSettled();
    return r.value;
  };
  const docsOf = async (id) => rules.invoiceDocumentsOf(await LocalDB.getOrder(id));
  const settled = async () => { await inv.whenInvoiceIssuesSettled(); await sleep(100); await inv.whenInvoiceIssuesSettled(); };
  const describe = (d) => d ? { status: d.status, number: d.number ?? null, source: d.number_source ?? null, printed: rules.documentNumberOf(d) } : null;
  const mode = async () => (await LocalDB.getSetting('invoice_numbering'))?.value ?? null;
  return { set, paidOrder, docsOf, describe, mode, settled };
}

/** PREPARE: the database a shop on schema v16 would have, then exit. */
async function prepare(M, scenario) {
  const { LocalDB } = M;
  if (scenario === 'upgrade-ref') {
    await LocalDB.updateSetting('invoice_internal_reference_format', 'REF-{year}-{n}');
    for (let i = 0; i < 3; i++) await LocalDB.nextSequence('invoice_internal_reference');
  }
  await LocalDB.setSchemaVersion(PRE_INVOICING_VERSION);
  return { version: await LocalDB.getSchemaVersion() };
}

/** RUN: booted (init already ran the migrations); pay an order and report. */
async function run(M) {
  const s = await shop(M);
  if (process.env.INVOICING_DEFAULTS_TZ) await s.set('shop_timezone', process.env.INVOICING_DEFAULTS_TZ);
  const out = { version: await M.LocalDB.getSchemaVersion(), latest: M.LATEST_SCHEMA_VERSION, mode: await s.mode() };
  const o = await s.paidOrder();
  const invDoc = (await s.docsOf(o.id)).find((d) => d.kind === 'invoice');
  out.invoice = s.describe(invDoc);
  if (process.env.INVOICING_DEFAULTS_CLOCK) {
    out.finalisedAt = invDoc?.finalised_at ?? null;
    out.dueAt = invDoc?.due_at ?? null;
    await M.refundOrder(o.id, 1000, 'staff', 'http://localhost');
    await s.settled();
    out.memo = s.describe((await s.docsOf(o.id)).find((d) => d.kind === 'credit_memo'));
    const rows = await M.list.loadInvoiceRows({});
    out.listDate = rows.find((r) => r.id === invDoc?.id)?.date ?? null;
    out.counter2027 = await M.LocalDB.peekSequence('invoice_number:invoice:2027');
    out.documentDate = invDoc?.document_date ?? null;
    // The shop moves to another timezone afterwards: an issued document keeps its day.
    await s.set('shop_timezone', 'Pacific/Honolulu');
    out.listDateLater = (await M.list.loadInvoiceRows({})).find((x) => x.id === invDoc?.id)?.date ?? null;
  }
  return out;
}

/**
 * RESTORE (lowdb): a booted, current shop has an older backup written over its
 * database file — what /api/backup/import does — then migrates again.
 */
async function restore(M) {
  const { LocalDB } = M;
  const before = { mode: (await LocalDB.getSetting('invoice_numbering'))?.value ?? null };
  const file = process.env.DB_PATH;
  const doc = JSON.parse(await fs.readFile(file, 'utf8'));
  doc.schemaVersion = PRE_INVOICING_VERSION;
  doc.settings = (doc.settings ?? []).filter((x) => x.key !== 'invoice_numbering');
  doc.settings.push({ key: 'restore_marker', value: 'from-backup' });
  await fs.writeFile(file, JSON.stringify(doc, null, 2) + '\n');
  await LocalDB.migrateAfterRestore();
  const after = JSON.parse(await fs.readFile(file, 'utf8'));
  return {
    before,
    version: await LocalDB.getSchemaVersion(), latest: M.LATEST_SCHEMA_VERSION,
    mode: (await LocalDB.getSetting('invoice_numbering'))?.value ?? null,
    marker: (await LocalDB.getSetting('restore_marker'))?.value ?? null,
    onDisk: { version: after.schemaVersion, mode: (after.settings ?? []).find((x) => x.key === 'invoice_numbering')?.value ?? null },
  };
}

if (process.env.INVOICING_DEFAULTS_CHILD) {
  // A fixed wall clock (the rest of time still moves): every `new Date()` and
  // `Date.now()` in the bundle reads it, so a document is finalised "then".
  if (process.env.INVOICING_DEFAULTS_CLOCK) {
    const RealDate = Date;
    const shift = RealDate.parse(process.env.INVOICING_DEFAULTS_CLOCK) - RealDate.now();
    globalThis.Date = class extends RealDate {
      constructor(...a) { if (a.length === 0) super(RealDate.now() + shift); else super(...a); }
      static now() { return RealDate.now() + shift; }
    };
  }
  const M = await loadTs('tests/fixtures/invoicing-defaults-entry.ts', 'invdefaults');
  await M.LocalDB.init();
  const phase = process.env.INVOICING_DEFAULTS_PHASE;
  const result = phase === 'prepare' ? await prepare(M, process.env.INVOICING_DEFAULTS_SCENARIO)
    : phase === 'restore' ? await restore(M) : await run(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* =============================================================== parent === */
let pass = 0;
let fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log(`✓ ${name}`); } else { fail++; console.error(`✗ ${name}`); } };

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'astrobaas-invoicing-defaults-'));
const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];

function spawnChild(driver, dir, phase, scenario, extraEnv = {}) {
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, INVOICING_DEFAULTS_CHILD: '1', INVOICING_DEFAULTS_PHASE: phase, INVOICING_DEFAULTS_SCENARIO: scenario,
      NODE_ENV: 'test', AUTH_SECRET: 'invoicing-defaults-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: '',
      UPLOADS_DIR: path.join(dir, 'uploads'), PRIVATE_UPLOADS_DIR: path.join(dir, 'private'), ...driver.env(dir), ...extraEnv,
    },
  });
  const line = (res.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) {
    fail++;
    console.error(`✗ [${driver.name}] ${scenario}/${phase}: child produced no result\n${(res.stderr || '').slice(-3000)}\n${(res.stdout || '').slice(-1500)}`);
    return null;
  }
  return JSON.parse(line.slice('__RESULT__'.length));
}

async function scenario(driver, name, { upgrade, env } = {}) {
  const dir = path.join(tmpRoot, `${driver.name}-${name}`);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  if (upgrade) {
    const p = spawnChild(driver, dir, 'prepare', name, env);
    if (!p) return null;
    if (p.version !== PRE_INVOICING_VERSION) { fail++; console.error(`✗ [${driver.name}] ${name}: prepared at v${p.version}`); return null; }
  }
  return spawnChild(driver, dir, 'run', name, env);
}

for (const driver of DRIVERS) {
  const t = (n, c) => check(`[${driver.name}] ${n}`, c);
  const y = '\\d{4}';

  const fresh = await scenario(driver, 'fresh');
  if (fresh) {
    t(`D fresh install: numbering on, the first paid order is INV-…-00001 (${j(fresh)})`,
      fresh.version === fresh.latest && fresh.mode === null
      && fresh.invoice?.status === 'final' && fresh.invoice.source === 'core' && new RegExp(`^INV-${y}-00001$`).test(fresh.invoice.number ?? ''));
  }

  const plain = await scenario(driver, 'upgrade-plain', { upgrade: true });
  if (plain) {
    t(`D upgraded shop without the internal reference: numbering OFF, no number on a paid order (${j(plain)})`,
      plain.version === plain.latest && plain.mode === 'off'
      && plain.invoice?.status === 'final' && plain.invoice.number === null && plain.invoice.source === null && plain.invoice.printed === null);
  }

  const ref = await scenario(driver, 'upgrade-ref', { upgrade: true });
  if (ref) {
    t(`D upgraded shop with the internal reference: numbering continues its count (${j(ref)})`,
      ref.version === ref.latest && ref.mode === 'core'
      && ref.invoice?.source === 'core' && new RegExp(`^REF-${y}-4$`).test(ref.invoice.number ?? ''));
  }
}

for (const driver of DRIVERS) {
  const t = (n, c) => check(`[${driver.name}] ${n}`, c);
  const CLOCK = '2026-12-31T22:30:00.000Z';
  const athens = await scenario(driver, 'tz-athens', { env: { INVOICING_DEFAULTS_CLOCK: CLOCK, INVOICING_DEFAULTS_TZ: 'Europe/Athens' } });
  if (athens) {
    t(`T Athens shop, finalised 2026-12-31T22:30Z = 00:30 on 1 Jan in Athens → INV-2027-00001 (${j([athens.finalisedAt, athens.invoice?.number])})`,
      String(athens.finalisedAt).startsWith('2026-12-31T22:3') && athens.invoice?.number === 'INV-2027-00001' && athens.counter2027 === 1);
    t(`T ...its credit memo counts in 2027 too (${athens.memo?.number})`, athens.memo?.number === 'CM-2027-00001');
    t(`T ...dated 2027-01-01 in the invoice list, due 14 days after that day (${j([athens.listDate, athens.dueAt])})`,
      athens.listDate === '2027-01-01' && athens.dueAt === '2027-01-15');
    t(`T ...that day is frozen on the record and survives a later timezone change (${j([athens.documentDate, athens.listDateLater])})`,
      athens.documentDate === '2027-01-01' && athens.listDateLater === '2027-01-01');
  }
  const utc = await scenario(driver, 'tz-utc', { env: { INVOICING_DEFAULTS_CLOCK: CLOCK } });
  if (utc) {
    t(`T control: the same instant in a UTC shop is INV-2026-00001 (${j([utc.invoice?.number, utc.memo?.number, utc.listDate, utc.dueAt])})`,
      utc.invoice?.number === 'INV-2026-00001' && utc.memo?.number === 'CM-2026-00001' && utc.listDate === '2026-12-31' && utc.dueAt === '2027-01-14');
  }
}

// D restore: an older backup restored over a running lowdb shop is migrated at once.
{
  const driver = DRIVERS[0];
  const dir = path.join(tmpRoot, 'lowdb-restore');
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  const res = spawnChild(driver, dir, 'restore', 'restore');
  if (res) {
    check(`[lowdb] D a pre-invoicing backup restored over a running shop is migrated at once: numbering off, restored data kept (${j(res)})`,
      res.before.mode === null && res.version === res.latest && res.mode === 'off' && res.marker === 'from-backup'
      && res.onDisk.version === res.latest && res.onDisk.mode === 'off');
  }
  const src = await fs.readFile(path.join(ROOT, 'src/pages/api/backup/import.ts'), 'utf8');
  // The JSON-document restore migrates in place; the libSQL file restore asks for a restart
  // (restartRequired: true), which migrates, and must not write beside the swapped file.
  const jsonBranch = src.slice(src.indexOf('const dbPath = getDbPath();'));
  check('the JSON-document restore migrates in place', /writeFile\(dbPath[\s\S]{0,400}await LocalDB\.migrateAfterRestore\(\)/.test(jsonBranch)
    && (src.match(/await LocalDB\.migrateAfterRestore\(\)/g) ?? []).length === 1);
}

await fs.rm(tmpRoot, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
