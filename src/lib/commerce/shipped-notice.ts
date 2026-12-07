/**
 * "Your order is on its way" — the message that stops the most support email.
 *
 * ## Why fulfilment is not an order STATUS
 *
 * There is no `shipped` state and there deliberately is not one. `OrderStatus`
 * governs money and stock — cancelling returns inventory, refunding moves
 * money — and dispatch is neither. An order can be `processing` and already
 * posted, or `completed` and collected in person and never shipped at all. So
 * tracking lives beside the status, and `shipped_at` is what makes this send.
 *
 * ## Sends once
 *
 * `shipped_at` is set the first time tracking is recorded and is the guard: an
 * operator who corrects a typo in the tracking number must not send the
 * customer a second "on its way" email. Correcting the number updates the
 * order; it does not re-notify.
 *
 * Pure, like `buildOrderConfirmation`: no database, no transport, so its tests
 * state the exact bytes.
 */
import { escapeHtml as esc } from '../escape-html';
import type { Order } from '../../core/models';
import { emailStrings } from './email-strings';
import { emailLayoutHtml, emailFooterText, buttonHtml, noticeBoxHtml } from '../email-layout';
import { customerName, orderLinesBlock, safeRender } from './order-confirmation';

/** Header injection is impossible if newlines never reach a header. */
function headerSafe(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

export interface ShippedNotice {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface ShippedOptions {
  siteTitle?: string;
  /** Public site origin, for the footer link. */
  siteUrl?: string;
  /** Absolute receipt link. Omitted means no receipt button. */
  receiptLink?: string;
  /** A subject that wins over the template's (callers that rendered their own). */
  subject?: string;
  /** The email language (lib/email-locale.ts). Default English. */
  locale?: string;
  /** The stored `order_shipped` template for that language. Absent = built-in. */
  template?: unknown;
  warn?: (message: string) => void;
}

/**
 * Build it, or null when there is nothing to send.
 *
 * Null rather than throwing for the same reason the confirmation does it: an
 * order can legitimately have no email (taken over the counter), and that is
 * not an error worth failing a dispatch over.
 *
 * The prose is a template (`order_shipped`, per language); the tracking
 * details, the item lines and the receipt button are blocks rendered here.
 */
export function buildShippedNotice(
  order: Order,
  opts: ShippedOptions = {},
): ShippedNotice | null {
  const to = String(order.email ?? '').trim();
  if (!to || !to.includes('@')) return null;
  // No tracking, no notice. The whole message is "here is where it is".
  if (!order.tracking_number && !order.tracking_url) return null;

  const locale = opts.locale || 'en';
  const S = emailStrings(locale);
  const shop = headerSafe(opts.siteTitle?.trim() || S.fallbackShop);
  const number = headerSafe(String(order.number ?? order.id ?? '—'));
  const carrier = headerSafe(String(order.tracking_carrier ?? '').trim());
  const code = headerSafe(String(order.tracking_number ?? '').trim());
  // Only an http(s) URL is ever stored (`safeTrackingUrl`), so this cannot
  // become a `javascript:` link in a mail client that follows one. Checked
  // again here because an order written by an older build may hold anything.
  const url = safeTrackingUrl(order.tracking_url) ?? '';
  const siteUrl = opts.siteUrl ? opts.siteUrl.replace(/\/+$/, '') : '';

  const trackingText = [
    carrier ? `${S.carrier}: ${carrier}` : '',
    code ? `${S.trackingNumber}: ${code}` : '',
    url ? `${S.trackText}: ${url}` : '',
  ].filter(Boolean).join('\n');
  const trackingHtml = noticeBoxHtml([
    carrier ? `${esc(S.carrier)}: ${esc(carrier)}` : '',
    code ? `${esc(S.trackingNumber)}: <strong>${esc(code)}</strong>` : '',
  ].filter(Boolean).join('<br>') || '&nbsp;') + (url ? buttonHtml(url, S.trackButton) : '');

  // The line items, so the customer can see WHAT shipped without opening
  // anything — the second question after "where is it".
  const lines = orderLinesBlock(order, locale);
  const receipt = opts.receiptLink || '';

  const rendered = safeRender('order_shipped', {
    site_title: shop,
    site_url: siteUrl,
    order_number: number,
    customer_name: customerName(order),
    carrier: carrier || '—',
    tracking_number: code || '—',
    tracking: trackingText,
    order_lines: lines.text,
    receipt_link: receipt ? `${S.receiptText}: ${receipt}` : '',
  }, opts.template, {
    locale,
    warn: opts.warn,
    htmlBlocks: {
      tracking: trackingHtml,
      order_lines: lines.html,
      receipt_link: receipt ? buttonHtml(receipt, S.receiptButton) : '',
    },
  });

  const footer = { shop, siteUrl, replyNote: S.replyNote };
  return {
    to,
    subject: headerSafe(opts.subject?.trim() || rendered.subject),
    text: `${rendered.text}\n\n${emailFooterText(footer)}`,
    html: emailLayoutHtml({ lang: rendered.locale, ...footer, bodyHtml: rendered.html ?? '' }),
  };
}

/**
 * A tracking URL we are willing to store and put in an email.
 *
 * Only http(s). A carrier's "URL" arriving from an operator paste or a feed can
 * be anything, and `javascript:` in an anchor is a live link in some mail
 * clients and in any storefront that renders it.
 */
export function safeTrackingUrl(raw: unknown): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}
