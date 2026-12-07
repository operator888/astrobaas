/**
 * Invoicing, complete, in a real browser:
 *  - Settings → Invoices shows numbering (with the next number) and the
 *    template, and saves them;
 *  - an order is invoiced in two PARTS from the order screen (the partial form,
 *    then "Create final record"), and both invoices carry consecutive numbers;
 *  - an invoice is marked paid, emailed and cancelled (it keeps its number);
 *  - the print view renders, and its 80 mm thermal variant;
 *  - Admin → Invoices filters by number and exports CSV.
 *
 * Signs in through lib/session.ts (the shared admin session; never its own
 * form login). Screenshots only when SHOT_DIR is set.
 */
import { test, expect, type Page } from '@playwright/test';
import { adminLogin } from './lib/session';

const login = (page: Page) => adminLogin(page);

async function shot(page: Page, name: string) {
  if (!process.env.SHOT_DIR) return;
  await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png`, fullPage: true });
}

const SETTINGS = ['commerce_enabled', 'invoice_record_on', 'invoice_numbering', 'invoice_number_pattern', 'invoice_due_days', 'invoice_footer', 'invoice_payment_terms'];

test('invoicing complete: numbering, partial invoices, paid, email, cancel, print, list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  page.on('dialog', (d) => d.accept());
  await login(page);
  await page.goto('/admin/orders');
  const csrf = (await page.locator('meta[name="csrf-token"]').first().getAttribute('content')) ?? '';
  const headers = { 'X-CSRF-Token': csrf };
  const before = (await (await page.request.get('/api/settings/get')).json().catch(() => null))?.data ?? {};
  const run = Date.now().toString(36);

  try {
    await page.request.post('/api/settings/update', { headers, data: { commerce_enabled: true, invoice_record_on: 'manual', invoice_numbering: 'core' } });

    // ---- Settings → Invoices: numbering and template ----
    await page.goto('/admin/settings#set-invoices');
    const section = page.locator('#set-invoices');
    await expect(section).toBeVisible();
    // Where a fiscal authority requires an approved issuer, that issuer is the legal invoice.
    await expect(section.locator('#invoice-fiscal-issuer-note')).toContainText('approved issuer');
    await expect(section.locator('#invoice-next-number')).toHaveText(/^INV-\d{4}-\d{5}$|^E2E/);
    await section.getByLabel('Invoice number pattern').fill(`E2E${run.slice(-3).toUpperCase()}-{YYYY}-{SEQ:4}`);
    await section.getByLabel('Days until due').fill('21');
    await section.getByLabel('Payment terms').fill('Bank transfer within 21 days.');
    await section.getByLabel('Footer').fill('Muster GmbH · HRB 1');
    await section.getByRole('button', { name: 'Save invoice settings' }).click();
    await expect(section.locator('#invoices-form-status')).toContainText('saved');
    await page.reload();
    await expect(page.locator('#set-invoices #invoice-next-number')).toHaveText(new RegExp(`^E2E${run.slice(-3).toUpperCase()}-\\d{4}-\\d{4}$`));
    await page.locator('#set-invoices').scrollIntoViewIfNeeded();
    if (process.env.SHOT_DIR) await page.locator('#set-invoices').screenshot({ path: `${process.env.SHOT_DIR}/invoicing-settings.png` });

    // ---- an order with two lines ----
    const mk = async (name: string, price: number) => {
      const r = await page.request.post('/api/products', { headers, data: { name: `${name} ${run}`, slug: `${name.toLowerCase()}-${run}`, price_cents: price, status: 'active', stock: 10 } });
      expect(r.status(), await r.text()).toBe(201);
      return (await r.json()).data.id as string;
    };
    const p1 = await mk('Frames', 12400);
    const p2 = await mk('Case', 1500);
    const placed = await page.request.post('/api/orders', {
      headers,
      data: {
        email: `invoicing-${run}@example.com`, name: 'Erika Muster',
        items: [{ product_id: p1, qty: 2 }, { product_id: p2, qty: 1 }],
        shipping_address: { name: 'Erika Muster', line1: 'Weg 2', city: 'Berlin', postcode: '10115', country: 'DE', tax_id: 'DE999' },
      },
    });
    expect([200, 201]).toContain(placed.status());
    const number = (await placed.json()).data.number as string;
    const orders = (await (await page.request.get('/api/orders?limit=200')).json()).data as Array<{ id: string; number: string }>;
    const order = orders.find((o) => o.number === number)!;
    expect(order).toBeTruthy();

    // ---- a PARTIAL invoice from the order screen: one of the two frames ----
    await page.goto(`/admin/orders#order-${order.id}`);
    const box = page.locator(`.invoice-records[data-order="${order.id}"]`);
    await expect(box).toBeVisible();
    await box.locator('details.invoice-partial summary').click();
    await box.locator('.invoice-partial-qty[data-line="0"]').fill('1');
    await Promise.all([page.waitForLoadState('load'), box.locator('.invoice-partial-create').click()]);
    const box2 = page.locator(`.invoice-records[data-order="${order.id}"]`);
    await expect(box2.locator('.invoice-record')).toHaveCount(1);
    // ...then the rest, with "Create final record".
    await Promise.all([page.waitForLoadState('load'), box2.locator('button[data-action="create"][data-finalise="true"]').click()]);
    const rows = page.locator(`.invoice-records[data-order="${order.id}"] .invoice-record`);
    await expect(rows).toHaveCount(2);
    const n1 = (await rows.nth(0).getAttribute('data-number')) ?? '';
    const n2 = (await rows.nth(1).getAttribute('data-number')) ?? '';
    expect(n1).toMatch(/^E2E/);
    expect(Number(n2.slice(-4))).toBe(Number(n1.slice(-4)) + 1);
    await page.locator(`.invoice-records[data-order="${order.id}"]`).scrollIntoViewIfNeeded();
    if (process.env.SHOT_DIR) await page.locator(`.invoice-records[data-order="${order.id}"]`).screenshot({ path: `${process.env.SHOT_DIR}/invoicing-order-two-invoices.png` });

    const list = (await (await page.request.get(`/api/orders/${order.id}/invoice-records`)).json()).data;
    const [inv1, inv2] = list.records.filter((r: any) => r.kind === 'invoice');
    expect(list.remaining.any).toBe(false);
    expect(inv1.total_cents + inv2.total_cents).toBe((await (await page.request.get(`/api/orders/${order.id}`)).json()).data.total_cents);
    expect(inv1.due_at).toBeTruthy();

    // ---- mark paid (bank transfer), email, cancel ----
    await Promise.all([page.waitForLoadState('load'), rows.nth(0).locator('button[data-action="pay"]').click()]);
    await expect(page.locator(`.invoice-records[data-order="${order.id}"] .invoice-record`).nth(0)).toHaveAttribute('data-status', 'paid');
    const mailed = await page.request.post(`/api/admin/invoices/${encodeURIComponent(inv1.id)}/email`, { headers });
    expect(mailed.status(), await mailed.text()).toBe(200);
    const cancelled = await page.request.patch(`/api/admin/invoices/${encodeURIComponent(inv2.id)}/status`, { headers, data: { status: 'cancelled' } });
    expect(cancelled.status(), await cancelled.text()).toBe(200);
    const cBody = (await cancelled.json()).data.record;
    expect(cBody.invoice_status).toBe('cancelled');
    expect(cBody.document_number).toBe(n2);

    // ---- the PDF is the archive ----
    const pdf = await page.request.get(`/api/invoice-records/${encodeURIComponent(inv1.id)}/pdf`);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['x-invoice-source']).toBe('archive');
    expect(pdf.headers()['content-disposition']).toContain(`invoice-${n1}.pdf`);

    // ---- print view, A4 and 80 mm ----
    await page.goto(`/invoices/${encodeURIComponent(inv1.id)}/print`);
    await expect(page.locator('[data-number]')).toContainText(n1);
    await expect(page.locator('main.sheet')).toHaveAttribute('data-format', 'a4');
    await expect(page.locator('footer')).toContainText('Muster GmbH');
    await shot(page, 'invoicing-print-a4');
    await page.goto(`/invoices/${encodeURIComponent(inv1.id)}/print?format=thermal`);
    await expect(page.locator('body')).toHaveClass(/thermal/);
    await expect(page.locator('main.sheet')).toHaveAttribute('data-format', 'thermal');
    await page.setViewportSize({ width: 320, height: 900 });
    await shot(page, 'invoicing-print-thermal');
    await page.setViewportSize({ width: 1280, height: 900 });
    // Not public: a stranger without the receipt token gets the 404.
    const anon = await page.context().browser()!.newContext();
    const stranger = await anon.request.get(`${new URL(page.url()).origin}/invoices/${encodeURIComponent(inv1.id)}/print`);
    expect(stranger.status()).toBe(404);
    await anon.close();

    // ---- Admin → Invoices: search by number, CSV ----
    await page.goto(`/admin/invoices?q=${encodeURIComponent(n1)}`);
    await expect(page.locator('#invoices-table tbody tr[data-record]')).toHaveCount(1);
    await expect(page.locator(`#invoices-table tr[data-record="${inv1.id}"]`)).toHaveAttribute('data-status', 'paid');
    await shot(page, 'invoicing-list');
    const csvHref = await page.locator('#invoices-csv').getAttribute('href');
    expect(csvHref).toContain('format=csv');
    const csv = await page.request.get(csvHref!);
    expect(csv.status()).toBe(200);
    expect(csv.headers()['content-type']).toContain('text/csv');
    expect(await csv.text()).toContain(n1);
    const cancelledList = await page.request.get(`/api/admin/invoices?status=cancelled&q=${encodeURIComponent(n2)}`);
    expect((await cancelledList.json()).data.invoices.map((r: any) => r.number)).toEqual([n2]);
  } finally {
    const restore: Record<string, unknown> = {};
    for (const k of SETTINGS) restore[k] = before[k] ?? '';
    restore.commerce_enabled = before.commerce_enabled === true;
    await page.request.post('/api/settings/update', { headers, data: restore });
  }
});
