#!/usr/bin/env node
/**
 * Core invoicing, complete (lib/commerce/invoice-numbering.ts,
 * invoice-document.ts, invoice-list.ts, and what they added to
 * invoice-records*.ts; the routes over them).
 *
 * What is proved, and how:
 *
 *  - P: the pure rules — number patterns, counters, the template, partial
 *    invoicing arithmetic, who takes a core number, the lifecycle, the list
 *    filter and its CSV, the issuer-PDF and archive path guards.
 *  - On ALL THREE drivers, each in its own child process and database,
 *    through the real writers (`placeOrder`, `applyVerifiedEvent`,
 *    `refundOrder`) and the real routes:
 *     N  gapless numbering under concurrency — twelve payments at once, eight
 *        manual finalisations at once, five creates of one order at once, and
 *        two FORCED lost races (another order's number taken in between;
 *        the same order written in between): no duplicate, no gap, and the
 *        counter never ahead of the numbers on records;
 *     S  the starting number and the per-series patterns;
 *     I  partial invoicing, due dates, paid automatically and by hand,
 *        cancelling a final invoice (it keeps its number);
 *     A  the write-once archive: served instead of a re-render, unchanged
 *        by a template change, a tamper is refused, a failure is visible
 *        and retried only by hand;
 *     E  email by staff action and on issue (off by default);
 *     W  `order.refund_issued`, once per memo, with its number and URL;
 *     X  issuer authority: the issuer's number and PDF, no core number;
 *     L  the invoices list API: filters, CSV, roles;
 *     M  migration 17.
 *
 * Run with:  node tests/invoicing-complete.test.mjs
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs } from './lib/load.mjs';

const j = JSON.stringify;
const same = (a, b) => j(a) === j(b);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/* ---------------------------------------------------------------- child --- */

function installHook(LocalDB) {
  let pending = null;
  let fired = 0;
  for (const name of ['compareAndSetOrderInvoiceRecords', 'compareAndSetOrderInvoiceRecordsNumbered']) {
    const original = LocalDB[name];
    LocalDB[name] = async function hooked(...args) {
      if (pending && pending.match(name, args)) {
        const p = pending;
        pending = null;
        fired += 1;
        await p.run();
      }
      return original.apply(this, args);
    };
  }
  return {
    before(match, run) { const at = fired; pending = { match, run }; return () => fired > at; },
    disarm() { pending = null; },
  };
}
const numberedWrite = (id) => (name, args) => args[0] === id && name === 'compareAndSetOrderInvoiceRecordsNumbered';

async function child(M) {
  const { LocalDB, inv, rules } = M;
  const hook = installHook(LocalDB);
  const out = {};
  const set = (k, v) => LocalDB.updateSetting(k, v);
  const privateDir = process.env.PRIVATE_UPLOADS_DIR;

  await set('tax_enabled', true);
  await set('tax_prices_include_tax', true);
  await set('shop_country', 'DE');
  await set('trader_legal_name', 'Muster GmbH');
  await set('trader_vat_number', 'DE123456789');
  await set('trader_address', 'Hauptstr. 1, 10115 Berlin');
  const ship = await LocalDB.createShippingMethod({ name: 'DHL', enabled: true, zone: { countries: ['DE'] }, rate: { kind: 'flat', amount_cents: 490 } });
  let n = 0;
  const product = (price, taxClass) => {
    n += 1;
    return LocalDB.createProduct({
      status: 'active', price_cents: price, categories: [], images: [], on_sale: false,
      name: `Ware ${n}`, slug: `ic-item-${process.pid}-${n}`, stock: 100000, in_stock: true, requires_shipping: true, tax_class: taxClass,
    });
  };
  const A = await product(1999, 'standard');
  const B = await product(733, 'reduced');

  const refunds = new Map();
  M.registry.setPluginProviders([{
    id: 'ic-stub', label: 'IC stub', requiredEnv: [],
    createSession: async () => ({ reference: 'x', redirectUrl: 'https://example.invalid' }),
    verifyWebhook: async () => { throw new Error('unused'); },
    refund: async (_o, amountCents, key) => {
      if (!refunds.has(key)) refunds.set(key, { refundId: `re_${refunds.size + 1}`, amountCents });
      return refunds.get(key);
    },
  }]);

  let buyerN = 0;
  const place = async () => {
    buyerN += 1;
    const r = await M.placeOrder({
      email: `ic${buyerN}@example.com`, name: 'Erika Muster',
      items: [{ product_id: A.id, qty: 2 }, { product_id: B.id, qty: 1 }],
      shipping_country: 'DE', shipping_postcode: '10115', shipping_method_id: ship.id,
      shipping_address: { name: 'Erika Muster', line1: 'Weg 2', city: 'Berlin', postcode: '10115', country: 'DE', tax_id: 'DE999' },
      payment_method: 'card',
    });
    if (!r.ok) throw new Error(`placeOrder failed: ${r.message}`);
    await LocalDB.updateOrder(r.value.id, { payment_provider: 'ic-stub', payment_reference: 'x' });
    return r.value;
  };
  const payNow = (o, evt) => M.applyVerifiedEvent({
    eventId: evt ?? `evt_${o.id}`, reference: o.id, outcome: 'paid', amountCents: o.total_cents, currency: o.currency, rawType: 'ic.paid',
  });
  const pay = async (o) => { const r = await payNow(o); await inv.whenInvoiceIssuesSettled(); return r; };
  const refund = async (...a) => { const r = await M.refundOrder(...a); await inv.whenInvoiceIssuesSettled(); return r; };
  const docsOf = async (id) => rules.invoiceDocumentsOf(await LocalDB.getOrder(id));
  const invOf = async (id) => (await docsOf(id)).find((d) => d.kind === 'invoice');
  const seq = (num) => Number(/(\d+)$/.exec(num ?? '')?.[1]);
  const contiguous = (ints) => ints.every((x, i) => i === 0 || x === ints[i - 1] + 1);

  // Every email, captured at the transport.
  const mails = [];
  M.setEmailTransport({ name: 'capture', send: async (msg) => { mails.push(msg); } });
  // Every webhook delivery, captured where it is created.
  const deliveries = [];
  {
    const original = LocalDB.createWebhookDelivery;
    LocalDB.createWebhookDelivery = async function (rec) { deliveries.push(rec); return original.call(this, rec); };
  }
  await LocalDB.createWebhook({ url: 'http://127.0.0.1:9/hook', events: ['order.refund_issued'], secret: 'whsec-test', active: true });

  const admin = { id: 'u-admin', role: 'admin' };
  const call = async (fn, { user = admin, params = {}, url = 'http://localhost/api/x', method = 'GET', body } = {}) => {
    const res = await fn({
      params, url: new URL(url), locals: { user, ip: '203.0.113.7' },
      request: new Request(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }),
    });
    const type = res.headers.get('content-type') ?? '';
    const json = type.includes('json') ? await res.json().catch(() => null) : null;
    const bytes = type.includes('pdf') ? new Uint8Array(await res.arrayBuffer()) : null;
    const text = type.includes('csv') ? await res.text() : null;
    return { status: res.status, json, type, bytes, text, source: res.headers.get('x-invoice-source'), location: res.headers.get('location'), disposition: res.headers.get('content-disposition') };
  };
  const pdfOf = (id, user = admin) => call(M.getRecordPdf, { params: { id }, url: `http://localhost/api/invoice-records/${encodeURIComponent(id)}/pdf`, user });
  const post = (orderId, body, user = admin) => call(M.postRecords, { params: { id: orderId }, method: 'POST', body, user });

  /* ---- N: gapless numbering under concurrency ---- */
  {
    await set('invoice_number_pattern', 'N-{SEQ}');
    await set('invoice_number_reset', 'never');
    const orders = [];
    for (let i = 0; i < 12; i++) orders.push(await place());
    await Promise.all(orders.map((o) => payNow(o)));
    await inv.whenInvoiceIssuesSettled();
    const nums = [];
    for (const o of orders) nums.push((await invOf(o.id))?.number);
    const ints = nums.map(seq).sort((a, b) => a - b);
    out.n1 = {
      count: nums.filter(Boolean).length, unique: new Set(nums).size, contiguous: contiguous(ints), first: ints[0], last: ints[ints.length - 1],
      counter: await LocalDB.peekSequence('invoice_number:invoice'), pattern: nums.every((x) => /^N-\d+$/.test(x ?? '')),
    };

    // Eight manual finalisations at once.
    await set('invoice_record_on', 'manual');
    const man = [];
    for (let i = 0; i < 8; i++) { const o = await place(); await pay(o); man.push(o); }
    const before = await LocalDB.peekSequence('invoice_number:invoice');
    await Promise.all(man.map((o) => inv.createInvoiceRecord(o.id, { finalise: true })));
    const mints = [];
    for (const o of man) mints.push(seq((await invOf(o.id))?.number));
    mints.sort((a, b) => a - b);
    out.n2 = { first: mints[0], before, contiguous: contiguous(mints), unique: new Set(mints).size, counter: await LocalDB.peekSequence('invoice_number:invoice'), last: mints[mints.length - 1] };

    // Five creates of ONE order at once: one invoice, one number.
    const one = await place();
    await pay(one);
    const c0 = await LocalDB.peekSequence('invoice_number:invoice');
    const five = await Promise.all(Array.from({ length: 5 }, () => inv.createInvoiceRecord(one.id, { finalise: true })));
    out.n3 = {
      ok: five.filter((r) => r.ok).length, invoices: (await docsOf(one.id)).filter((d) => d.kind === 'invoice').length,
      taken: (await LocalDB.peekSequence('invoice_number:invoice')) - c0,
    };

    // FORCED: another order takes a number between this one's read and write.
    const a = await place(); await pay(a);
    const b = await place(); await pay(b);
    let inner = null;
    const fired = hook.before(numberedWrite(a.id), async () => { inner = await inv.createInvoiceRecord(b.id, { finalise: true }); });
    const outer = await inv.createInvoiceRecord(a.id, { finalise: true });
    hook.disarm();
    const na = seq((await invOf(a.id))?.number);
    const nb = seq((await invOf(b.id))?.number);
    out.n4 = {
      fired: fired(), outerOk: outer.ok, innerOk: inner?.ok, aAfterB: na === nb + 1,
      counter: (await LocalDB.peekSequence('invoice_number:invoice')) === na,
      // The decision's value carries the number the write stored.
      valueNumber: outer.ok ? outer.value.record.number : null, storedNumber: (await invOf(a.id))?.number,
    };

    // FORCED: the SAME order is written in between — the loser takes NO number.
    const c = await place(); await pay(c);
    const fired2 = hook.before(numberedWrite(c.id), async () => { await inv.createInvoiceRecord(c.id, { finalise: true }); });
    const loser = await inv.createInvoiceRecord(c.id, { finalise: true });
    hook.disarm();
    const nc = seq((await invOf(c.id))?.number);
    const d = await place(); await pay(d);
    await inv.createInvoiceRecord(d.id, { finalise: true });
    const nd = seq((await invOf(d.id))?.number);
    out.n5 = {
      fired: fired2(), loserOk: loser.ok, loserCreated: loser.ok && loser.value.created,
      invoices: (await docsOf(c.id)).filter((x) => x.kind === 'invoice').length, next: nd === nc + 1,
    };
    await set('invoice_record_on', 'paid');
  }

  /* ---- S: starting number, per-series patterns ---- */
  {
    await set('invoice_number_start', 500);
    const o1 = await place(); await pay(o1);
    await set('invoice_number_start', 10);
    const o2 = await place(); await pay(o2);
    await set('credit_memo_number_pattern', 'GS-{SEQ:4}');
    await refund(o2.id, 300, 'admin-a', 'http://localhost');
    const memo = (await docsOf(o2.id)).find((x) => x.kind === 'credit_memo');
    out.s = {
      first: (await invOf(o1.id))?.number, second: (await invOf(o2.id))?.number,
      memo: memo?.number, memoSource: memo?.number_source,
      memoCounter: await LocalDB.peekSequence('invoice_number:credit_memo'),
    };
    await set('invoice_number_start', '');
    await set('invoice_number_pattern', 'RE-{YYYY}-{SEQ:5}');
  }

  /* ---- S2: switching the reset mode continues past every number issued ---- */
  // (run after everything else has numbered under "never"; see the end of child)


  /* ---- I: partial invoicing, due dates, paid, cancelling ---- */
  {
    await set('invoice_record_on', 'manual');
    await set('invoice_due_days', 30);
    const o = await place();
    await pay(o);
    const placed = await LocalDB.getOrder(o.id);
    const over = await inv.createInvoiceRecord(o.id, { finalise: true, selection: { lines: [{ line: 0, qty: 5 }] } });
    const p1 = await inv.createInvoiceRecord(o.id, { finalise: true, selection: { lines: [{ line: 0, qty: 1 }], shipping: false } });
    const p2 = await inv.createInvoiceRecord(o.id, { finalise: true });
    const p3 = await inv.createInvoiceRecord(o.id, { finalise: true });
    const docs = await docsOf(o.id);
    const invs = docs.filter((x) => x.kind === 'invoice');
    const sum = (k) => invs.reduce((s, x) => s + x[k], 0);
    const perLine = placed.line_totals.map((l, i) => {
      const parts = invs.flatMap((x) => x.lines).filter((x) => x.kind === 'goods' && x.order_line === i);
      return [parts.reduce((s, x) => s + x.net_cents, 0) - l.net_cents, parts.reduce((s, x) => s + x.tax_cents, 0) - l.tax_cents, parts.reduce((s, x) => s + x.qty, 0) - l.qty];
    });
    const first = invs[0];
    out.i1 = {
      over: over.ok ? 'ok' : over.code, p1: p1.ok && p1.value.created, p2: p2.ok && p2.value.created, p3: p3.ok ? p3.value.created : p3.code,
      invoices: invs.length, total: sum('total_cents') === placed.total_cents, tax: sum('tax_cents') === placed.tax_cents, perLine,
      firstLines: first.lines.map((l) => [l.kind, l.order_line ?? null, l.qty]), secondShipping: invs[1].lines.some((l) => l.kind === 'shipping'),
      numbers: invs.map((x) => x.number), consecutive: seq(invs[1].number) === seq(invs[0].number) + 1,
      due: first.due_at, expectDue: new Date(Date.parse(first.finalised_at) + 30 * 86400000).toISOString().slice(0, 10),
      paid: invs.map((x) => rules.invoiceLifecycle(x, docs)), paidAt: !!first.paid_at,
      remaining: rules.remainingToInvoice(placed, docs).any,
    };

    // A full refund over two invoices: one memo per invoice, both for the refund.
    const dBefore = deliveries.length;
    await refund(o.id, null, 'admin-a', 'http://localhost');
    const after = await docsOf(o.id);
    const memos = after.filter((x) => x.kind === 'credit_memo');
    const hooks = deliveries.slice(dBefore).filter((x) => x.event === 'order.refund_issued').map((x) => JSON.parse(x.payload).data);
    out.i2 = {
      memos: memos.length, sameRefund: new Set(memos.map((m) => m.refund_id)).size === 1,
      credited: memos.reduce((s, m) => s + m.total_cents, 0) === placed.total_cents,
      targets: memos.map((m) => m.invoice_record_id).sort(), invoices: invs.map((x) => x.id).sort(),
      hooks: hooks.length, hookMemoIds: hooks.map((h) => h.memo_id).sort(), memoIds: memos.map((m) => m.id).sort(),
      hook: hooks[0] ? {
        keys: Object.keys(hooks[0]).sort(), order: hooks[0].order_id === o.id, amount: hooks[0].amount_minor === placed.total_cents,
        currency: hooks[0].currency, number: /^CM-\d{4}-\d{5}$|^GS-\d{4}$/.test(hooks[0].memo_number ?? ''),
        url: hooks[0].memo_url === `https://shop.example/api/invoice-records/${encodeURIComponent(hooks[0].memo_id)}/pdf`,
        memoSum: hooks.reduce((t, h) => t + h.memo_amount_minor, 0) === placed.total_cents,
      } : null,
    };
    // A sync does not fire it again.
    const d2 = deliveries.length;
    await inv.syncInvoiceRecords(o.id);
    await inv.whenInvoiceIssuesSettled();
    out.i2.again = deliveries.length - d2;

    // Bank transfer: issued, unpaid → marked paid by hand; another paid by its payment.
    const bt = await place();
    await LocalDB.updateOrder(bt.id, { payment_provider: undefined, payment_method: 'bank-transfer' });
    await inv.createInvoiceRecord(bt.id, { finalise: true });
    const btDocs0 = await docsOf(bt.id);
    const btInv = btDocs0.find((x) => x.kind === 'invoice');
    const unpaid = rules.invoiceLifecycle(btInv, btDocs0);
    const paidRes = await post(bt.id, { action: 'pay', record_id: btInv.id });
    const paidAgain = await post(bt.id, { action: 'pay', record_id: btInv.id });
    const late = await place();
    await inv.createInvoiceRecord(late.id, { finalise: true });
    const lateBefore = rules.invoiceLifecycle(await invOf(late.id), await docsOf(late.id));
    await pay(late);
    const lateAfter = await invOf(late.id);
    out.i3 = {
      unpaid, paid: [paidRes.status, paidRes.json?.data?.record?.invoice_status], again: paidAgain.status,
      lateBefore, lateAfter: rules.invoiceLifecycle(lateAfter, await docsOf(late.id)), latePaidAt: !!lateAfter.paid_at,
    };

    // Cancelling a final invoice through PATCH …/status: it keeps its number.
    const cx = await place();
    await pay(cx);
    await inv.createInvoiceRecord(cx.id, { finalise: true });
    const cInv = await invOf(cx.id);
    const ext = await inv.markIssuedExternally(cx.id, cInv.id, 'u-admin', 'POS-1');
    const res = await call(M.patchInvoiceStatus, { params: { id: cInv.id }, method: 'PATCH', body: { status: 'cancelled' } });
    const resMgr = await call(M.patchInvoiceStatus, { params: { id: cInv.id }, method: 'PATCH', body: { status: 'paid' }, user: { id: 'm', role: 'manager' } });
    const resBad = await call(M.patchInvoiceStatus, { params: { id: cInv.id }, method: 'PATCH', body: { status: 'issued' } });
    const cDocs = await docsOf(cx.id);
    const storno = cDocs.find((x) => x.kind === 'credit_memo');
    const re = await inv.createInvoiceRecord(cx.id, { finalise: true });
    out.i4 = {
      status: res.status, life: res.json?.data?.record?.invoice_status, kept: res.json?.data?.record?.document_number === cInv.number && !!cInv.number,
      storno: !!storno && !storno.refund_id && storno.total_cents === cInv.total_cents && !!storno.number,
      mgr: resMgr.status, bad: resBad.status, recreated: re.ok && re.value.created,
      newNumber: re.ok && re.value.record.number !== cInv.number,
      extRefused: !ext.ok && ext.code === 'conflict',
    };
    await set('invoice_record_on', 'paid');
    await set('invoice_due_days', '');
  }

  /* ---- A: the write-once archive ---- */
  {
    const o = await place();
    await pay(o);
    const rec = await invOf(o.id);
    const file = path.join(privateDir, rec.archive?.ref ?? 'missing');
    const onDisk = await fs.readFile(file).catch(() => null);
    const r1 = await pdfOf(rec.id);
    await set('invoice_footer', 'A NEW FOOTER, after issue');
    await set('invoice_payment_terms', 'Changed terms');
    const r2 = await pdfOf(rec.id);
    // write-once: a second write with other bytes keeps the first.
    const again = await M.docmod.writeArchive(rec.archive.ref, new TextEncoder().encode('%PDF-other'));
    const stillSame = sha(await fs.readFile(file)) === rec.archive.sha256;
    // a tampered archive is refused, never quietly re-rendered.
    await fs.chmod(file, 0o640);
    const good = await fs.readFile(file);
    await fs.writeFile(file, Buffer.concat([good, Buffer.from('tamper')]));
    const r3 = await pdfOf(rec.id);
    await fs.writeFile(file, good);
    // buyer's token: the archive too.
    const token = M.makeReceiptToken(o.id);
    const r4 = await call(M.getRecordPdf, { params: { id: rec.id }, url: `http://localhost/api/invoice-records/${encodeURIComponent(rec.id)}/pdf?token=${encodeURIComponent(token)}`, user: null });
    out.a1 = {
      archived: !!rec.archive, ref: /^invoices\/\d{4}\/.+\.pdf$/.test(rec.archive?.ref ?? ''), fileSha: onDisk ? sha(onDisk) === rec.archive.sha256 : false,
      served: [r1.status, r1.source, r1.bytes ? sha(r1.bytes) === rec.archive.sha256 : false],
      unchangedAfterTemplate: !!r2.bytes && !!r1.bytes && sha(r2.bytes) === sha(r1.bytes),
      writeOnce: again.sha256 === rec.archive.sha256 && stillSame,
      tampered: r3.status, buyer: [r4.status, r4.source],
      filename: r1.disposition, life: rules.invoiceLifecycle(rec, await docsOf(o.id)),
    };
    await set('invoice_footer', '');
    await set('invoice_payment_terms', '');

    // A failure is VISIBLE and is not silently retried.
    const blocker = path.join(path.dirname(privateDir), 'not-a-dir');
    await fs.writeFile(blocker, 'x');
    process.env.PRIVATE_UPLOADS_DIR = blocker;
    const f = await place();
    await pay(f);
    const fRec = await invOf(f.id);
    const fDocs = await docsOf(f.id);
    await refund(f.id, 250, 'admin-a', 'http://localhost');
    const fMemo = (await docsOf(f.id)).find((x) => x.kind === 'credit_memo');
    const list = await call(M.getRecords, { params: { id: f.id } });
    await inv.syncInvoiceRecords(f.id);
    await inv.whenInvoiceIssuesSettled();
    const stillFailed = (await docsOf(f.id)).filter((x) => x.archive_error && !x.archive).length;
    process.env.PRIVATE_UPLOADS_DIR = privateDir;
    const fixedInv = await post(f.id, { action: 'archive', record_id: fRec.id });
    const fixedMemo = await post(f.id, { action: 'archive', record_id: fMemo.id });
    const fAfter = await docsOf(f.id);
    out.a2 = {
      failed: rules.invoiceLifecycle(fRec, fDocs), reason: typeof fRec.archive_error?.reason === 'string' && fRec.archive_error.reason.length > 0,
      memoFailed: fMemo ? rules.invoiceLifecycle(fMemo, await docsOf(f.id)) : null,
      apiStatus: (list.json?.data?.records ?? []).map((x) => x.invoice_status),
      stillFailed, fixed: [fixedInv.status, fixedMemo.status],
      after: fAfter.map((x) => [rules.invoiceLifecycle(x, fAfter), !!x.archive, !!x.archive_error]),
    };
  }

  /* ---- A3: an erasure landing while the document is archived: no file, no record ---- */
  {
    await set('invoice_record_on', 'manual');
    const o = await place();
    await pay(o);
    const plain = (name, args) => args[0] === o.id && name === 'compareAndSetOrderInvoiceRecords';
    const fired = hook.before(plain, async () => { await M.eraseSubject(o.email); });
    await inv.createInvoiceRecord(o.id, { finalise: true });
    hook.disarm();
    await inv.whenInvoiceIssuesSettled();
    const rec = await invOf(o.id);
    const file = path.join(privateDir, M.docmod.archiveRefOf(rec));
    out.a3 = {
      fired: fired(), erased: typeof (await LocalDB.getOrder(o.id)).erased_at === 'string', numbered: !!rec.number,
      archive: !!rec.archive, file: await fs.stat(file).then(() => true, () => false),
    };
    await set('invoice_record_on', 'paid');
  }

  /* ---- E: email ---- */
  const docMails = () => mails.filter((x) => (x.attachments ?? []).length > 0);
  {
    const before = docMails().length;
    const o = await place();
    await pay(o);
    const rec = await invOf(o.id);
    const auto = docMails().length - before;
    const r = await post(o.id, { action: 'email', record_id: rec.id });
    const m = mails[mails.length - 1];
    const att = m?.attachments?.[0];
    const viaAdmin = await call(M.emailInvoice, { params: { id: rec.id }, method: 'POST' });
    const afterSends = (await invOf(o.id)).sent ?? [];
    const mgr = await call(M.emailInvoice, { params: { id: rec.id }, method: 'POST', user: { id: 'm', role: 'manager' } });
    out.e1 = {
      autoOff: auto === 0 && !rec.sent, status: r.status, to: m?.to, subject: (m?.subject ?? '').includes(rec.number),
      attachment: att ? [att.filename, att.contentType, sha(Buffer.from(att.content)) === rec.archive.sha256] : null,
      admin: viaAdmin.status, sent: afterSends.length, sentActor: afterSends[0]?.actor, mgr: mgr.status,
    };
    // On issue, when switched on: an invoice and a memo, each once.
    await set('invoice_email_on_issue', true);
    const m0 = docMails().length;
    const o2 = await place();
    await pay(o2);
    await refund(o2.id, 200, 'admin-a', 'http://localhost');
    const newMails = docMails().slice(m0);
    const docs2 = await docsOf(o2.id);
    out.e2 = {
      count: newMails.length, kinds: newMails.map((x) => (x.attachments?.[0]?.filename ?? '').split('-')[0]).sort(),
      recorded: docs2.map((d) => (d.sent ?? []).map((x) => x.actor)),
    };
    await set('invoice_email_on_issue', '');
    // An erased order has no address to send to.
    const o3 = await place();
    await pay(o3);
    await M.eraseSubject(o3.email);
    const r3 = await post(o3.id, { action: 'email', record_id: (await invOf(o3.id)).id });
    out.e3 = { status: r3.status };
  }

  /* ---- X: issuer authority ---- */
  {
    const ctl = { answer: null, calls: 0 };
    M.pluginManager.registerPlugin({
      id: 'ic-fin', name: 'Fin', version: '1.0.0', description: 'test', author: 'test',
      filters: {
        [M.PLUGIN_HOOKS.INVOICE_ISSUERS]: (listIn) => (ctl.answer ? [...listIn, {
          id: 'fin-test', label: 'Fin test',
          issue: async () => { ctl.calls += 1; return ctl.answer; },
        }] : listIn),
      },
    });
    M.pluginManager.activatePlugin('ic-fin');
    // A sale core numbered BEFORE the issuer is switched on.
    const o0 = await place();
    await pay(o0);
    const inv0 = await invOf(o0.id);
    await fs.mkdir(path.join(privateDir, 'finance', '2026'), { recursive: true });
    const finBytes = Buffer.from('%PDF-1.7 finance invoice FIN-7');
    await fs.writeFile(path.join(privateDir, 'finance', '2026', 'FIN-7.pdf'), finBytes);
    ctl.answer = { ok: true, number: 'FIN-7', number_source: 'finance', pdf: { private_ref: 'finance/2026/FIN-7.pdf' }, document_id: 'doc-7' };
    // Now with the issuer active: its refund's credit is numbered where the sale was (core), never sent.
    const callsBefore0 = ctl.calls;
    await refund(o0.id, 300, 'admin-a', 'http://localhost');
    const memo0 = (await docsOf(o0.id)).find((x) => x.kind === 'credit_memo');
    // ...and a manual "issue" of the core-numbered invoice is refused: one number, one authority.
    const reissue = await inv.issueInvoiceDocument(o0.id, inv0.id);
    const inv0After = await invOf(o0.id);
    const core0 = {
      memoSource: memo0?.number_source, memoNumber: /^CM-|^GS-/.test(memo0?.number ?? ''), memoIssuer: memo0?.issuer?.status ?? null,
      calls: ctl.calls - callsBefore0, reissue: reissue.ok ? 'ok' : reissue.code, kept: inv0After.number === inv0.number && inv0After.number_source === 'core',
    };
    const c0 = await LocalDB.peekSequence(`invoice_number:invoice:${new Date().getUTCFullYear()}`);
    const o = await place();
    await pay(o);
    const rec = await invOf(o.id);
    const served = await pdfOf(rec.id);
    const c1 = await LocalDB.peekSequence(`invoice_number:invoice:${new Date().getUTCFullYear()}`);
    // A URL instead: redirected to.
    ctl.answer = { ok: true, number: 'FIN-8', number_source: 'core', pdf: { url: 'https://issuer.example/doc/8.pdf' } };
    const o2 = await place();
    await pay(o2);
    const rec2 = await invOf(o2.id);
    const served2 = await pdfOf(rec2.id);
    // A path that leaves the private root is dropped: core archives its own render instead.
    ctl.answer = { ok: true, number: 'FIN-9', pdf: { private_ref: '../../etc/passwd.pdf' } };
    const o3 = await place();
    await pay(o3);
    const rec3 = await invOf(o3.id);
    const served3 = await pdfOf(rec3.id);
    out.x = {
      calls: ctl.calls, number: rec.number, source: rec.number_source, issuer: rec.issuer?.status, documentId: rec.issuer?.document_id,
      noCoreNumber: c1 === c0, noArchive: !rec.archive, served: [served.status, served.source, served.bytes ? Buffer.from(served.bytes).equals(finBytes) : false],
      defaultSource: rec2.number_source, redirect: [served2.status, served2.location],
      dropped: !rec3.issuer?.pdf, archived3: !!rec3.archive, served3: served3.source, number3: rec3.number,
      core0,
    };
    ctl.answer = null;
  }

  /* ---- L: the invoices list API ---- */
  {
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const u = (q) => `http://localhost/api/admin/invoices${q}`;
    const all = await call(M.listInvoices, { url: u('?per_page=200') });
    const paid = await call(M.listInvoices, { url: u(`?status=paid&from=${today}&to=${today}&per_page=200`) });
    const none = await call(M.listInvoices, { url: u(`?from=${tomorrow}`) });
    const memos = await call(M.listInvoices, { url: u('?kind=credit_memo&per_page=200') });
    const cancelled = await call(M.listInvoices, { url: u('?status=cancelled') });
    const one = (all.json?.data?.invoices ?? []).find((r) => r.number && r.kind === 'invoice');
    const q = await call(M.listInvoices, { url: u(`?q=${encodeURIComponent(one?.number ?? 'x')}`) });
    const bad = await call(M.listInvoices, { url: u('?status=open') });
    const badDate = await call(M.listInvoices, { url: u('?from=26-10-2026') });
    const csv = await call(M.listInvoices, { url: u('?format=csv&kind=credit_memo') });
    const mgr = await call(M.listInvoices, { url: u(''), user: { id: 'm', role: 'manager' } });
    const ed = await call(M.listInvoices, { url: u(''), user: { id: 'e', role: 'editor' } });
    const anon = await call(M.listInvoices, { url: u(''), user: null });
    const detail = await call(M.getInvoice, { params: { id: one?.id } });
    const lines = (csv.text ?? '').trim().split('\r\n');
    out.l = {
      all: all.status, total: all.json?.meta?.total, paidOnly: (paid.json?.data?.invoices ?? []).every((r) => r.invoice_status === 'paid' && r.date === today),
      paidCount: (paid.json?.data?.invoices ?? []).length, none: none.json?.data?.invoices?.length,
      memosOnly: (memos.json?.data?.invoices ?? []).every((r) => r.kind === 'credit_memo') && (memos.json?.data?.invoices ?? []).length > 0,
      cancelled: (cancelled.json?.data?.invoices ?? []).length >= 1,
      q: (q.json?.data?.invoices ?? []).map((r) => r.number), qExpect: one?.number,
      bad: [bad.status, badDate.status],
      csv: [csv.status, csv.type.startsWith('text/csv'), lines[0]?.startsWith('number,kind,invoice_status,date')],
      csvNegative: lines.slice(1).every((l) => /,-\d+\.\d{2},-\d+\.\d{2},-\d+\.\d{2},/.test(l)),
      roles: [mgr.status, ed.status, anon.status],
      detail: [detail.status, detail.json?.data?.print_url, detail.json?.data?.summary?.number === one?.number],
    };
  }

  /* ---- S2 ---- */
  {
    const year = new Date().getUTCFullYear();
    const neverBefore = await LocalDB.peekSequence('invoice_number:invoice');
    await set('invoice_number_reset', 'yearly');
    const y = await place();
    await pay(y);
    const yn = seq((await invOf(y.id))?.number);
    await set('invoice_number_reset', 'never');
    const z = await place();
    await pay(z);
    const zn = seq((await invOf(z.id))?.number);
    out.s2 = { neverBefore, yn, zn, yearCounter: await LocalDB.peekSequence(`invoice_number:invoice:${year}`) };
  }

  /* ---- M: migration 17 ---- */
  {
    const mig = M.MIGRATIONS.find((m) => m.version === 17);
    await set('invoice_number_pattern', '');
    await set('invoice_number_reset', '');
    await set('invoice_number_start', '');
    await set('invoice_internal_reference_format', 'REF-{year}-{n}');
    for (let i = 0; i < 3; i++) await LocalDB.nextSequence('invoice_internal_reference');
    await mig.up(LocalDB);
    const g = async (k) => (await LocalDB.getSetting(k))?.value;
    const first = { pattern: await g('invoice_number_pattern'), reset: await g('invoice_number_reset'), start: await g('invoice_number_start'), mode: await g('invoice_numbering') };
    await set('invoice_number_start', 99);
    await mig.up(LocalDB);
    out.m = { first, idempotent: (await g('invoice_number_start')) === 99, name: mig.name };
  }

  return out;
}

if (process.env.INVOICING_COMPLETE_CHILD) {
  const M = await loadTs('tests/fixtures/invoicing-complete-entry.ts', 'invcomplete');
  await M.LocalDB.init();
  const result = await child(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* --------------------------------------------------------------- parent --- */
let pass = 0;
let fail = 0;
const check = (name, c) => { if (c) pass++; else { fail++; console.error(`✗ ${name}`); } };

/* ---- P: pure ---- */
const NU = await loadTs('src/lib/commerce/invoice-numbering.ts', 'icnum');
const R = await loadTs('src/lib/commerce/invoice-records-rules.ts', 'icrules');
const L = await loadTs('src/lib/commerce/invoice-list.ts', 'iclist');
const DOC = await loadTs('src/lib/commerce/invoice-document.ts', 'icdoc');
const SV = await loadTs('src/lib/settings-validate.ts', 'icsv');
const SC = await loadTs('src/lib/api-key-scopes.ts', 'icscope');
const WH = await loadTs('src/lib/webhook-util.ts', 'icwh');
{
  check('P1: pattern needs {SEQ} exactly once', !!NU.numberPatternProblem('INV-{YYYY}') && !!NU.numberPatternProblem('{SEQ}-{SEQ}') && NU.numberPatternProblem('INV-{YYYY}-{SEQ:5}') === null);
  check('P1: only the three placeholders, a small literal set', !!NU.numberPatternProblem('{SEQ}-{X}') && !!NU.numberPatternProblem('<b>{SEQ}') && !!NU.numberPatternProblem('{SEQ:13}'));
  check('P1: formatting pads and takes the year', NU.formatDocumentNumber('INV-{YYYY}-{SEQ:5}', 7, '2026') === 'INV-2026-00007' && NU.formatDocumentNumber('R{SEQ}', 123, '2026') === 'R123');
  const def = NU.resolveNumbering({});
  check('P2: defaults — core numbering, INV-/CM- yearly, from 1', def.mode === 'core' && def.patterns.invoice === 'INV-{YYYY}-{SEQ:5}' && def.patterns.credit_memo === 'CM-{YYYY}-{SEQ:5}'
    && def.reset === 'yearly' && def.starts.invoice === 1 && def.starts.credit_memo === 1);
  check('P2: junk reads as the default', same(NU.resolveNumbering({ invoice_numbering: 'maybe', invoice_number_pattern: 'NOSEQ', invoice_number_start: -3, invoice_number_reset: 'monthly' }), def));
  const K = NU.NUMBERING_KEYS;
  const real = NU.resolveNumbering({ [K.mode]: 'off', [K.invoicePattern]: 'A-{SEQ}', [K.reset]: 'never', [K.invoiceStart]: '42' });
  check('P2: the real keys are read (from the module that owns them)', real.mode === 'off' && real.patterns.invoice === 'A-{SEQ}' && real.reset === 'never' && real.starts.invoice === 42);
  check('P3: a yearly counter per series and year; a pattern without {YYYY} never resets',
    NU.counterName(def, 'invoice', '2026') === 'invoice_number:invoice:2026' && NU.counterName(def, 'credit_memo', '2027') === 'invoice_number:credit_memo:2027'
    && NU.counterName({ ...def, patterns: { ...def.patterns, invoice: 'X-{SEQ}' } }, 'invoice', '2026') === 'invoice_number:invoice'
    && NU.counterName({ ...def, reset: 'never' }, 'invoice', '2026') === 'invoice_number:invoice');
  check('P4: settings-validate refuses bad numbering/template values', !!SV.validateSetting('invoice_number_pattern', 'X') && !!SV.validateSetting('invoice_numbering', 'yes')
    && !!SV.validateSetting('invoice_number_start', 0) && !!SV.validateSetting('invoice_due_days', 400) && !!SV.validateSetting('invoice_logo', 'https://evil.example/x.png')
    && !!SV.validateSetting('invoice_logo', '/uploads/../../etc/x.png') && !!SV.validateSetting('invoice_email_on_issue', 'often'));
  check('P4: ...and accepts good ones', SV.validateSetting('invoice_number_pattern', 'RE-{YYYY}-{SEQ:4}') === null && SV.validateSetting('invoice_numbering', 'off') === null
    && SV.validateSetting('invoice_number_start', 1000) === null && SV.validateSetting('invoice_due_days', 0) === null
    && SV.validateSetting('invoice_logo', '/uploads/2026/10/logo.webp') === null && SV.validateSetting('invoice_email_on_issue', true) === null);
  const twin = NU.resolveNumbering({ invoice_number_pattern: 'X-{SEQ}', credit_memo_number_pattern: 'X-{SEQ}' });
  check('P3: one pattern for both series is told apart, so no number is printed on an invoice and a memo', twin.patterns.credit_memo !== twin.patterns.invoice);
  check('P3: both counters of a series and year', same(NU.allCounterNames('invoice', '2026'), ['invoice_number:invoice:2026', 'invoice_number:invoice']));
  const tpl = NU.resolveTemplate({});
  check('P5: template defaults — 14 days, email on issue OFF', tpl.dueDays === 14 && tpl.emailOnIssue === false && tpl.logo === '' && NU.dueDateOf('2026-10-26T10:00:00Z', 14) === '2026-11-09');

  // Partial invoicing arithmetic over a real-shaped order.
  const order = {
    id: 'o', number: 'OG-1', currency: 'EUR', status: 'processing', payment_status: 'paid', email: 'b@x',
    items: [{ product_id: 'a', name: 'A', qty: 3, total_cents: 0 }, { product_id: 'b', name: 'B', qty: 1, total_cents: 0 }],
    line_totals: [
      { product_id: 'a', name: 'A', qty: 3, net_cents: 1001, tax_rate_bp: 1900, tax_cents: 190, gross_cents: 1191 },
      { product_id: 'b', name: 'B', qty: 1, net_cents: 500, tax_rate_bp: 700, tax_cents: 35, gross_cents: 535 },
    ],
    shipping_cents: 595, shipping_tax_cents: 95, prices_include_tax: true, total_cents: 1191 + 535 + 595, tax_cents: 190 + 35 + 95, created_at: '', updated_at: '',
  };
  const mk = (id, lines) => R.buildInvoiceRecord({ id, order, seller: {}, buyer: {}, trigger: 'manual', status: 'final', now: '2026-10-26T00:00:00Z', lines });
  const s1 = R.selectInvoiceLines(order, [], { lines: [{ line: 0, qty: 1 }] });
  const i1 = mk('o.inv-1', s1.lines);
  const s2 = R.selectInvoiceLines(order, [i1], { lines: [{ line: 0, qty: 1 }], shipping: true });
  const i2 = mk('o.inv-2', s2.lines);
  const s3 = R.selectInvoiceLines(order, [i1, i2]);
  const i3 = mk('o.inv-3', s3.lines);
  const all = [i1, i2, i3];
  check('P6: three partial invoices add up EXACTLY to the order, net and VAT, every line',
    all.reduce((s, x) => s + x.total_cents, 0) === order.total_cents && all.reduce((s, x) => s + x.tax_cents, 0) === order.tax_cents
    && order.line_totals.every((l, i) => all.flatMap((x) => x.lines).filter((x) => x.kind === 'goods' && x.order_line === i).reduce((s, x) => s + x.net_cents, 0) === l.net_cents));
  check('P6: a share is the line in proportion (1 of 3 of 1001 → 334)', i1.lines[0].net_cents === 334 && i1.lines[0].qty === 1 && !i1.lines.some((l) => l.kind === 'shipping'));
  check('P6: shipping is billed once, where asked', i2.lines.some((l) => l.kind === 'shipping') && !i3.lines.some((l) => l.kind === 'shipping'));
  check('P6: nothing left after → refused; over-asking → refused', !R.selectInvoiceLines(order, all).ok && !R.selectInvoiceLines(order, [i1], { lines: [{ line: 0, qty: 3 }] }).ok
    && !R.selectInvoiceLines(order, [], { lines: [{ line: 9, qty: 1 }] }).ok && !R.selectInvoiceLines(order, [], { lines: [{ line: 0, qty: 1 }, { line: 0, qty: 1 }] }).ok);
  check('P6: remaining counts drafts and final invoices, not a cancelled draft', R.remainingToInvoice(order, [{ ...i1, status: 'cancelled' }]).lines[0].qty === 3
    && R.remainingToInvoice(order, [{ ...i1, status: 'draft' }]).lines[0].qty === 2);
  const legacy = { ...i1, lines: i1.lines.map(({ order_line: _x, ...l }) => l) };
  check('P6: a record from before partial invoicing bills the whole order', R.remainingToInvoice(order, [legacy]).any === false);
  check('P6: a draft is re-frozen for the same part', same(R.selectionOf(i2), { lines: [{ line: 0, qty: 1 }], shipping: true }));

  const ctx = { mode: 'core', noIssuer: true };
  const fin = { id: 'x.inv-1', kind: 'invoice', status: 'final', lines: [], vat: [] };
  check('P7: who takes a core number', R.wantsCoreNumber(fin, [fin], ctx) && !R.wantsCoreNumber(fin, [fin], { ...ctx, mode: 'off' })
    && !R.wantsCoreNumber(fin, [fin], { ...ctx, noIssuer: false }) && !R.wantsCoreNumber({ ...fin, status: 'draft' }, [], ctx)
    && !R.wantsCoreNumber({ ...fin, number: 'X' }, [], ctx) && !R.wantsCoreNumber({ ...fin, issued_externally: { at: 'x', actor: 'u' } }, [], ctx)
    && R.wantsCoreNumber({ ...fin, issuer: { id: '', status: 'declined', attempted_at: 'x' } }, [], { ...ctx, noIssuer: false })
    && !R.wantsCoreNumber({ ...fin, issuer: { id: 'a', status: 'failed', attempted_at: 'x' } }, [], ctx));
  const issuedInv = { ...fin, issuer: { id: 'fin', status: 'issued', attempted_at: 'x' }, number: 'F-1', number_source: 'fin' };
  const memo = { id: 'x.cm-1', kind: 'credit_memo', status: 'final', invoice_record_id: 'x.inv-1', lines: [], vat: [] };
  check('P7: a credit of a sale an ISSUER numbered never takes a core number', !R.wantsCoreNumber(memo, [issuedInv, memo], ctx) && R.wantsCoreNumber(memo, [fin, memo], ctx));
  check('P7: only records a write makes final are numbered — never an old one', R.newlyNumberable([fin], [fin], ctx).length === 0
    && R.newlyNumberable([{ ...fin, status: 'draft' }], [fin], ctx).length === 1 && R.newlyNumberable([], [fin], ctx).length === 1);

  const paidInv = { ...fin, paid_at: 'x' };
  const stornoed = [paidInv, { ...memo, total_cents: 1 }];
  check('P8: lifecycle', R.invoiceLifecycle({ status: 'draft' }, []) === 'draft' && R.invoiceLifecycle(fin, [fin]) === 'issued'
    && R.invoiceLifecycle(paidInv, [paidInv]) === 'paid' && R.invoiceLifecycle(paidInv, stornoed) === 'cancelled'
    && R.invoiceLifecycle({ ...fin, archive_error: { at: 'x', reason: 'r' } }, []) === 'failed'
    && R.invoiceLifecycle({ ...fin, archive_error: { at: 'x', reason: 'r' }, archive: { ref: 'a', sha256: 'b', bytes: 1, at: 'x' } }, []) === 'issued');
  check('P8: a core-numbered record is a document; numbering off is not', R.isIssuedDocument({ ...fin, number: 'N-1', number_source: 'core' }) && !R.isIssuedDocument(fin)
    && R.documentNumberOf({ ...fin, number: 'N-1', number_source: 'core' }) === 'N-1' && R.documentNumberOf({ ...fin, status: 'draft', number: 'N-1', number_source: 'core' }) === null);

  const P = (q) => L.parseInvoiceFilter(new URLSearchParams(q));
  check('P9: the filter', P('status=paid,cancelled&from=2026-01-01&to=2026-12-31&kind=invoice&q= INV ').ok
    && !P('status=open').ok && !P('from=2026-13-40').ok && !P('from=2026-02-01&to=2026-01-01').ok && !P('kind=x').ok
    && P('start_date=2026-01-01').filter?.from === '2026-01-01');
  const row = { id: 'o.cm-1', kind: 'credit_memo', invoice_status: 'issued', number: '=HYPERLINK("x")', number_source: 'core', date: '2026-10-26', due_at: null, paid_at: null,
    order_id: 'o', order_number: 'OG-1', buyer: '+cmd', buyer_tax_id: '', currency: 'EUR', net_cents: 1000, tax_cents: 190, total_cents: 1190, credits: 'INV-1', refund_id: 're_1', archived: true };
  const csv = L.invoiceRowsCsv([row]).split('\r\n')[1];
  check(`P10: CSV amounts of a memo are negative NUMBERS, text cells formula-guarded (${csv})`, csv.includes(',-10.00,-1.90,-11.90,') && csv.startsWith('"\'=HYPERLINK') && csv.includes(',\'+cmd,'));
  check('P10: rowMatches dates are inclusive', L.rowMatches(row, { from: '2026-10-26', to: '2026-10-26' }) && !L.rowMatches(row, { from: '2026-10-27' }) && L.rowMatches(row, { q: 'og-1' }));

  check('P11: an issuer PDF: https or site path; a private ref may not leave the root', same(DOC.cleanIssuerPdf({ url: 'https://x.example/a.pdf' }), { url: 'https://x.example/a.pdf' })
    && DOC.cleanIssuerPdf({ url: 'javascript:alert(1)' }) === undefined && DOC.cleanIssuerPdf({ url: '//evil.example/a.pdf' }) === undefined
    && DOC.cleanIssuerPdf({ private_ref: '../x.pdf' }) === undefined && DOC.cleanIssuerPdf({ private_ref: '/etc/x.pdf' }) === undefined
    && DOC.cleanIssuerPdf({ private_ref: 'finance/a.txt' }) === undefined && same(DOC.cleanIssuerPdf({ private_ref: 'finance/2026/a.pdf' }), { private_ref: 'finance/2026/a.pdf' }));
  check('P11: an archive ref names its year and a safe id', DOC.archiveRefOf({ id: 'o/1.inv-2', finalised_at: '2026-01-02T00:00:00Z' }) === 'invoices/2026/o_1.inv-2.pdf');
  check('P12: the invoices routes need the ORDERS scope', SC.requiredScopeFor('GET', '/api/admin/invoices') === 'orders:read'
    && SC.requiredScopeFor('PATCH', '/api/admin/invoices/o.inv-1/status') === 'orders:write');
  check('P13: order.refund_issued is a published core event', WH.WEBHOOK_EVENTS.includes('order.refund_issued'));
}

/* ---- per driver ---- */
const tmpRoot = path.join(os.tmpdir(), `astrobaas-invoicing-complete-${process.pid}`);
await fs.mkdir(tmpRoot, { recursive: true });
const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];

async function runChild(driver) {
  const dir = path.join(tmpRoot, driver.name);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  await fs.mkdir(path.join(dir, 'private'), { recursive: true });
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, INVOICING_COMPLETE_CHILD: '1', NODE_ENV: 'test',
      AUTH_SECRET: 'invoicing-complete-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: 'https://shop.example', WEBHOOK_ALLOW_PRIVATE: '1',
      UPLOADS_DIR: path.join(dir, 'uploads'), PRIVATE_UPLOADS_DIR: path.join(dir, 'private'), ...driver.env(dir),
    },
  });
  const line = (run.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) {
    fail++;
    console.error(`✗ [${driver.name}] child produced no result\n${(run.stderr || '').slice(-4000)}\n${(run.stdout || '').slice(-1500)}`);
    return null;
  }
  return JSON.parse(line.slice('__RESULT__'.length));
}

const results = {};
for (const driver of DRIVERS) {
  const r = await runChild(driver);
  if (!r) continue;
  results[driver.name] = r;
  const t = (name, c) => check(`[${driver.name}] ${name}`, c);

  t(`N1: twelve payments at once → twelve numbers, no duplicate, no gap, counter = the last (${j(r.n1)})`,
    r.n1.count === 12 && r.n1.unique === 12 && r.n1.contiguous && r.n1.first === 1 && r.n1.last === 12 && r.n1.counter === 12 && r.n1.pattern);
  t(`N2: eight manual finalisations at once → contiguous after the last (${j(r.n2)})`,
    r.n2.first === r.n2.before + 1 && r.n2.contiguous && r.n2.unique === 8 && r.n2.counter === r.n2.last);
  t(`N3: five creates of one order at once → one invoice, ONE number taken (${j(r.n3)})`, r.n3.ok === 5 && r.n3.invoices === 1 && r.n3.taken === 1);
  t(`N4: another order numbered between read and write → this one takes the next, the counter agrees (${j(r.n4)})`,
    r.n4.fired && r.n4.outerOk && r.n4.innerOk && r.n4.aAfterB && r.n4.counter && r.n4.valueNumber === r.n4.storedNumber);
  t(`N5: the same order written between read and write → the loser takes NO number (${j(r.n5)})`,
    r.n5.fired && r.n5.loserOk && r.n5.loserCreated === false && r.n5.invoices === 1 && r.n5.next);

  t(`S: the starting number lifts the series; lowering it never reuses (${j([r.s.first, r.s.second])})`, r.s.first === 'N-500' && r.s.second === 'N-501');
  t(`S: a credit memo has its own pattern and counter (${j(r.s)})`, r.s.memo === 'GS-0001' && r.s.memoSource === 'core' && r.s.memoCounter === 1);

  t(`I1: partial invoices — over-asking refused; a part, then the rest; nothing left after (${j([r.i1.over, r.i1.p1, r.i1.p2, r.i1.p3, r.i1.invoices, r.i1.remaining])})`,
    r.i1.over === 'conflict' && r.i1.p1 && r.i1.p2 && r.i1.p3 === false && r.i1.invoices === 2 && r.i1.remaining === false);
  t(`I1: together they equal the order to the cent, line by line (${j(r.i1.perLine)})`,
    r.i1.total && r.i1.tax && r.i1.perLine.every((x) => x.every((v) => v === 0)) && same(r.i1.firstLines, [['goods', 0, 1]]) && r.i1.secondShipping);
  t(`I1: consecutive numbers in the shop's pattern (${j(r.i1.numbers)})`, r.i1.consecutive && r.i1.numbers.every((x) => /^RE-\d{4}-\d{5}$/.test(x)));
  t(`I1: due = finalisation + the shop's days; paid at once when the order is (${j([r.i1.due, r.i1.expectDue, r.i1.paid])})`,
    r.i1.due === r.i1.expectDue && same(r.i1.paid, ['paid', 'paid']) && r.i1.paidAt);
  t(`I2: a full refund over two invoices → one memo per invoice, both for the refund, crediting all (${j(r.i2)})`,
    r.i2.memos === 2 && r.i2.sameRefund && r.i2.credited && same(r.i2.targets, r.i2.invoices));
  t(`W: order.refund_issued once per memo, with the payload the contract names (${j(r.i2.hook)})`,
    r.i2.hooks === 2 && same(r.i2.hookMemoIds, r.i2.memoIds) && r.i2.again === 0 && r.i2.hook
    && same(r.i2.hook.keys, ['amount_minor', 'currency', 'memo_amount_minor', 'memo_id', 'memo_number', 'memo_url', 'order_id', 'refund_id'])
    && r.i2.hook.memoSum
    && r.i2.hook.order && r.i2.hook.amount && r.i2.hook.currency === 'EUR' && r.i2.hook.number && r.i2.hook.url);
  t(`I3: an unpaid invoice is issued; "pay" marks it paid; a payment marks one paid by itself (${j(r.i3)})`,
    r.i3.unpaid === 'issued' && same(r.i3.paid, [200, 'paid']) && r.i3.again === 200 && r.i3.lateBefore === 'issued' && r.i3.lateAfter === 'paid' && r.i3.latePaidAt);
  t(`I4: PATCH …/status cancelled → a storno memo; the invoice KEEPS its number; a new one gets a new number (${j(r.i4)})`,
    r.i4.status === 200 && r.i4.life === 'cancelled' && r.i4.kept && r.i4.storno && r.i4.mgr === 403 && r.i4.bad === 422 && r.i4.recreated && r.i4.newNumber);
  t('I4: a numbered document cannot be marked "issued elsewhere" (two documents for one sale)', r.i4.extRefused);

  t(`A1: issued → archived once under invoices/, the file's SHA-256 on the record (${j([r.a1.archived, r.a1.ref, r.a1.fileSha])})`, r.a1.archived && r.a1.ref && r.a1.fileSha);
  t(`A1: the route serves THE ARCHIVE, byte for byte, to staff and to the buyer's token (${j([r.a1.served, r.a1.buyer])})`,
    same(r.a1.served, [200, 'archive', true]) && same(r.a1.buyer, [200, 'archive']));
  t('A1: changing the footer and terms afterwards does not change an issued PDF', r.a1.unchangedAfterTemplate);
  t('A1: the archive is write-once: a second write keeps the first bytes', r.a1.writeOnce);
  t(`A1: a tampered archive is refused (500), never re-rendered (${r.a1.tampered})`, r.a1.tampered === 500);
  t(`A1: the filename carries the number (${r.a1.filename})`, /filename="invoice-RE-\d{4}-\d{5}\.pdf"/.test(r.a1.filename ?? ''));
  t(`A2: an archive failure is VISIBLE — failed, with its reason, on invoice and memo (${j(r.a2)})`,
    r.a2.failed === 'failed' && r.a2.reason && r.a2.memoFailed === 'failed' && r.a2.apiStatus.includes('failed'));
  t(`A2: ...not retried by a later sync (${r.a2.stillFailed} still failed); retried by a person → archived (${j(r.a2.after)})`,
    r.a2.stillFailed === 2 && same(r.a2.fixed, [200, 200]) && r.a2.after.every(([life, arch, err]) => life !== 'failed' && arch && !err));

  t(`A3: an erasure landing mid-archive leaves no archive on the record and no file on disk (${j(r.a3)})`,
    r.a3.fired && r.a3.erased && r.a3.numbered && r.a3.archive === false && r.a3.file === false);
  t(`E1: email by staff: to the buyer, the number in the subject, THE ARCHIVE attached (${j(r.e1)})`,
    r.e1.status === 200 && r.e1.to?.startsWith('ic') && r.e1.subject && same(r.e1.attachment, [r.e1.attachment?.[0], 'application/pdf', true])
    && /^invoice-RE-/.test(r.e1.attachment?.[0] ?? '') && r.e1.admin === 200 && r.e1.sent === 2 && r.e1.sentActor === 'u-admin' && r.e1.mgr === 403);
  t('E1: no email on issue by default', r.e1.autoOff);
  t(`E2: with email on issue on, the invoice and the memo are each sent once, recorded as auto (${j(r.e2)})`,
    r.e2.count === 2 && same(r.e2.kinds, ['credit', 'invoice']) && same(r.e2.recorded, [['auto'], ['auto']]));
  t(`E3: an erased order has nobody to send to (${r.e3.status})`, r.e3.status === 409);

  t(`X: an issuer's number IS the number, with its source; no core number is taken (${j(r.x)})`,
    r.x.number === 'FIN-7' && r.x.source === 'finance' && r.x.issuer === 'issued' && r.x.documentId === 'doc-7' && r.x.noCoreNumber);
  t(`X: its own PDF is served instead of a render, and nothing is archived (${j(r.x.served)})`, r.x.noArchive && same(r.x.served, [200, 'issuer', true]));
  t(`X: a sale core numbered before the issuer: its credit is core numbered too, never sent; "issue" is refused (${j(r.x.core0)})`,
    r.x.core0.memoSource === 'core' && r.x.core0.memoNumber && r.x.core0.memoIssuer === 'declined' && r.x.core0.calls === 0
    && r.x.core0.reissue === 'conflict' && r.x.core0.kept);
  t(`X: number_source defaults to the issuer's id — and an issuer cannot call its number "core"; a URL is redirected to (${j([r.x.defaultSource, r.x.redirect])})`,
    r.x.defaultSource === 'fin-test' && same(r.x.redirect, [302, 'https://issuer.example/doc/8.pdf']));
  t(`X: a private_ref that leaves the root is dropped; core archives its render (${j([r.x.dropped, r.x.archived3, r.x.served3, r.x.number3])})`,
    r.x.dropped && r.x.archived3 && r.x.served3 === 'archive' && r.x.number3 === 'FIN-9');

  t(`L: list, filters, search (${j([r.l.all, r.l.total, r.l.paidCount, r.l.none, r.l.q])})`,
    r.l.all === 200 && r.l.total > 20 && r.l.paidOnly && r.l.paidCount > 0 && r.l.none === 0 && r.l.memosOnly && r.l.cancelled && r.l.q.includes(r.l.qExpect) && r.l.q.every((x) => String(x).includes(r.l.qExpect)));
  t(`L: bad filters → 422; CSV with negative memo amounts (${j([r.l.bad, r.l.csv, r.l.csvNegative])})`,
    same(r.l.bad, [422, 422]) && same(r.l.csv, [200, true, true]) && r.l.csvNegative);
  // An editor holds read_commerce (it reads orders through /api/orders too); the
  // list asks the same capability as every other read of these records.
  t(`L: roles — manager and editor read (read_commerce), anonymous 401; detail names its print view (${j([r.l.roles, r.l.detail])})`,
    same(r.l.roles, [200, 200, 401]) && r.l.detail[0] === 200 && /^\/invoices\/.+\/print$/.test(r.l.detail[1] ?? '') && r.l.detail[2]);

  t(`S2: switching "start again each year" never restarts a count: yearly continues past never, and back (${j(r.s2)})`,
    r.s2.yn === r.s2.neverBefore + 1 && r.s2.zn === r.s2.yn + 1 && r.s2.yearCounter >= r.s2.zn);
  t(`M: migration 17 turns the internal reference into core numbering, one past the last reference (${j(r.m.first)})`,
    same(r.m.first, { pattern: 'REF-{YYYY}-{SEQ}', reset: 'never', start: 4, mode: 'core' }) && r.m.idempotent);
}

{
  const names = Object.keys(results);
  const shape = (r) => j({ n1: r.n1, n3: r.n3, s: r.s, i1: r.i1.perLine, i2: [r.i2.memos, r.i2.hooks], x: [r.x.number, r.x.source], m: r.m.first });
  check(`the three drivers agree (${names.join(', ')})`, names.length === 3 && names.every((n) => shape(results[n]) === shape(results[names[0]])));
}

await fs.rm(tmpRoot, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
