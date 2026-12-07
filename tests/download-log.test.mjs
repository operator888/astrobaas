#!/usr/bin/env node
/**
 * The download log (lib/commerce/download-log.ts) and what was built on it:
 * file sizes, the downloads report and CSV, extend and resend, retention,
 * GDPR, and migration 18.
 *
 * What is proved, and how:
 *
 *  - P: the pure rules — the row builder (UA cap, erased rows carry no
 *    ip/ua, the file's NAME and never its url), the query spec (filters,
 *    newest-first with id tie-break, cursor), report-filter parsing (a bad
 *    filter is an error, never "everything"), retention bounds, extend, the
 *    legacy-row ids.
 *  - S: on ALL THREE drivers, each in its own child process and database,
 *    through the real writers (saveProduct, setOrderStatus, storePrivateFile)
 *    and the real routes:
 *      every outcome is logged with ip/ua as requestClient(locals) gives
 *      them, a forged link and a HEAD are not; no refusal leaks a location;
 *      more than 50 downloads keep more than 50 rows; the order keeps only
 *      the summary; the log never reaches the change feed; the report's
 *      filters, counts, paging, CSV and roles; retention; erasure and
 *      export; migration 18 moving a legacy log once and filling sizes;
 *      size_bytes measured on save; extend; resend through the transport.
 *
 * Run with:  node tests/download-log.test.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, loadTs } from './lib/load.mjs';

const PDF = Buffer.from('%PDF-1.4\n% download-log test file\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
const UA = 'Mozilla/5.0 (DownloadLogTest) ' + 'x'.repeat(600);

/* ---------------------------------------------------------------- child --- */

async function child(M) {
  const { LocalDB, dl, log } = M;
  const out = {};
  const admin = { id: 'u-admin', role: 'admin' };
  const manager = { id: 'u-man', role: 'manager' };
  const sent = [];
  M.setEmailTransport({ name: 'test-capture', async send(msg) { sent.push(msg); } });

  const call = async (fn, { user = null, params = {}, url = 'http://localhost/x', method = 'GET', body } = {}) => {
    const init = { method };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
    const res = await fn({ params, url: new URL(url), locals: { user, ip: '203.0.113.9' }, request: new Request(url, init) });
    const type = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    if (type.includes('json')) { try { json = JSON.parse(buf.toString('utf8')); } catch { /* not json */ } }
    return { status: res.status, headers: res.headers, json, buf, text: buf.toString('utf8') };
  };
  // A buyer's browser: the middleware would put requestClient's answer on
  // locals.client; this builds it with the same resolver.
  const fetchLink = async (href, { ip = '198.51.100.7', ua = UA, method = 'GET' } = {}) => {
    const token = decodeURIComponent(href.split('/api/downloads/')[1]);
    const url = `http://localhost${href.startsWith('/') ? href : new URL(href).pathname}`;
    const request = new Request(url, { method, headers: { 'user-agent': ua } });
    const client = M.resolveRequestClient({ headers: request.headers, viaApiKey: false, address: ip });
    const fn = method === 'HEAD' ? M.headFile : M.downloadFile;
    // locals.ip is deliberately DIFFERENT from the resolved client's address,
    // so a row carrying it would prove the route stopped asking requestClient.
    const res = await fn({ params: { token }, url: new URL(url), locals: { user: null, ip: `limiter:${ip}`, client }, request });
    return { status: res.status, headers: res.headers, text: Buffer.from(await res.arrayBuffer()).toString('utf8') };
  };
  const rowsOf = async (orderId) => (await LocalDB.queryDownloadLog({ order_ids: [orderId], limit: 1000 })).rows;

  const stored = await M.storePrivateFile(PDF, 'Guide.pdf', { purpose: 'product' });
  if (!stored.ok) throw new Error('store failed: ' + stored.error);
  const privateRef = `private:${stored.file.id}`;
  let pn = 0;
  const product = async (over = {}) => {
    pn += 1;
    const r = await M.saveProduct({
      name: `Course ${pn}`, slug: `course-${process.pid}-${pn}`, price_cents: 1000, status: 'active',
      downloadable: true, virtual: true,
      downloads: [{ name: 'Guide (PDF)', url: privateRef }, { name: 'Bonus', url: 'https://cdn.example.com/bonus.zip', size_bytes: 1234 }],
      ...over,
    });
    if (!r.ok) throw new Error('saveProduct failed: ' + r.message);
    return r.value;
  };
  let on = 0;
  const paid = async (prod, over = {}) => {
    on += 1;
    const o = await LocalDB.createOrder({
      number: `DLG-${process.pid}-${on}`, status: 'pending', payment_status: 'pending',
      email: `buyer${on}@example.com`, currency: 'EUR',
      items: [{ product_id: prod.id, name: prod.name, qty: 1, total_cents: 1000 }],
      subtotal_cents: 1000, total_cents: 1000, ...over,
    });
    const r = await M.setOrderStatus(o.id, 'processing', 'test');
    if (!r.ok) throw new Error('setOrderStatus failed: ' + r.message);
    return r.value;
  };
  const links = (o) => dl.buyerDownloads(o, 24);

  /* ---- S1: every outcome is a row; a forged link and a HEAD are not ---- */
  {
    const p = await product({ download_limit: 1 });
    const o = await paid(p);
    const [ent] = links(o);
    const ok = await fetchLink(ent.files[0].href, { ip: '192.0.2.44' });
    const redirect = await fetchLink(ent.files[1].href);
    const limit = await fetchLink(ent.files[0].href);
    const head = await fetchLink(ent.files[1].href, { method: 'HEAD' });
    const forged = await fetchLink('/api/downloads/not-a-token');
    // expired: a second order whose entitlement expired yesterday
    const o2 = await paid(await product({ download_expiry_days: 1 }));
    const href2 = links(o2)[0].files[1].href;
    const e2 = (await LocalDB.getOrder(o2.id)).entitlements;
    await LocalDB.compareAndSetOrderField(o2.id, 'entitlements', e2, e2.map((e) => ({ ...e, expires_at: new Date(Date.now() - 86400000).toISOString() })));
    const expired = await fetchLink(href2);
    // revoked: refunded
    const o3 = await paid(await product());
    const href3 = links(o3)[0].files[1].href;
    await M.setOrderStatus(o3.id, 'refunded', 'test');
    const revoked = await fetchLink(href3);
    // not_available: put on hold after the grant
    const o4 = await paid(await product());
    const href4 = links(o4)[0].files[1].href;
    await LocalDB.updateOrder(o4.id, { status: 'on-hold' });
    const notAvail = await fetchLink(href4);
    // not_found: a correctly signed link for an order that does not exist
    const ghost = dl.makeDownloadToken('no-such-order', { id: 'ent_' + 'c'.repeat(24), expires_at: null }, 0, 3600000);
    const notFound = await fetchLink(dl.downloadPath(ghost));
    // file_missing: the private file is gone from disk
    const lost = await M.storePrivateFile(Buffer.from('%PDF-1.4\nlost\n%%EOF\n'), 'lost.pdf', { purpose: 'product' });
    const o5 = await paid(await product({ downloads: [{ name: 'Lost', url: `private:${lost.file.id}` }] }));
    const href5 = links(o5)[0].files[0].href;
    await fs.rm(path.join(process.env.PRIVATE_UPLOADS_DIR, lost.file.rel), { force: true });
    await fs.rm(path.join(process.env.PRIVATE_UPLOADS_DIR, path.dirname(lost.file.rel), `${lost.file.id}.json`), { force: true });
    const missing = await fetchLink(href5);

    const r1 = (await rowsOf(o.id)).reverse();
    const all = (await LocalDB.queryDownloadLog({ limit: 1000 })).rows;
    const refusalText = [limit, expired, revoked, notAvail, notFound, missing].map((x) => x.text).join('\n');
    out.s1 = {
      statuses: [ok.status, redirect.status, limit.status, head.status, forged.status],
      rows: r1.map((r) => [r.outcome, r.file ?? null, r.file_index ?? null, r.delivery ?? null, r.bytes ?? null]),
      ip: r1.map((r) => r.ip ?? null),
      uaLen: r1.map((r) => (r.ua ?? '').length),
      uaStarts: r1[0]?.ua?.startsWith('Mozilla/5.0 (DownloadLogTest)') ?? false,
      line: r1[0]?.line, product: r1[0]?.product_id === p.id, ent: r1[0]?.entitlement_id === o.entitlements[0].id,
      pdfLen: PDF.length,
      outcomes: {
        expired: (await rowsOf(o2.id)).map((r) => r.outcome),
        revoked: (await rowsOf(o3.id)).map((r) => r.outcome),
        notAvail: (await rowsOf(o4.id)).map((r) => r.outcome),
        notFound: (await rowsOf('no-such-order')).map((r) => r.outcome),
        missing: (await rowsOf(o5.id)).map((r) => [r.outcome, r.file]),
      },
      notAvailReason: JSON.parse(notAvail.text)?.error?.reason, notFoundReason: JSON.parse(notFound.text)?.error?.reason,
      forgedLogged: all.some((r) => r.order_id === 'not-a-token'),
      leaks: [refusalText.includes(stored.file.id), refusalText.includes(lost.file.id), refusalText.includes('cdn.example.com'),
        JSON.stringify(all).includes('private:pf_'), JSON.stringify(all).includes('cdn.example.com')],
      summary: (await LocalDB.getOrder(o.id)).entitlements[0],
    };
    out.s1.summary = { count: out.s1.summary.download_count, files: out.s1.summary.file_counts, last: typeof out.s1.summary.last_download_at, log: out.s1.summary.log ?? null };
  }

  /* ---- S2: not capped at 50 ---- */
  {
    const p = await product({ download_limit: 0 });
    const o = await paid(p);
    const href = links(o)[0].files[1].href;
    for (let i = 0; i < 60; i++) await fetchLink(href, { ip: `192.0.2.${i + 1}` });
    const rows = await rowsOf(o.id);
    out.s2 = { rows: rows.length, count: (await LocalDB.getOrder(o.id)).entitlements[0].download_count, distinctIps: new Set(rows.map((r) => r.ip)).size, orderId: o.id };
  }

  /* ---- S3: the log never reaches the change feed, nor a custom entity ---- */
  {
    // With snapshots: an order snapshot is in the feed after every counted
    // download, so this also proves the log did not ride along on the order.
    const page = await LocalDB.getContentChangesPage({ limit: 1000, snapshots: true });
    const text = JSON.stringify(page);
    out.s3 = {
      ua: text.includes('DownloadLogTest'), dlg: /dlg_[0-9a-f]{24}/.test(text),
      n: page.items.length,
      types: [...new Set(page.items.map((c) => c.entity_type))],
      custom: ((await LocalDB.getCustomEntities?.('downloadLog')) ?? []).length,
    };
  }

  /* ---- S4: the report — filters, counts, paging, CSV, roles ---- */
  {
    const base = 'http://localhost/api/orders/downloads';
    const q = (s) => call(M.downloadReport, { user: admin, url: `${base}${s}` });
    const all = await q('?limit=1000');
    const s2order = out.s2.orderId;
    const byOrder = await q(`?order=${encodeURIComponent((await LocalDB.getOrder(s2order)).number)}&limit=1000`);
    const byOutcome = await q('?outcome=limit_reached');
    const byCustomer = await q(`?customer=${encodeURIComponent((await LocalDB.getOrder(s2order)).email.toUpperCase())}`);
    const nobody = await q('?customer=nobody@example.com');
    const firstRow = all.json.data[0];
    const byProduct = await q(`?product_id=${encodeURIComponent(firstRow.product_id)}&limit=1000`);
    const future = await q('?from=2999-01-01');
    const today = new Date().toISOString().slice(0, 10);
    const toToday = await q(`?to=${today}&limit=1000`);
    const bad = await Promise.all(['?from=yesterday', '?outcome=nope', '?cursor=zzz'].map(q));
    // Paging: 25 at a time, every row exactly once.
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const r = await q(`?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...r.json.data.map((x) => x.id));
      cursor = r.json.meta.next_cursor;
      pages += 1;
    } while (cursor && pages < 50);
    const csv = await q('?format=csv');
    const csvLines = csv.text.trim().split('\r\n');
    const mgr = await call(M.downloadReport, { user: manager, url: `${base}` });
    const author = await call(M.downloadReport, { user: { id: 'u-a', role: 'author' }, url: `${base}` });
    const anon = await call(M.downloadReport, { url: `${base}` });
    out.s4 = {
      total: all.json.meta.total, n: all.json.data.length,
      sumCounts: Object.values(all.json.meta.counts).reduce((a, b) => a + b, 0),
      newestFirst: all.json.data.every((r, i, a) => i === 0 || a[i - 1].at >= r.at),
      enriched: [typeof firstRow.order_number, typeof firstRow.item],
      byOrder: [byOrder.json.data.length, byOrder.json.data.every((r) => r.order_id === s2order)],
      byOutcome: byOutcome.json.data.map((r) => r.outcome),
      byCustomer: [byCustomer.json.meta.total, byCustomer.json.data.every((r) => r.order_id === s2order)],
      nobody: nobody.json.meta.total,
      byProduct: byProduct.json.data.every((r) => r.product_id === firstRow.product_id) && byProduct.json.data.length > 0,
      future: future.json.meta.total, toToday: toToday.json.meta.total,
      bad: bad.map((r) => [r.status, r.json?.error?.reason]),
      paging: [seen.length, new Set(seen).size, pages],
      csv: {
        status: csv.status, type: csv.headers.get('content-type'), disp: csv.headers.get('content-disposition'),
        header: csvLines[0], rows: csvLines.length - 1,
        leaks: csv.text.includes('private:pf_') || csv.text.includes('cdn.example.com'),
      },
      roles: [mgr.status, author.status, anon.status],
    };
    // A User-Agent that a spreadsheet would run is defused in the CSV.
    const p = await product();
    const o = await paid(p);
    await fetchLink(links(o)[0].files[1].href, { ua: '=HYPERLINK("http://evil.test","x")' });
    const csv2 = await q(`?format=csv&order=${encodeURIComponent(o.id)}`);
    out.s4.formula = csv2.text.includes(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
  }

  /* ---- S5: retention ---- */
  {
    const p = await product();
    const o = await paid(p);
    const mk = (days, id) => ({ id, at: new Date(Date.now() - days * 86400000).toISOString(), order_id: o.id, outcome: 'success', ip: '192.0.2.1' });
    await LocalDB.appendDownloadLog(mk(800, 'dlg_' + '1'.repeat(24)));
    await LocalDB.appendDownloadLog(mk(400, 'dlg_' + '2'.repeat(24)));
    await LocalDB.appendDownloadLog(mk(10, 'dlg_' + '3'.repeat(24)));
    const dup = await LocalDB.appendDownloadLog(mk(10, 'dlg_' + '3'.repeat(24)));
    const first = await log.sweepDownloadLog(Date.now(), { force: true });
    const afterDefault = (await rowsOf(o.id)).map((r) => r.id.slice(4, 5));
    const throttled = await log.sweepDownloadLog(Date.now());
    await LocalDB.updateSetting(log.DOWNLOAD_LOG_SETTING_KEYS.retentionDays, 365);
    const second = await log.sweepDownloadLog(Date.now(), { force: true });
    const after365 = (await rowsOf(o.id)).map((r) => r.id.slice(4, 5));
    await LocalDB.updateSetting(log.DOWNLOAD_LOG_SETTING_KEYS.retentionDays, 1); // clamped to 30
    await log.sweepDownloadLog(Date.now(), { force: true });
    const afterClamp = (await rowsOf(o.id)).map((r) => r.id.slice(4, 5));
    await LocalDB.updateSetting(log.DOWNLOAD_LOG_SETTING_KEYS.retentionDays, 730);
    out.s5 = { dup, first: first.purged >= 1, afterDefault, throttled: throttled.purged, second: second.purged >= 1, after365, afterClamp, count: (await LocalDB.getOrder(o.id)).entitlements[0].download_count };
  }

  /* ---- S6: GDPR — export carries the rows; erasure keeps them without ip/ua; a later attempt stores none ---- */
  {
    const p = await product();
    const o = await paid(p, { email: 'gdpr-log@example.com' });
    const href = links(o)[0].files[1].href;
    await fetchLink(href, { ip: '203.0.113.201' });
    await fetchLink(href, { ip: '203.0.113.202' });
    const exported = await M.collectSubjectData('gdpr-log@example.com');
    const report = await M.eraseSubject('gdpr-log@example.com');
    const rows = await rowsOf(o.id);
    await fetchLink(href, { ip: '203.0.113.203' });
    const later = (await rowsOf(o.id)).find((r) => !rows.some((x) => x.id === r.id));
    out.s6 = {
      exported: exported.downloads?.length, exportedIp: JSON.stringify(exported.downloads).includes('203.0.113.201'),
      scrubbed: report.downloadLogScrubbed, kept: rows.length,
      noIp: rows.every((r) => r.ip === undefined && r.ua === undefined && typeof r.erased_at === 'string'),
      count: (await LocalDB.getOrder(o.id)).entitlements[0].download_count,
      later: later ? [later.outcome, later.ip ?? null, later.ua ?? null] : null,
      note: report.notes.some((n) => n.includes('download record')),
    };
  }

  /* ---- S7: migration 18 — a legacy on-order log moves once; sizes are filled ---- */
  {
    const p = await product();
    // A product saved before size_bytes existed: strip it as an old row would be.
    await LocalDB.updateProduct(p.id, { downloads: [{ name: 'Guide (PDF)', url: privateRef }, { name: 'Bonus', url: 'https://cdn.example.com/bonus.zip' }] });
    const o = await paid(p);
    const ents = (await LocalDB.getOrder(o.id)).entitlements;
    const legacy = ents.map((e) => ({
      ...e, files: e.files.map(({ size_bytes: _s, ...f }) => f),
      log: [
        { at: '2026-01-02T10:00:00.000Z', file: 'Guide (PDF)', ip: '192.0.2.77' },
        { at: '2026-01-03T10:00:00.000Z', file: 'Bonus', ip: '192.0.2.78' },
      ],
    }));
    await LocalDB.compareAndSetOrderField(o.id, 'entitlements', ents, legacy);
    const mig = M.MIGRATIONS.find((m) => m.version === 18);
    await mig.up(LocalDB);
    const rows1 = await rowsOf(o.id);
    const after = (await LocalDB.getOrder(o.id)).entitlements[0];
    await mig.up(LocalDB);
    const rows2 = await rowsOf(o.id);
    const prod = await LocalDB.getProduct(p.id);
    out.s7 = {
      name: mig?.name, rows: rows1.length, again: rows2.length,
      moved: rows1.map((r) => [r.outcome, r.source, r.file, r.ip, r.file_index]).sort(),
      orderLog: after.log ?? null, last: after.last_download_at,
      frozenSize: after.files.map((f) => f.size_bytes ?? null),
      productSize: prod.downloads.map((f) => f.size_bytes ?? null),
    };
  }

  /* ---- S8: size_bytes on save — measured, kept, never outside the uploads dir ---- */
  {
    await fs.writeFile(path.join(process.env.UPLOADS_DIR, 'own.pdf'), Buffer.alloc(4321, 1));
    const p = await product({ downloads: [
      { name: 'Private', url: privateRef, size_bytes: 1 },
      { name: 'Own', url: '/uploads/own.pdf' },
      { name: 'Remote', url: 'https://cdn.example.com/r.zip', size_bytes: 777 },
      { name: 'Escape', url: '/uploads/../db.json' },
    ] });
    // An admin-form save sends "name | url" lines, no sizes.
    const r = await M.saveProduct({ downloads: [
      { name: 'Private', url: privateRef }, { name: 'Own', url: '/uploads/own.pdf' },
      { name: 'Remote', url: 'https://cdn.example.com/r.zip' }, { name: 'Escape', url: '/uploads/../db.json' },
    ] }, p.id);
    const sizes = r.value.downloads.map((d) => d.size_bytes ?? null);
    const o = await paid(r.value);
    const buyer = links(o)[0].files.map((f) => f.size_bytes ?? null);
    const pub = await call(M.listProductsRoute, { url: `http://localhost/api/products?search=${encodeURIComponent(p.name)}` });
    const pubP = (pub.json?.data ?? []).find((x) => x.id === p.id);
    out.s8 = {
      first: p.downloads.map((d) => d.size_bytes ?? null), sizes, buyer, pdf: PDF.length,
      pub: pubP ? [pubP.downloads?.map((d) => d.size_bytes ?? null), JSON.stringify(pubP.downloads).includes('url')] : null,
    };
  }

  /* ---- S9: extend ---- */
  {
    const p = await product({ download_limit: 1, download_expiry_days: 10 });
    const o = await paid(p);
    const eid = o.entitlements[0].id;
    const before = o.entitlements[0];
    const post = (body, user = admin) => call(M.postOrderDownloads, { user, params: { id: o.id }, method: 'POST', body });
    const ext = await post({ action: 'extend', entitlement_id: eid, days: 5, downloads: 2 });
    const e1 = ext.json?.data?.entitlements?.[0];
    // An expired one extends from NOW.
    const ents = (await LocalDB.getOrder(o.id)).entitlements;
    await LocalDB.compareAndSetOrderField(o.id, 'entitlements', ents, ents.map((e) => ({ ...e, expires_at: new Date(Date.now() - 30 * 86400000).toISOString() })));
    const ext2 = await post({ action: 'extend', entitlement_id: eid, days: 3 });
    const e2 = ext2.json?.data?.entitlements?.[0];
    const bad = await Promise.all([
      post({ action: 'extend', entitlement_id: eid }),
      post({ action: 'extend', entitlement_id: eid, days: 0 }),
      post({ action: 'extend', entitlement_id: eid, downloads: 'lots' }),
      post({ action: 'extend', entitlement_id: eid, days: 99999 }),
    ]);
    const mgr = await post({ action: 'extend', entitlement_id: eid, days: 1 }, manager);
    // Unlimited/never-expiring: nothing to extend there; 200 and unchanged.
    const p2 = await product({ download_limit: 0, download_expiry_days: 0 });
    const o2 = await paid(p2);
    const noop = await call(M.postOrderDownloads, { user: admin, params: { id: o2.id }, method: 'POST', body: { action: 'extend', entitlement_id: o2.entitlements[0].id, days: 5, downloads: 5 } });
    const audits = (await LocalDB.getAuditEvents({ action: 'order.downloads.update' })) ?? [];
    out.s9 = {
      ext: ext.status,
      days1: Math.round((Date.parse(e1.expires_at) - Date.parse(before.expires_at)) / 86400000), limit1: e1.download_limit,
      days2: Math.round((Date.parse(e2.expires_at) - Date.now()) / 86400000),
      bad: bad.map((r) => [r.status, r.json?.error?.reason]), mgr: mgr.status,
      noop: [noop.status, noop.json?.data?.entitlements?.[0]?.expires_at ?? null, noop.json?.data?.entitlements?.[0]?.download_limit ?? null],
      audited: audits.some((a) => a.metadata?.action === 'extend' && a.metadata?.days === 5 && a.metadata?.downloads === 2),
    };
  }

  /* ---- S10: resend — through the transport, a fresh receipt link, never a counted link ---- */
  {
    const p = await product();
    const o = await paid(p, { email: 'resend@example.com' });
    const post = (id, user = admin) => call(M.postOrderDownloads, { user, params: { id }, method: 'POST', body: { action: 'resend' } });
    const noSite = await post(o.id);
    await LocalDB.updateSetting('public_site_url', 'https://shop.example.com');
    const before = sent.length;
    const ok = await post(o.id);
    const delivered = sent.length - before;
    const msg = sent[sent.length - 1];
    const body = `${msg?.text ?? ''}\n${msg?.html ?? ''}`;
    const mgr = await post(o.id, manager);
    const missing = await post('no-such-order');
    // Nothing active: a refunded order has nothing to send.
    const o2 = await paid(p, { email: 'resend2@example.com' });
    await M.setOrderStatus(o2.id, 'refunded', 'test');
    const inactive = await post(o2.id);
    // The per-recipient hourly budget (5) covers resends too.
    const burst = [];
    for (let i = 0; i < 6; i++) burst.push((await post(o.id)).status);
    await LocalDB.updateSetting('public_site_url', '');
    out.s10 = {
      noSite: noSite.status, ok: [ok.status, ok.json?.data?.sent], delivered,
      to: msg?.to, receipt: body.includes('https://shop.example.com/receipt?') && body.includes('#downloads'),
      counted: body.includes('/api/downloads/'), again: /again/.test(msg?.text ?? ''),
      mgr: mgr.status, missing: missing.status, inactive: inactive.status, burst,
    };
  }

  /* ---- S12: refusals are throttled per entitlement and outcome; getOrdersByIds ---- */
  {
    const p = await product({ download_limit: 1 });
    const o = await paid(p);
    const href = links(o)[0].files[1].href;
    for (let i = 0; i < 26; i++) await fetchLink(href, { ip: `198.18.0.${i + 1}` });
    const rows = await rowsOf(o.id);
    const byIds = await LocalDB.getOrdersByIds([o.id, out.s2.orderId, 'no-such-order', o.id]);
    out.s12 = {
      success: rows.filter((r) => r.outcome === 'success').length,
      refused: rows.filter((r) => r.outcome === 'limit_reached').length,
      count: (await LocalDB.getOrder(o.id)).entitlements[0].download_count,
      byIds: byIds.map((x) => x.id).sort(), want: [o.id, out.s2.orderId].sort(),
    };
  }

  /* ---- S13: a customer filter that would be cut is a 400, never a silent cut ---- */
  {
    const email = 'many@example.com';
    for (let i = 0; i < 501; i++) {
      await LocalDB.createOrder({
        number: `MANY-${process.pid}-${i}`, status: 'completed', payment_status: 'paid', email, currency: 'EUR',
        items: [], subtotal_cents: 0, total_cents: 0,
        entitlements: [{ id: `ent_${String(i).padStart(24, '0')}`, line: 0, product_id: 'p', name: 'x', files: [], download_limit: null, download_count: 0, expires_at: null, granted_at: '2026-01-01T00:00:00.000Z' }],
      });
    }
    const r = await call(M.downloadReport, { user: admin, url: `http://localhost/api/orders/downloads?customer=${encodeURIComponent(email)}` });
    const csv = await call(M.downloadReport, { user: admin, url: `http://localhost/api/orders/downloads?format=csv&customer=${encodeURIComponent(email)}` });
    out.s13 = { status: r.status, reason: r.json?.error?.reason, csv: csv.status };
  }

  /* ---- S11: the per-order history on the staff route ---- */
  {
    const r = await call(M.getOrderDownloads, { user: manager, params: { id: out.s2.orderId }, url: `http://localhost/api/orders/${out.s2.orderId}/downloads?log_limit=25` });
    const r2 = await call(M.getOrderDownloads, { user: manager, params: { id: out.s2.orderId }, url: `http://localhost/api/orders/${out.s2.orderId}/downloads?log_limit=25&log_cursor=${encodeURIComponent(r.json.data.log_next_cursor)}` });
    const bad = await call(M.getOrderDownloads, { user: manager, params: { id: out.s2.orderId }, url: `http://localhost/api/orders/${out.s2.orderId}/downloads?log_cursor=zzz` });
    out.s11 = {
      status: r.status, n: r.json.data.log.length, next: typeof r.json.data.log_next_cursor,
      page2: r2.json.data.log.length, overlap: r2.json.data.log.some((x) => r.json.data.log.some((y) => y.id === x.id)),
      ua: typeof r.json.data.log[0].ua, bad: bad.status,
    };
  }

  return out;
}

if (process.env.DL_LOG_CHILD) {
  const M = await loadTs('tests/fixtures/download-log-entry.ts', 'dllog');
  await M.LocalDB.init();
  const result = await child(M);
  console.log('__RESULT__' + JSON.stringify(result));
  process.exit(0);
}

/* --------------------------------------------------------------- parent --- */
let pass = 0;
let fail = 0;
const check = (n, c) => { if (c) pass++; else { fail++; console.error(`✗ ${n}`); } };
const j = JSON.stringify;
const same = (a, b) => j(a) === j(b);

/* ---- P: pure rules ---- */
{
  const L = await loadTs('src/lib/commerce/download-log-rows.ts', 'dllogpure');
  const Q = await loadTs('src/core/download-log-query.ts', 'dllogq');
  const D = await loadTs('src/lib/commerce/download-entitlements.ts', 'dllogent');
  const ent = { id: 'ent_' + 'a'.repeat(24), line: 2, product_id: 'p1', files: [{ name: 'Guide', url: 'private:pf_0123456789abcdef0123' }] };
  const row = L.buildDownloadLogRow({ orderId: 'o1', outcome: 'success', entitlement: ent, fileIndex: 0, client: { ip: '192.0.2.1', ua: 'U\r\nA' + 'y'.repeat(700) }, bytes: 99.7, delivery: 'stream', now: Date.parse('2026-05-01T00:00:00Z') });
  check(`P1: a row carries time, order, line, product, file NAME, outcome, ip, capped ua, bytes (${j({ ...row, ua: row.ua?.length })})`,
    /^dlg_[0-9a-f]{24}$/.test(row.id) && row.at === '2026-05-01T00:00:00.000Z' && row.order_id === 'o1' && row.line === 2 && row.product_id === 'p1'
    && row.file === 'Guide' && row.file_index === 0 && row.ip === '192.0.2.1' && row.ua.length === 512 && !/[\r\n]/.test(row.ua) && row.bytes === 99 && row.delivery === 'stream');
  check('P1: never the url or the private id', !j(row).includes('private:') && !j(row).includes('pf_'));
  const erased = L.buildDownloadLogRow({ orderId: 'o1', outcome: 'not_found', client: { ip: '192.0.2.1', ua: 'x' }, erased: true });
  check('P2: an erased order\'s attempt stores no ip and no ua', erased.ip === undefined && erased.ua === undefined && erased.outcome === 'not_found');
  check('P3: retention default 730, clamped to 30..3650, junk is the default',
    L.resolveLogRetentionDays({}) === 730 && L.resolveLogRetentionDays({ downloads_log_retention_days: 1 }) === 30
    && L.resolveLogRetentionDays({ downloads_log_retention_days: 99999 }) === 3650 && L.resolveLogRetentionDays({ downloads_log_retention_days: 'x' }) === 730
    && L.DOWNLOAD_LOG_SETTING_KEYS.retentionDays === 'downloads_log_retention_days');
  const rows = [
    { id: 'dlg_b', at: '2026-01-01T00:00:00.000Z', order_id: 'o1', outcome: 'success', product_id: 'p1' },
    { id: 'dlg_a', at: '2026-01-01T00:00:00.000Z', order_id: 'o1', outcome: 'expired', product_id: 'p1' },
    { id: 'dlg_c', at: '2026-01-02T00:00:00.000Z', order_id: 'o2', outcome: 'success', product_id: 'p2' },
  ];
  const pg = Q.pageDownloadLog(rows, { limit: 2 });
  check(`P4: newest first, ties broken by id; a cursor continues exactly (${j(pg)})`,
    same(pg.rows.map((r) => r.id), ['dlg_c', 'dlg_b']) && same(Q.pageDownloadLog(rows, { limit: 2, after: Q.decodeLogCursor(pg.next_cursor) }).rows.map((r) => r.id), ['dlg_a']));
  check('P4: filters — order_ids (empty matches nothing), product, outcome, from inclusive, to exclusive',
    Q.pageDownloadLog(rows, { order_ids: [] }).rows.length === 0 && Q.pageDownloadLog(rows, { order_ids: ['o2'] }).rows.length === 1
    && Q.pageDownloadLog(rows, { product_id: 'p1', outcome: 'expired' }).rows.length === 1
    && Q.pageDownloadLog(rows, { from: '2026-01-02T00:00:00.000Z' }).rows.length === 1
    && Q.pageDownloadLog(rows, { to: '2026-01-02T00:00:00.000Z' }).rows.length === 2);
  check('P4: a junk cursor decodes to null', Q.decodeLogCursor('zzz') === null && Q.decodeLogCursor(42) === null);
  const f = L.parseReportFilters(new URLSearchParams('from=2026-01-01&to=2026-01-31&outcome=revoked&customer=A@B.C&limit=5000'));
  check(`P5: report filters — a bare "to" date is inclusive of that day; limit clamped (${j(f)})`,
    f.errors.length === 0 && f.filters.from === '2026-01-01T00:00:00.000Z' && f.filters.to === '2026-02-01T00:00:00.000Z'
    && f.filters.outcome === 'revoked' && f.filters.customer === 'A@B.C' && f.filters.limit === 1000);
  const bad = L.parseReportFilters(new URLSearchParams('from=soon&to=later&outcome=maybe&cursor=zzz'));
  check(`P5: every unusable filter is an error, never dropped (${j(bad.errors)})`, bad.errors.length === 4);
  const e = { id: 'ent_' + 'a'.repeat(24), download_limit: 3, expires_at: '2026-01-10T00:00:00.000Z' };
  const now = Date.parse('2026-01-01T00:00:00Z');
  check('P6: extend adds days to the later of now and the expiry, and downloads to the limit',
    D.extendedEntitlement(e, { days: 5, downloads: 2 }, now).expires_at === '2026-01-15T00:00:00.000Z'
    && D.extendedEntitlement(e, { downloads: 2 }, now).download_limit === 5
    && D.extendedEntitlement(e, { days: 5 }, Date.parse('2026-02-01T00:00:00Z')).expires_at === '2026-02-06T00:00:00.000Z');
  check('P6: nothing to extend on an unlimited / never-expiring entitlement',
    same(D.extendedEntitlement({ ...e, download_limit: null, expires_at: null }, { days: 5, downloads: 2 }, now), { ...e, download_limit: null, expires_at: null }));
  const legacyEnt = { id: 'ent_' + 'b'.repeat(24), line: 0, product_id: 'p', files: [{ name: 'A', url: 'x' }, { name: 'B', url: 'y' }], log: [{ at: '2026-01-01T00:00:00Z', file: 'B', ip: '1.2.3.4' }] };
  const lr = L.legacyLogRows('o9', legacyEnt);
  check(`P7: a legacy entry becomes a success row with a DETERMINISTIC id (${j(lr)})`,
    lr.length === 1 && lr[0].id === L.legacyLogRows('o9', legacyEnt)[0].id && lr[0].file_index === 1 && lr[0].source === 'migration' && lr[0].ip === '1.2.3.4');
  const email = D.buildDownloadsReadyEmail({ email: 'b@example.com', number: 'N1', id: 'o' }, [{ ...e, name: 'Book', files: [{ name: 'f', url: 'x' }] }], { receiptLink: 'https://s.test/receipt?token=t', resend: true });
  check('P8: the resend email says so and links to the receipt, never a counted link',
    /again/.test(email.text) && email.text.includes('#downloads') && !email.text.includes('/api/downloads/'));
}

/* ---- per driver ---- */
const tmpRoot = path.join(os.tmpdir(), `astrobaas-dl-log-${process.pid}`);
await fs.mkdir(tmpRoot, { recursive: true });

const DRIVERS = [
  { name: 'lowdb', env: (d) => ({ DB_PATH: path.join(d, 'db.json') }) },
  { name: 'libsql', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}` }) },
  { name: 'relational', env: (d) => ({ DATABASE_URL: `file:${path.join(d, 'db.sqlite')}`, DATABASE_DRIVER: 'relational' }) },
];

async function runChild(driver) {
  const dir = path.join(tmpRoot, driver.name);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, DL_LOG_CHILD: '1', NODE_ENV: 'test',
      AUTH_SECRET: 'download-log-secret-0123456789abcdef',
      STAGING: '', ASTROBAAS_STAGING: '', RATE_LIMIT_STORE: '', SITE_URL: '', EMAIL_TRANSPORT: '', SMTP_HOST: '',
      UPLOADS_DIR: path.join(dir, 'uploads'), PRIVATE_UPLOADS_DIR: path.join(dir, 'private'), ...driver.env(dir),
    },
  });
  const line = (run.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) {
    fail++;
    console.error(`✗ [${driver.name}] child produced no result\n${(run.stderr || '').slice(-3000)}`);
    return null;
  }
  return JSON.parse(line.slice('__RESULT__'.length));
}

for (const driver of DRIVERS) {
  const r = await runChild(driver);
  if (!r) continue;
  const t = (n, c) => check(`[${driver.name}] ${n}`, c);

  t(`S1: stream 200, redirect 302, limit 403, HEAD 204, forged 403 (${j(r.s1.statuses)})`, same(r.s1.statuses, [200, 302, 403, 204, 403]));
  t(`S1: three rows for three GETs — success (stream, bytes), success (redirect), limit_reached (${j(r.s1.rows)})`,
    same(r.s1.rows, [['success', 'Guide (PDF)', 0, 'stream', r.s1.pdfLen], ['success', 'Bonus', 1, 'redirect', null], ['limit_reached', 'Guide (PDF)', 0, null, null]]));
  t(`S1: the address is requestClient's, per request (${j(r.s1.ip)})`, same(r.s1.ip, ['192.0.2.44', '198.51.100.7', '198.51.100.7']));
  t(`S1: the User-Agent is stored, capped at 512 (${j(r.s1.uaLen)})`, same(r.s1.uaLen, [512, 512, 512]) && r.s1.uaStarts);
  t('S1: line, product and entitlement are on the row', r.s1.line === 0 && r.s1.product && r.s1.ent);
  t(`S1: expired, revoked (refund), not_available (on hold), not_found (no such order), file_missing are each logged (${j(r.s1.outcomes)})`,
    same(r.s1.outcomes.expired, ['expired']) && same(r.s1.outcomes.revoked, ['revoked']) && same(r.s1.outcomes.notAvail, ['not_available'])
    && same(r.s1.outcomes.notFound, ['not_found']) && same(r.s1.outcomes.missing, [['file_missing', 'Lost']]));
  t(`S1: the buyer reads not_available for both a missing and an unpaid order (${r.s1.notAvailReason}/${r.s1.notFoundReason})`,
    r.s1.notAvailReason === 'downloads.not_available' && r.s1.notFoundReason === 'downloads.not_available');
  t('S1: a forged link writes no row', r.s1.forgedLogged === false);
  t(`S1: no refusal and no log row names a file's location (${j(r.s1.leaks)})`, r.s1.leaks.every((x) => x === false));
  t(`S1: the order keeps the summary only — counts and last_download_at, no on-order log (${j(r.s1.summary)})`,
    r.s1.summary.count === 2 && same(r.s1.summary.files, [1, 1]) && r.s1.summary.last === 'string' && r.s1.summary.log === null);

  t(`S2: 60 downloads → 60 rows, not the newest 50 (${j(r.s2)})`, r.s2.rows === 60 && r.s2.count === 60 && r.s2.distinctIps === 60);
  t(`S3: no log row, id or User-Agent in the change feed; no custom entity (${j(r.s3)})`,
    r.s3.n > 0 && r.s3.types.includes('order') && r.s3.ua === false && r.s3.dlg === false && r.s3.custom === 0 && r.s3.types.every((x) => x !== 'downloadLog'));

  t(`S4: the report lists every row newest first; counts add up (${r.s4.total}/${r.s4.n}/${r.s4.sumCounts})`,
    r.s4.total === r.s4.n && r.s4.total === r.s4.sumCounts && r.s4.total > 60 && r.s4.newestFirst);
  t(`S4: rows carry the order number and the line's name (${j(r.s4.enriched)})`, same(r.s4.enriched, ['string', 'string']));
  t(`S4: filter by order NUMBER (${j(r.s4.byOrder)}), outcome (${j(r.s4.byOutcome)})`,
    same(r.s4.byOrder, [60, true]) && r.s4.byOutcome.length >= 1 && r.s4.byOutcome.every((x) => x === 'limit_reached'));
  t(`S4: filter by customer email, case-insensitively (${j(r.s4.byCustomer)}); an unknown customer matches nothing (${r.s4.nobody})`,
    same(r.s4.byCustomer, [60, true]) && r.s4.nobody === 0);
  t(`S4: filter by product and date (${r.s4.byProduct}, future ${r.s4.future}, to today ${r.s4.toToday})`,
    r.s4.byProduct === true && r.s4.future === 0 && r.s4.toToday === r.s4.total);
  t(`S4: an unusable filter is 400 downloads.invalid_filter (${j(r.s4.bad)})`, r.s4.bad.every(([s, why]) => s === 400 && why === 'downloads.invalid_filter'));
  t(`S4: paging by cursor returns every row exactly once (${j(r.s4.paging)})`, r.s4.paging[0] === r.s4.total && r.s4.paging[1] === r.s4.total && r.s4.paging[2] > 1);
  t(`S4: CSV — text/csv attachment, the documented header, one line per row, no locations (${j(r.s4.csv)})`,
    r.s4.csv.status === 200 && /^text\/csv/.test(r.s4.csv.type) && /^attachment;/.test(r.s4.csv.disp)
    && r.s4.csv.header === 'at,outcome,order_number,order_id,item,product_id,line,file,bytes,delivery,ip,ua,entitlement_id,source'
    && r.s4.csv.rows === r.s4.total && r.s4.csv.leaks === false);
  t('S4: a formula in a User-Agent is defused in the CSV', r.s4.formula === true);
  t(`S4: a manager reads it; an author is 403; anonymous 401 (${j(r.s4.roles)})`, same(r.s4.roles, [200, 403, 401]));

  t(`S5: retention — 730 days purges the 800-day row only (${j(r.s5.afterDefault)}); a duplicate id is not inserted (${r.s5.dup})`,
    r.s5.first && r.s5.afterDefault.includes('2') && r.s5.afterDefault.includes('3') && !r.s5.afterDefault.includes('1') && r.s5.dup === false);
  t(`S5: the purge is throttled (${r.s5.throttled}); 365 days purges the 400-day row (${j(r.s5.after365)}); 1 is clamped to 30 (${j(r.s5.afterClamp)})`,
    r.s5.throttled === 0 && r.s5.second && !r.s5.after365.includes('2') && r.s5.after365.includes('3') && r.s5.afterClamp.includes('3'));

  t(`S6: the subject export carries the download rows with their IPs (${r.s6.exported}, ${r.s6.exportedIp})`, r.s6.exported === 2 && r.s6.exportedIp);
  t(`S6: erasure keeps every row, removes ip and ua, says so (${j(r.s6)})`,
    r.s6.scrubbed === 2 && r.s6.kept === 2 && r.s6.noIp && r.s6.count === 2 && r.s6.note);
  t(`S6: an attempt on the erased order is logged not_found with no ip or ua (${j(r.s6.later)})`, same(r.s6.later, ['not_found', null, null]));

  t(`S7: migration 18 moves a legacy log into the collection, once (${r.s7.rows} then ${r.s7.again})`, r.s7.name === 'download-log-collection-and-file-sizes' && r.s7.rows === 2 && r.s7.again === 2);
  t(`S7: ...as success rows with source migration, file, ip and index (${j(r.s7.moved)})`,
    same(r.s7.moved, [['success', 'migration', 'Bonus', '192.0.2.78', 1], ['success', 'migration', 'Guide (PDF)', '192.0.2.77', 0]]));
  t(`S7: ...removes it from the order and sets last_download_at (${j(r.s7.orderLog)}, ${r.s7.last})`, r.s7.orderLog === null && r.s7.last === '2026-01-03T10:00:00.000Z');
  t(`S7: ...and fills size_bytes where measurable, on the product and the frozen copy (${j(r.s7.productSize)}, ${j(r.s7.frozenSize)})`,
    r.s7.productSize[0] === r.s1.pdfLen && r.s7.productSize[1] === null && r.s7.frozenSize[0] === r.s1.pdfLen && r.s7.frozenSize[1] === null);

  t(`S8: size_bytes — private measured over a supplied 1, own media measured, https as supplied, an escape never measured (${j(r.s8.first)})`,
    same(r.s8.first, [r.s8.pdf, 4321, 777, null]));
  t(`S8: a save without sizes keeps the https size and re-measures the rest (${j(r.s8.sizes)})`, same(r.s8.sizes, [r.s8.pdf, 4321, 777, null]));
  t(`S8: the buyer's list shows the sizes (${j(r.s8.buyer)})`, same(r.s8.buyer, [r.s8.pdf, 4321, 777, null]));
  t(`S8: the public catalogue shows sizes and still no url (${j(r.s8.pub)})`, r.s8.pub && same(r.s8.pub[0], [r.s8.pdf, 4321, 777, null]) && r.s8.pub[1] === false);

  t(`S9: extend adds 5 days to the expiry and 2 downloads to the limit (${r.s9.days1}, ${r.s9.limit1})`, r.s9.ext === 200 && r.s9.days1 === 5 && r.s9.limit1 === 3);
  t(`S9: an expired entitlement is extended from now (${r.s9.days2})`, r.s9.days2 === 3);
  t(`S9: missing, zero, junk and too-large values are 422 downloads.invalid_extend (${j(r.s9.bad)})`, r.s9.bad.every(([s, why]) => s === 422 && why === 'downloads.invalid_extend'));
  t(`S9: a manager cannot extend (${r.s9.mgr}); an unlimited, never-expiring one is unchanged (${j(r.s9.noop)}); audited with the values`,
    r.s9.mgr === 403 && same(r.s9.noop, [200, null, null]) && r.s9.audited);

  t(`S10: resend without a public site URL is 422 (${r.s10.noSite}); with one, 200 and one message (${j(r.s10.ok)}, ${r.s10.delivered})`,
    r.s10.noSite === 422 && same(r.s10.ok, [200, true]) && r.s10.delivered === 1 && r.s10.to === 'resend@example.com');
  t('S10: the message links to a fresh receipt, says it is a resend, and carries no counted link', r.s10.receipt && r.s10.again && r.s10.counted === false);
  t(`S10: manager 403, no order 404, nothing active 409 (${r.s10.mgr}/${r.s10.missing}/${r.s10.inactive})`, r.s10.mgr === 403 && r.s10.missing === 404 && r.s10.inactive === 409);
  t(`S10: the per-recipient hourly budget stops a burst with 429 (${j(r.s10.burst)})`, r.s10.burst.includes(429) && r.s10.burst[0] === 200);

  t(`S12: 26 refused attempts write at most 20 refusal rows; served ones are all logged (${j(r.s12)})`,
    r.s12.success === 1 && r.s12.refused === 20 && r.s12.count === 1);
  t(`S12: getOrdersByIds returns each known order once and skips unknown ids (${j(r.s12.byIds)})`, same(r.s12.byIds, r.s12.want));
  t(`S13: a customer with more than 500 orders with downloads is a 400, report and CSV alike (${j(r.s13)})`,
    r.s13.status === 400 && r.s13.reason === 'downloads.invalid_filter' && r.s13.csv === 400);

  t(`S11: the order's history pages by cursor, with UA, for a manager (${j(r.s11)})`,
    r.s11.status === 200 && r.s11.n === 25 && r.s11.next === 'string' && r.s11.page2 === 25 && r.s11.overlap === false && r.s11.ua === 'string' && r.s11.bad === 400);
}

await fs.rm(tmpRoot, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
