/**
 * The finance plugin (ECWS Billing) in a real browser, end to end:
 *
 *   draft → finalize (number assigned, in the admin) → archived PDF →
 *   the customer portal (in the document's language) → a payment (in the
 *   admin) → paid → a Storno (credit note, in the admin) → cancelled.
 *
 * Plus the shop path: with "Shop-Bestellungen automatisch abrechnen" on, a paid
 * order's core invoice record carries the finance invoice's number — one
 * number, however often the order is touched.
 *
 * Signs in through lib/session.ts (the suite shares one login throttle). The
 * plugin is switched on for this file and left as it was found. Screenshots
 * only when SHOT_DIR is set.
 */
import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { adminLogin } from './lib/session';

const F = '/api/plugin/finance';

async function shot(page: Page, name: string) {
  if (!process.env.SHOT_DIR) return;
  await page.screenshot({ path: `${process.env.SHOT_DIR}/finance-ready-${name}.png`, fullPage: true });
}

async function json(res: Awaited<ReturnType<APIRequestContext['get']>>) {
  const body = await res.json().catch(() => null);
  return body?.data ?? body;
}

test('finance: draft → finalize → PDF → portal → payment → paid, and a Storno', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await adminLogin(page);
  await page.goto('/admin');
  const csrf = (await page.locator('meta[name="csrf-token"]').first().getAttribute('content')) ?? '';
  const headers = { 'X-CSRF-Token': csrf };

  const plugins = await json(await page.request.get('/api/plugins'));
  const wasActive = Array.isArray(plugins) ? !!plugins.find((p: { id: string; active?: boolean }) => p.id === 'finance')?.active : false;
  const toggled = await page.request.post('/api/plugins/toggle', { headers, data: { id: 'finance', active: true } });
  expect(toggled.status(), await toggled.text()).toBeLessThan(300);
  const settingsBefore = await json(await page.request.get(`${F}/settings`));
  const companyBefore = await json(await page.request.get(`${F}/company`));

  try {
    // The company profile every invoice needs (§ 14 UStG), in English, so the
    // portal is checked in the language it must follow.
    const company = await page.request.put(`${F}/company`, {
      headers,
      data: {
        name: 'E2E Agentur', legal_form: 'GmbH', street: 'Teststr. 1', zip: '10115', city: 'Berlin', country: 'DE',
        vat_id: 'DE123456789', tax_number: '30/123/45678', email: 'billing@example.com', phone: '+49 30 1234567', contact_person: 'Erika Test',
        iban: 'DE02120300000000202051', bic: 'BYLADEM1001', register_court: 'Amtsgericht Berlin', register_number: 'HRB 1', document_language: 'en',
      },
    });
    expect(company.status(), await company.text()).toBe(200);

    const run = Date.now().toString(36);
    const contact = await json(await page.request.post(`${F}/contacts`, {
      headers, data: { company_name: `Customer ${run} Ltd`, email: `ap-${run}@example.com`, billing_address: { street: 'Road 1', zip: '80331', city: 'München', country: 'DE' } },
    }));
    const draft = await json(await page.request.post(`${F}/documents`, {
      headers, data: { type: 'invoice', contact_id: contact.id, lines: [{ name: 'Consulting', quantity: 2, unit: 'HUR', unit_price_cents: 12000, tax_rate: 19 }] },
    }));
    expect(draft.status).toBe('draft');
    expect(draft.number ?? null).toBeNull();

    // Finalize in the admin screen (the confirm dialog is the GoBD warning).
    page.on('dialog', (d) => { void d.accept(d.type() === 'prompt' ? 'E2E Storno' : undefined); });
    await page.goto(`/admin/plugin/finance#/doc/${draft.id}`);
    await page.getByRole('button', { name: /Abschließen & Nummer vergeben/ }).click();
    await expect(page.getByRole('button', { name: 'Zahlung erfassen' })).toBeVisible({ timeout: 15_000 });
    const doc = await json(await page.request.get(`${F}/documents/${draft.id}`));
    expect(doc.number).toMatch(/^RE-\d{4}-\d{4}$/);
    expect(doc.status).toBe('open');
    expect(doc.archived_pdf_id).toMatch(/^fa_[0-9a-f]{32}$/);
    await shot(page, 'finalized');

    // The archived PDF, and it is the same bytes every time.
    const pdf1 = await page.request.get(`${F}/documents/${draft.id}/pdf`);
    expect(pdf1.status()).toBe(200);
    const bytes1 = await pdf1.body();
    expect(bytes1.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const bytes2 = await (await page.request.get(`${F}/documents/${draft.id}/pdf`)).body();
    expect(Buffer.compare(bytes1, bytes2)).toBe(0);

    // The customer portal — public, by token, in English.
    const portalPath = new URL(doc.public_url).pathname;
    const portal = await page.context().newPage();
    await portal.goto(portalPath);
    await expect(portal.locator('html')).toHaveAttribute('lang', 'en');
    await expect(portal.getByRole('heading', { name: new RegExp(`Invoice ${doc.number}`) })).toBeVisible();
    await expect(portal.getByRole('heading', { name: 'Pay' })).toBeVisible();
    await expect(portal.getByRole('link', { name: 'Download PDF' })).toBeVisible();
    await shot(portal, 'portal');
    const wrong = await portal.request.get(portalPath.replace(/\/[^/]+\/view$/, '/not-the-token/view'));
    expect(wrong.status()).toBe(404);
    await portal.close();

    // A payment, in the admin.
    await page.goto(`/admin/plugin/finance#/doc/${draft.id}`);
    await page.getByRole('button', { name: 'Zahlung erfassen' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Speichern' }).click();
    await expect.poll(async () => (await json(await page.request.get(`${F}/documents/${draft.id}`))).status, { timeout: 15_000 }).toBe('paid');
    await shot(page, 'paid');

    // A Storno: a credit note for the full amount, the invoice cancelled.
    await page.goto(`/admin/plugin/finance#/doc/${draft.id}`);
    await page.getByRole('button', { name: 'Stornieren' }).click();
    await expect.poll(async () => (await json(await page.request.get(`${F}/documents/${draft.id}`))).status, { timeout: 15_000 }).toBe('cancelled');
    const cancelled = await json(await page.request.get(`${F}/documents/${draft.id}`));
    const cn = await json(await page.request.get(`${F}/documents/${cancelled.cancelled_by_id}`));
    expect(cn.type).toBe('credit_note');
    expect(cn.number).toMatch(/^GS-\d{4}-\d{4}$/);
    expect(cn.totals.gross_cents).toBe(doc.totals.gross_cents);
    expect(cn.title).toBe(`Credit note for ${doc.number}`);
    await shot(page, 'storno');

    // The books are whole afterwards.
    const integrity = await json(await page.request.get(`${F}/integrity`));
    expect(integrity.problems.filter((p: { severity: string }) => p.severity === 'error')).toEqual([]);
  } finally {
    if (companyBefore) await page.request.put(`${F}/company`, { headers, data: companyBefore });
    await page.request.put(`${F}/settings`, { headers, data: { auto_invoice_shop_orders: !!settingsBefore?.auto_invoice_shop_orders } });
    if (!wasActive) await page.request.post('/api/plugins/toggle', { headers, data: { id: 'finance', active: false } });
  }
});

test('finance: a paid shop order carries ONE number — the finance invoice\'s', async ({ page }) => {
  test.setTimeout(90_000);
  await adminLogin(page);
  await page.goto('/admin');
  const csrf = (await page.locator('meta[name="csrf-token"]').first().getAttribute('content')) ?? '';
  const headers = { 'X-CSRF-Token': csrf };
  const plugins = await json(await page.request.get('/api/plugins'));
  const wasActive = Array.isArray(plugins) ? !!plugins.find((p: { id: string; active?: boolean }) => p.id === 'finance')?.active : false;
  await page.request.post('/api/plugins/toggle', { headers, data: { id: 'finance', active: true } });
  const settingsBefore = await json(await page.request.get(`${F}/settings`));
  const companyBefore = await json(await page.request.get(`${F}/company`));
  const coreBefore = await (await page.request.get('/api/settings/get')).json().catch(() => null);
  // A German shop charging 19 %: with no tax set up the order is untaxed and
  // finance rightly refuses to guess why (it says so on the record).
  const TAX_KEYS = ['tax_enabled', 'shop_country', 'tax_prices_include_tax', 'tax_rates'] as const;
  await page.request.post('/api/settings/update', {
    headers,
    data: { commerce_enabled: true, tax_enabled: true, shop_country: 'DE', tax_prices_include_tax: true, tax_rates: [{ class: 'standard', label: 'Standard', rate_bp: 1900 }] },
  });
  try {
    await page.request.put(`${F}/company`, {
      headers,
      data: { name: 'E2E Shop', legal_form: 'GmbH', street: 'Teststr. 1', zip: '10115', city: 'Berlin', country: 'DE', vat_id: 'DE123456789', email: 'shop@example.com', phone: '+49 30 1', contact_person: 'Erika Test', register_number: 'HRB 1' },
    });
    const sw = await page.request.put(`${F}/settings`, { headers, data: { auto_invoice_shop_orders: true } });
    expect(sw.status(), await sw.text()).toBe(200);

    const run = Date.now().toString(36);
    const product = await page.request.post('/api/products', { headers, data: { name: `Finance Mug ${run}`, slug: `finance-mug-${run}`, price_cents: 1190, status: 'active', stock: 5 } });
    expect(product.status(), await product.text()).toBe(201);
    const pid = (await product.json()).data.id;
    const placed = await page.request.post('/api/orders', {
      headers,
      data: { email: `shop-${run}@example.com`, name: 'Erika Mustermann', items: [{ product_id: pid, qty: 2 }], shipping_address: { name: 'Erika Mustermann', line1: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'DE' } },
    });
    expect([200, 201]).toContain(placed.status());
    const number = (await placed.json()).data.number as string;
    const order = ((await json(await page.request.get('/api/orders?limit=200'))) as Array<{ id: string; number: string }>).find((o) => o.number === number)!;

    // A final record by hand (the admin path), and again (a second click).
    const made = await page.request.post(`/api/orders/${order.id}/invoice-records`, { headers, data: { action: 'create', finalise: true } });
    expect(made.status(), await made.text()).toBeLessThan(300);
    await page.request.post(`/api/orders/${order.id}/invoice-records`, { headers, data: { action: 'create', finalise: true } });

    await expect.poll(async () => {
      const recs = await json(await page.request.get(`/api/orders/${order.id}/invoice-records`));
      const list = (recs?.records ?? recs ?? []) as Array<{ kind: string; issuer?: { id: string; status: string; number?: string } }>;
      return list.filter((r) => r.kind === 'invoice').map((r) => `${r.issuer?.id}:${r.issuer?.status}`).join(',');
    }, { timeout: 20_000 }).toBe('finance:issued');
    const recs = await json(await page.request.get(`/api/orders/${order.id}/invoice-records`));
    const record = ((recs?.records ?? recs) as Array<{ kind: string; issuer?: { number?: string } }>).find((r) => r.kind === 'invoice')!;
    const invoices = (await json(await page.request.get(`${F}/documents?type=invoice&q=${encodeURIComponent(`shop:${order.id}`)}`))) as Array<{ number: string; external_ref: string }>;
    const mine = invoices.filter((d) => d.external_ref === `shop:${order.id}`);
    expect(mine).toHaveLength(1);
    expect(record.issuer?.number).toBe(mine[0].number);
  } finally {
    if (companyBefore) await page.request.put(`${F}/company`, { headers, data: companyBefore });
    // Restore what was set; keys that were absent get the value that behaves like absent.
    const restore: Record<string, unknown> = { commerce_enabled: coreBefore?.data?.commerce_enabled === true, tax_enabled: false, tax_rates: [] };
    for (const k of TAX_KEYS) if (coreBefore?.data?.[k] !== undefined) restore[k] = coreBefore.data[k];
    await page.request.post('/api/settings/update', { headers, data: restore });
    await page.request.put(`${F}/settings`, { headers, data: { auto_invoice_shop_orders: !!settingsBefore?.auto_invoice_shop_orders } });
    if (!wasActive) await page.request.post('/api/plugins/toggle', { headers, data: { id: 'finance', active: false } });
  }
});
