/**
 * What an email template will actually produce, for the admin editor.
 *
 * ## The preview is the real builder
 *
 * Each email is rendered by the SAME function that renders it for a customer
 * — `buildOrderConfirmation`, `buildSaleNotification`, … — with the draft
 * template passed in where the stored one would be. A preview drawn by a
 * second implementation would be reassuring and wrong the moment the two
 * diverged.
 *
 * ## Against a sample, or a real order
 *
 * The sample is a made-up order with a discount-free total, shipping, VAT and
 * a bank-transfer payment, so every block has something in it. A real order
 * (chosen by number) shows the operator their own data; the route that calls
 * this is admin-only, and an admin can open that order anyway.
 *
 * Pure apart from what it is handed: no database, no transport.
 */
import type { Order, DownloadEntitlement } from '../core/models';
import { buildOrderConfirmation } from './commerce/order-confirmation';
import { buildSaleNotification } from './commerce/sale-notify';
import { buildShippedNotice } from './commerce/shipped-notice';
import { buildRecoveryNotice } from './commerce/recovery-notice';
import { buildDownloadsReadyEmail } from './commerce/download-entitlements';
import { renderEmailTemplate, getEmailTemplate } from './email-templates';
import { emailStrings } from './commerce/email-strings';
import { emailMoney } from './email-locale';
import { SHOP_CURRENCY_KEY } from './commerce-settings';
import { SHOP_TIMEZONE_KEY, isValidTimeZone } from './commerce/order-stats';

export interface PreviewResult {
  subject: string;
  text: string;
  /** The full HTML document, for the templates that have one. */
  html?: string;
}

/** A made-up order with something in every block. */
export function sampleOrder(settings: Record<string, unknown> = {}): Order {
  const currency = typeof settings[SHOP_CURRENCY_KEY] === 'string' && /^[A-Za-z]{3}$/.test(String(settings[SHOP_CURRENCY_KEY]))
    ? String(settings[SHOP_CURRENCY_KEY]).toUpperCase()
    : 'EUR';
  return {
    id: 'ord_sample',
    number: 'A-1042',
    status: 'pending',
    currency,
    email: 'customer@example.com',
    name: 'Alex Example',
    created_at: new Date().toISOString(),
    items: [
      { product_id: 'p1', name: 'Example product', qty: 2, price_cents: 3000, total_cents: 6000, variant_options: { Size: 'M' } },
      { product_id: 'p2', name: 'Second example product', qty: 1, price_cents: 2500, total_cents: 2500 },
    ],
    subtotal_cents: 8500,
    shipping_cents: 450,
    shipping_method_name: 'Courier',
    tax_cents: 1732,
    prices_include_tax: true,
    total_cents: 8950,
    payment_method: 'bank-transfer',
    payment_status: 'unpaid',
    tracking_carrier: 'Example Post',
    tracking_number: 'EX123456789',
    tracking_url: 'https://tracking.example.com/EX123456789',
  } as unknown as Order;
}

export interface PreviewContext {
  /** The settings map (site title, currency, timezone, bank details). */
  settings: Record<string, unknown>;
  /** The public site address, for links. */
  siteUrl?: string;
  /** Payment instructions for the order's method, in the email language. */
  instructions?: string;
}

/**
 * Render one template for the preview.
 *
 * `template` is the draft `{ subject, body }` (or a stored value); absent
 * means the built-in wording. Returns null for an unknown id.
 */
export function renderPreview(
  id: string,
  locale: string,
  template: unknown,
  order: Order,
  ctx: PreviewContext,
): PreviewResult | null {
  const def = getEmailTemplate(id);
  if (!def) return null;
  const S = emailStrings(locale);
  const siteTitle = typeof ctx.settings.site_title === 'string' ? ctx.settings.site_title : undefined;
  const base = (ctx.siteUrl ?? 'https://shop.example.com').replace(/\/+$/, '');
  const tz = isValidTimeZone(ctx.settings[SHOP_TIMEZONE_KEY]) ? String(ctx.settings[SHOP_TIMEZONE_KEY]) : undefined;
  // A link that LOOKS like the real one and grants nothing: the preview must
  // not mint a signed receipt token for an order an admin is only looking at.
  const receiptLink = `${base}/receipt?token=preview`;
  const silent = () => {};
  const withEmail = { ...order, email: order.email || 'customer@example.com' } as Order;

  switch (id) {
    case 'order_confirmation': {
      const m = buildOrderConfirmation(withEmail, {
        siteTitle, siteUrl: base, receiptLink, instructions: ctx.instructions,
        hasDownloads: false, locale, template, timeZone: tz, warn: silent,
      });
      return m && { subject: m.subject, text: m.text, html: m.html };
    }
    case 'sale_notify': {
      const m = buildSaleNotification(withEmail, {
        siteTitle, adminUrl: `${base}/admin/orders?order=${encodeURIComponent(order.id)}`, locale, template, timeZone: tz, warn: silent,
      });
      return { subject: m.subject, text: m.text, html: m.html };
    }
    case 'order_shipped': {
      const sample = sampleOrder(ctx.settings);
      const shipped = withEmail.tracking_number || withEmail.tracking_url
        ? withEmail
        : { ...withEmail, tracking_carrier: sample.tracking_carrier, tracking_number: sample.tracking_number, tracking_url: sample.tracking_url } as Order;
      const m = buildShippedNotice(shipped, { siteTitle, siteUrl: base, receiptLink, locale, template, warn: silent });
      return m && { subject: m.subject, text: m.text, html: m.html };
    }
    case 'downloads_ready': {
      const ents: DownloadEntitlement[] = (withEmail.entitlements?.length ? withEmail.entitlements : [{
        id: 'ent_preview', line: 0, product_id: 'p1', name: 'Example e-book',
        files: [{ name: 'example-e-book.pdf', url: 'https://files.example.com/example-e-book.pdf' }],
        download_limit: 5, download_count: 0, expires_at: null, granted_at: new Date().toISOString(),
      } as DownloadEntitlement]);
      const m = buildDownloadsReadyEmail(withEmail, ents, { siteTitle, siteUrl: base, receiptLink, locale, template, warn: silent });
      return m && { subject: m.subject, text: m.text, html: m.html };
    }
    case 'order_recovery': {
      const m = buildRecoveryNotice(withEmail, { siteTitle, siteUrl: base, instructions: ctx.instructions, daysLeft: 2, locale, template });
      return m && { subject: m.subject, text: m.text, html: m.html };
    }
    default: {
      // The plain-text emails: filled with sample values in the email language.
      const sample: Record<string, string> = {
        site_title: siteTitle || S.fallbackShop,
        order_number: order.number,
        order_total: emailMoney(order.total_cents, order.currency, locale),
        product_name: 'Example product',
        product_url: `${base}/shop/example-product`,
        reset_link: `${base}/reset-password?token=…`,
        sign_in_link: `${base}/api/auth/magic?token=…`,
        confirm_link: `${base}/api/newsletter/confirm?token=…`,
        expires_in: id === 'magic_link' ? S.fifteenMinutes : S.oneHour,
        what: 'contact message',
        admin_link: `${base}/admin/messages`,
        days_left: '2',
        payment_instructions: ctx.instructions ?? '',
      };
      const r = renderEmailTemplate(id, sample, template, { locale, warn: silent });
      return r && { subject: r.subject, text: r.text };
    }
  }
}
