/**
 * Admin → Email wording in a real browser: switch the editing language to
 * Greek, rewrite the order confirmation around its code-rendered blocks,
 * preview it (formatted and plain text), send a test, see a body missing a
 * required block refused, choose Greek as the email language, and reset.
 *
 * The e2e server runs the console mail transport, so a test send succeeds
 * without a mail server; what it proves is that the button reaches
 * deliverEmail and the server answers "sent".
 *
 * Screenshots are saved only when SHOT_DIR is set:
 *   - email-templates-el-1280.png / email-templates-el-375.png
 */
import { test, expect, type Page } from '@playwright/test';
import { adminLogin } from './lib/session';

const SHOT_DIR = process.env.SHOT_DIR;
async function shot(page: Page, name: string) {
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: true });
}

/** One shared admin session, so the suite stays inside the login throttle — see lib/session.ts. */
const login = (page: Page) => adminLogin(page);

const card = (page: Page, id: string) => page.locator(`section[data-template="${id}"]`);

test('email wording: edit the Greek confirmation, preview, test-send, refuse a broken body, reset', async ({ page }) => {
  await login(page);
  const csrf = await (async () => {
    await page.goto('/admin/email-templates?locale=el');
    return (await page.locator('meta[name="csrf-token"]').first().getAttribute('content')) ?? '';
  })();

  // The Greek tab is the pressed one, and the built-in Greek wording is loaded.
  await expect(page.locator('#tpl-locales button[data-locale="el"]')).toHaveAttribute('aria-pressed', 'true');
  const conf = card(page, 'order_confirmation');
  await expect(conf.locator('textarea')).toHaveValue(/Σας ευχαριστούμε για την παραγγελία σας\./);
  await expect(conf.locator('input[type="text"]').first()).toHaveValue('{{site_title}} — παραγγελία {{order_number}}');

  // The server-rendered preview is already there: formatted, in Greek, el-GR money.
  const html = conf.locator('[data-preview="html"]');
  await expect(html).toContainText('Σας ευχαριστούμε για την παραγγελία σας.');
  await expect(html).toContainText(/89,50\s€/);
  await shot(page, 'email-templates-el-1280');

  // A body without {{order_lines}} is refused, and the message names it.
  await conf.locator('textarea').fill('Ευχαριστούμε! {{order_number}}\n\n{{order_totals}}\n\n{{payment_instructions}}');
  await conf.locator('button[data-action="save"]').click();
  await expect(conf.locator('[role="status"]')).toContainText('{{order_lines}}');

  // A reordered body: totals first, lines after, the operator's own prose.
  const body = [
    'Γεια σας {{customer_name}},',
    '',
    '{{order_totals}}',
    '',
    'Αναλυτικά:',
    '{{order_lines}}',
    '',
    '{{next_step}}',
    '',
    '{{payment_instructions}}',
    '',
    'Αριθμός παραγγελίας: {{order_number}}',
  ].join('\n');
  await conf.locator('textarea').fill(body);
  await conf.locator('input[type="text"]').first().fill('Η παραγγελία σας {{order_number}}');

  // Preview the unsaved draft, then the plain-text part.
  await conf.locator('button[data-action="preview"]').click();
  await expect(html).toContainText('Αναλυτικά:');
  await expect(html).toContainText('Example product');
  await conf.getByRole('button', { name: /Plain text|Απλό κείμενο|Nur Text/ }).click();
  const text = conf.locator('[data-preview="text"]');
  await expect(text).toBeVisible();
  await expect(text).toContainText('2 × Example product');
  await expect(text).toContainText('Αριθμός παραγγελίας: A-1042');

  // Save it: the Customised badge appears, and English is untouched.
  await conf.locator('button[data-action="save"]').click();
  await expect(conf.locator('[data-badge="customised"]')).toBeVisible();
  const en = await (await page.request.get('/api/email-templates?locale=en')).json();
  const enConf = en.data.templates.find((t: { id: string }) => t.id === 'order_confirmation');
  expect(enConf.customised).toBe(false);
  expect(enConf.customisedLocales).toContain('el');

  // Send a test, through the same mail path as real email.
  await conf.locator('input[type="email"]').fill('template-test@example.com');
  await conf.locator('button[data-action="test"]').click();
  await expect(conf.locator('[role="status"]')).toContainText('template-test@example.com');

  // The owner's notice previews in Greek, with its not-paid warning.
  const notice = card(page, 'sale_notify');
  await notice.locator('button[data-action="preview"]').click();
  await expect(notice.locator('[data-preview="html"]')).toContainText('Επιβεβαιώστε την πληρωμή');

  // Choose Greek as the email language; the editor opens in it.
  await page.locator('#email-locale').selectOption('el');
  await page.locator('#email-locale-save').click();
  await expect(page.locator('#email-locale-status')).not.toBeEmpty();
  const after = await (await page.request.get('/api/email-templates')).json();
  expect(after.data.emailLocale).toBe('el');

  // Phone width: one column, nothing off-screen.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/admin/email-templates?locale=el');
  await expect(card(page, 'order_confirmation')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await shot(page, 'email-templates-el-375');
  await page.setViewportSize({ width: 1280, height: 900 });

  // Reset the Greek confirmation to its built-in wording.
  page.once('dialog', (d) => d.accept());
  await card(page, 'order_confirmation').locator('button[data-action="reset"]').click();
  await expect(card(page, 'order_confirmation').locator('textarea')).toHaveValue(/Σας ευχαριστούμε για την παραγγελία σας\./);
  await expect(card(page, 'order_confirmation').locator('[data-badge="customised"]')).toHaveCount(0);

  // Leave the install as it was for the specs that follow.
  const restore = await page.request.post('/api/settings/update', { headers: { 'X-CSRF-Token': csrf }, data: { email_locale: '' } });
  expect(restore.status()).toBe(200);
});
