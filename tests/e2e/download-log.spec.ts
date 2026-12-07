/**
 * The download log in a real browser: a buyer's downloads (one served, one
 * refused at the limit) appear in the order's history on Admin → Orders and
 * in the Downloads report, which filters on the server and exports CSV; the
 * Extend and "Email download links" actions are wired to the API.
 *
 * Screenshots are saved only when SHOT_DIR is set:
 *   - download-log-order-history.png — Admin → Orders, the history opened
 *   - download-log-report-1280.png / download-log-report-375.png — the report
 */
import { test, expect, type Page, type Dialog } from '@playwright/test';
import crypto from 'node:crypto';
import { adminLogin } from './lib/session';

/** Must match AUTH_SECRET in playwright.config.ts: the receipt link is signed with it. */
const AUTH_SECRET = 'e2e-secret-key-at-least-32-characters-long';

/** The buyer's receipt token, signed as lib/commerce/receipt.ts signs it (see download-entitlements.spec.ts). */
function receiptToken(orderId: string): string {
  const body = Buffer.from(JSON.stringify({ oid: orderId, p: 'receipt', exp: Date.now() + 3_600_000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

const SHOT_DIR = process.env.SHOT_DIR;
async function shot(page: Page, name: string) {
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: true });
}

/** One shared admin session, so the suite stays inside the login throttle — see lib/session.ts. */
const login = (page: Page) => adminLogin(page);

test('download log: attempts show in the order history and the report; CSV; extend and resend are wired', async ({ page }) => {
  await login(page);
  await page.goto('/admin/products');
  const csrf = (await page.locator('meta[name="csrf-token"]').first().getAttribute('content')) ?? '';
  const run = Date.now().toString(36);

  // A downloadable product limited to ONE download per file, hosted elsewhere
  // (a 302 is enough to count and log), with a size supplied for it.
  const made = await page.request.post('/api/products', {
    headers: { 'X-CSRF-Token': csrf },
    data: {
      name: `Log Course ${run}`, slug: `log-course-${run}`, price_cents: 900, status: 'active',
      downloadable: true, virtual: true, download_limit: 1, download_expiry_days: 30,
      downloads: [{ name: 'Workbook', url: 'https://files.example.com/workbook.pdf', size_bytes: 2048 }],
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const product = (await made.json()).data;
  expect(product.downloads[0].size_bytes).toBe(2048);

  const placed = await page.request.post('/api/orders', {
    headers: { 'X-CSRF-Token': csrf },
    data: { email: `log-${run}@example.com`, name: 'Lia Buyer', items: [{ product_id: product.id, qty: 1 }] },
  });
  expect(placed.status(), await placed.text()).toBe(201);
  const number = (await placed.json()).data.number as string;
  const list = await (await page.request.get('/api/orders?limit=200')).json();
  const order = list.data.find((o: { number: string }) => o.number === number);
  expect(order).toBeTruthy();
  expect((await page.request.put(`/api/orders/${order.id}`, { headers: { 'X-CSRF-Token': csrf }, data: { status: 'processing' } })).status()).toBe(200);

  // The staff view hands no link; the buyer's list does. Fetch it as the API would.
  const ents = (await (await page.request.get(`/api/orders/${order.id}/downloads`)).json()).data.entitlements;
  expect(ents).toHaveLength(1);

  // Two attempts through the buyer's signed link: the first served, the
  // second refused at the limit. The link comes from the buyer's own list,
  // authorised by the receipt token the confirmation email carries.
  const buyer = await (await page.request.get(`/api/downloads?receipt=${encodeURIComponent(receiptToken(order.id))}`)).json();
  const href = buyer.data[0].files[0].href as string;
  expect(buyer.data[0].files[0].size_bytes).toBe(2048);
  const first = await page.request.get(href, { maxRedirects: 0 });
  expect(first.status()).toBe(302);
  const second = await page.request.get(href, { maxRedirects: 0 });
  expect(second.status()).toBe(403);

  // Admin → Orders: open the history; both attempts are there.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/orders');
  const panel = page.locator(`.order-downloads[data-order="${order.id}"]`);
  await expect(panel).toBeVisible();
  await panel.locator('details.dl-history summary').click();
  const history = panel.locator('.dl-history-table');
  await expect(history).toBeVisible();
  await expect(history.locator('tr')).toHaveCount(2);
  await expect(history).toContainText('Limit reached');
  await expect(history).toContainText('Downloaded');
  await expect(history).toContainText('Workbook');
  await expect(panel).toContainText('Last download');
  await panel.scrollIntoViewIfNeeded();
  await shot(page, 'download-log-order-history');

  // Extend: one more download per file (the prompt for days is left empty).
  const answers = ['', '1'];
  const onDialog = (d: Dialog) => d.accept(answers.shift() ?? '');
  page.on('dialog', onDialog);
  // The page reloads itself once the server answers; wait for that reload, or
  // the goto below races it ("navigation interrupted by another navigation").
  await Promise.all([
    page.waitForNavigation(),
    panel.getByRole('button', { name: 'Extend' }).click(),
  ]);
  await expect.poll(async () => (await (await page.request.get(`/api/orders/${order.id}/downloads`)).json()).data.entitlements[0].download_limit).toBe(2);
  page.off('dialog', onDialog);
  await page.goto('/admin/orders');

  // Email download links: confirmed, then the server answers — "Sent." on
  // the button, or (no public site URL in this environment) an alert saying
  // why. The delivered message itself is proved in tests/download-log.test.mjs
  // with a capture transport.
  const messages: string[] = [];
  const onResend = (d: Dialog) => { messages.push(d.message()); void d.accept(); };
  page.on('dialog', onResend);
  const resendBtn = page.locator(`.order-downloads[data-order="${order.id}"]`).getByRole('button', { name: 'Email download links' });
  await resendBtn.click();
  await expect.poll(async () => messages.length >= 2 || (await resendBtn.textContent())?.includes('Sent.')).toBe(true);
  page.off('dialog', onResend);
  expect(messages[0]).toContain('fresh link');
  if (messages.length >= 2) expect(messages[1]).toMatch(/public site URL/);

  // The Downloads report, filtered by this order on the server.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/admin/orders/downloads?order=${encodeURIComponent(number)}`);
  const table = page.locator('#dl-report');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(page.locator('#dl-total')).toHaveAttribute('data-total', '2');
  // Narrow to the refusals with the outcome filter.
  await page.locator('select[name="outcome"]').selectOption('limit_reached');
  await page.locator('#dl-filters button[type="submit"]').click();
  await page.waitForURL(/outcome=limit_reached/);
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table).toContainText('Limit reached');
  await expect(table).not.toContainText('files.example.com');
  await shot(page, 'download-log-report-1280');

  // CSV export with the same filters.
  const csvHref = await page.locator('#dl-export').getAttribute('href');
  expect(csvHref).toContain('format=csv');
  expect(csvHref).toContain('outcome=limit_reached');
  const csv = await page.request.get(csvHref!);
  expect(csv.status()).toBe(200);
  expect(csv.headers()['content-type']).toMatch(/^text\/csv/);
  const lines = (await csv.text()).trim().split('\r\n');
  expect(lines[0]).toBe('at,outcome,order_number,order_id,item,product_id,line,file,bytes,delivery,ip,ua,entitlement_id,source');
  expect(lines).toHaveLength(2);

  // A bad filter is shown, not silently dropped.
  await page.goto('/admin/orders/downloads?from=not-a-date');
  await expect(page.locator('#dl-errors')).toBeVisible();
  await expect(page.locator('#dl-report')).toHaveCount(0);

  // Phone width: no sideways page scroll (the table scrolls inside its box).
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/admin/orders/downloads?order=${encodeURIComponent(number)}`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await shot(page, 'download-log-report-375');
});
