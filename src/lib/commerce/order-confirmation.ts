/**
 * The email the CUSTOMER gets after ordering.
 *
 * ## Why this file exists
 *
 * It did not, and the scoreboard said it did. `notifyNewSale` mails the SHOP —
 * that is a staff notification, and it is off unless an admin configures
 * recipients. The buyer received nothing at all: no order number to quote, no
 * list of what they bought, no total, and — the sharp end — no bank details
 * when they chose a transfer. An order placed with `bank-transfer` on a shop
 * with no storefront-side confirmation was therefore unpayable: the customer
 * had no account number and no reference to put on it.
 *
 * ## Not a copy of the staff notification
 *
 * They read differently because they are read by different people for different
 * reasons. The shop's version leads with the amount and the payment state,
 * because an owner glancing at a phone needs to know whether to pack anything.
 * The customer's leads with the order number and what happens next, because
 * that is the question they actually have.
 *
 * ## The prose is the operator's, the document is the code's
 *
 * The body is a template (lib/email-templates.ts, `order_confirmation`), per
 * language. The operator rewords and reorders the prose; the items, the
 * totals, the bank details, the next step and the receipt button are BLOCKS
 * this file renders, as text and as HTML from the same numbers. So the two
 * parts agree, and nobody can retype a total wrong. The template is validated
 * on save and again here; one that fails falls back to the built-in wording.
 *
 * ## Payment instructions come from the method, not from a new setting
 *
 * `ManualMethodDef.instructions` is already a locale-keyed map served publicly
 * at `/api/payments`, and already documented as holding only things a shop
 * publishes anyway — an IBAN, a VAT number. Reusing it means an operator
 * configures their bank details ONCE and both the checkout page and this email
 * read the same text. A second setting for the same fact is how the two end up
 * disagreeing.
 *
 * ## Pure
 *
 * The builder takes everything it needs and touches no database, no clock and
 * no mail transport, so every escaping rule and every wording decision is
 * testable. `sendOrderConfirmation` is the thin wiring.
 */
import type { Order } from '../../core/models';
import { escapeHtml as esc } from '../escape-html';
import { settingBool } from '../settings-map';
import { lineAddonsForDisplay } from './line-addons-display';
import { emailStrings } from './email-strings';
import { emailMoney, emailDate, resolveEmailLocale } from '../email-locale';
import { renderEmailTemplate, storedTemplateValue, type RenderedEmail } from '../email-templates';
import {
  emailLayoutHtml, emailFooterText, itemsTableHtml, totalsTableHtml, noticeBoxHtml, buttonHtml, linkHtml,
  type ItemRow, type TotalRow,
} from '../email-layout';
import { SHOP_TIMEZONE_KEY, isValidTimeZone } from './order-stats';

/** Settings keys, exported so the admin form and the reader cannot drift. */
export const ORDER_EMAIL_KEYS = {
  /**
   * Default ON. A shop that takes an order and does not confirm it is broken,
   * so the safe default is to send — and an operator who genuinely does not
   * want it (because their storefront sends its own) can turn it off. Only an
   * explicit `false` disables it.
   */
  enabled: 'order_confirmation_enabled',
} as const;

export interface OrderConfirmation {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Strip CR/LF from anything that lands in a header.
 *
 * The subject carries the order number and the shop name. A newline in either
 * appends headers of its own — the classic mail-header injection — and the
 * order number is generated while the shop title is operator-authored, so
 * neither is trusted here.
 */
function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** What the buyer should expect next, in plain words rather than a status enum. */
export function nextStep(
  order: Pick<Order, 'payment_method' | 'payment_status'>,
  hasInstructions: boolean,
  locale = 'en',
): string {
  const S = emailStrings(locale);
  const method = String(order.payment_method ?? '');
  if (order.payment_status === 'paid') return S.nextPaid;
  if (method === 'cod') return S.nextCod;
  if (method === 'bank-transfer') return hasInstructions ? S.nextBankWithDetails : S.nextBankNoDetails;
  return S.nextOther;
}

/** The customer's name as the order holds it, or empty. */
export function customerName(order: Partial<Order>): string {
  const raw = order.name || order.billing_address?.name || order.shipping_address?.name || '';
  return headerSafe(String(raw));
}

/** Text and HTML renderings of a set of blocks, built from the same values. */
export interface Blocks {
  text: Record<string, string>;
  html: Record<string, string>;
}

/**
 * The item lines, as text and as a table, from one list.
 *
 * Shared by the confirmation, the shipped notice and the owner's notice, so
 * the three print a line the same way.
 */
export function orderLinesBlock(
  order: Pick<Order, 'items' | 'currency'>,
  locale: string,
  opts: { prices?: boolean } = {},
): { text: string; html: string; rows: ItemRow[] } {
  const S = emailStrings(locale);
  const currency = order.currency ?? 'EUR';
  const money = (c: number) => emailMoney(c, currency, locale);
  const prices = opts.prices !== false;
  const rows: ItemRow[] = (Array.isArray(order.items) ? order.items : []).map((i) => {
    const raw = i as { qty?: unknown; name?: unknown; total_cents?: unknown; price_cents?: unknown; variant_options?: unknown };
    const qty = Number(raw.qty ?? 1) || 1;
    const name = String(raw.name ?? S.item);
    // A line total is preferred over a unit price: it is the number the customer
    // can add up and check against the total they were charged.
    const cents = Number(raw.total_cents ?? (Number(raw.price_cents ?? 0) * qty)) || 0;
    const options = raw.variant_options && typeof raw.variant_options === 'object' && !Array.isArray(raw.variant_options)
      ? Object.entries(raw.variant_options as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`).join(' · ')
      : '';
    // Priced add-ons, already inside the line total; listed so the customer
    // sees what they chose. The same reader as the receipt.
    const addons = lineAddonsForDisplay(i as { addons?: unknown; qty?: unknown }, money);
    return {
      qty,
      name,
      ...(prices ? { amount: money(cents) } : {}),
      notes: [...(options ? [options] : []), ...addons.map((a) => `+ ${a.label} (${a.amount})`)],
    };
  });
  const text = rows.flatMap((r) => [
    `  ${r.qty} × ${r.name}${r.amount !== undefined ? ` — ${r.amount}` : ''}`,
    ...(r.notes ?? []).map((n) => `      ${n}`),
  ]).join('\n');
  return { text, html: rows.length ? itemsTableHtml(rows) : '', rows };
}

/**
 * Subtotal, discount, shipping, VAT and total — the numbers the order already
 * holds, never recomputed. A row that carries no information (no discount,
 * free shipping, a subtotal equal to the total) is left out: a "Discount:
 * 0,00" line on every email makes the one real discount harder to see.
 */
export function orderTotalsBlock(order: Partial<Order>, locale: string): { text: string; html: string } {
  const S = emailStrings(locale);
  const currency = order.currency ?? 'EUR';
  const money = (c: number) => emailMoney(c, currency, locale);
  const total = Number(order.total_cents ?? 0) || 0;
  const rows: TotalRow[] = [];
  const discount = Number(order.discount_cents ?? 0) || 0;
  const shipping = Number(order.shipping_cents ?? 0) || 0;
  const tax = Number(order.tax_cents ?? 0) || 0;
  const inclusive = order.prices_include_tax === true;
  if (typeof order.subtotal_cents === 'number' && order.subtotal_cents !== total) {
    rows.push({ label: S.subtotal, amount: money(order.subtotal_cents) });
  }
  if (discount > 0) {
    rows.push({
      label: order.coupon_code ? `${S.discount} (${headerSafe(String(order.coupon_code))})` : S.discount,
      amount: `−${money(discount)}`,
    });
  }
  if (shipping > 0) {
    rows.push({
      label: order.shipping_method_name ? `${S.shipping} (${headerSafe(String(order.shipping_method_name))})` : S.shipping,
      amount: money(shipping),
    });
  }
  if (tax > 0 && !inclusive) rows.push({ label: S.vat, amount: money(tax) });
  rows.push({ label: S.total, amount: money(total), strong: true });
  if (tax > 0 && inclusive) rows.push({ label: S.vatIncluded, amount: money(tax), muted: true });
  return {
    text: rows.map((r) => `${r.label}: ${r.amount}`).join('\n'),
    html: totalsTableHtml(rows),
  };
}

export interface ConfirmationOptions {
  siteTitle?: string;
  /** Public site origin, for a link back. Omitted means no link is rendered. */
  siteUrl?: string;
  /**
   * Payment instructions for the order's method, already resolved to the
   * email's language by the caller. Plain text; rendered escaped.
   */
  instructions?: string;
  /**
   * A subject that wins over the template's. Kept for callers that rendered
   * their own; the template's subject is used otherwise.
   */
  subject?: string;
  /**
   * Absolute link to the buyer's printable receipt (C-39).
   *
   * Passed IN because building it needs the signing secret, and this function
   * is pure so its tests run without one. Omitted means no receipt button —
   * which is the right behaviour when the origin is unknown, because a receipt
   * link that resolves to nothing is worse than no link.
   */
  receiptLink?: string;
  /**
   * The order includes files to download. The email then says where they
   * will be: on the receipt (`receiptLink#downloads`), once payment is
   * confirmed. Never a download link itself — mail scanners fetch every link
   * in a message, and a counted link would be spent before the buyer opened
   * it (see lib/commerce/download-entitlements.ts).
   */
  hasDownloads?: boolean;
  /** The email language (lib/email-locale.ts). Default English. */
  locale?: string;
  /**
   * What the settings table holds for this template in that language
   * (`storedTemplateValue`). Passed in, like everything else here, so this
   * stays pure. Absent or unusable means the built-in wording.
   */
  template?: unknown;
  /** The shop's IANA timezone, for the order date. Default UTC. */
  timeZone?: string;
  /** Where the fallback warning goes (tests). Default `console.warn`. */
  warn?: (message: string) => void;
}

/**
 * The blocks of the confirmation, as text and HTML, from the same values.
 */
export function confirmationBlocks(order: Order, opts: ConfirmationOptions & { number: string }): Blocks {
  const locale = opts.locale || 'en';
  const S = emailStrings(locale);
  const instructions = opts.instructions?.trim() || '';
  // A paid order carries no bank details: that invites a second payment.
  const showInstructions = instructions !== '' && order.payment_status !== 'paid';
  const step = nextStep(order, instructions !== '', locale);
  const lines = orderLinesBlock(order, locale);
  const totals = orderTotalsBlock(order, locale);
  const receipt = opts.receiptLink || '';
  const downloads = opts.hasDownloads && receipt ? `${receipt}#downloads` : '';
  return {
    text: {
      order_lines: lines.text,
      order_totals: totals.text,
      next_step: step,
      payment_instructions: showInstructions
        ? `${S.paymentDetails}\n${instructions}\n\n${S.reference}: ${opts.number}`
        : '',
      downloads: downloads ? `${S.downloadsLine}\n${S.downloadsText}: ${downloads}` : '',
      receipt_link: receipt ? `${S.receiptText}: ${receipt}` : '',
    },
    html: {
      order_lines: lines.html,
      order_totals: totals.html,
      next_step: noticeBoxHtml(esc(step)),
      // pre-wrap because an IBAN block is written with line breaks that carry
      // meaning. Escaped first, so the operator's own text cannot inject markup.
      payment_instructions: showInstructions
        ? noticeBoxHtml(
          `<strong>${esc(S.paymentDetails)}</strong>`
          + `<div style="white-space:pre-wrap;margin:6px 0 10px">${esc(instructions)}</div>`
          + `${esc(S.reference)}: <strong>${esc(opts.number)}</strong>`,
        )
        : '',
      // The token is already URL-encoded by `receiptUrl`; the helpers escape
      // for HTML on top of that, which is the correct pair for an href.
      downloads: downloads
        ? `<p style="margin:0 0 16px;line-height:1.55">${esc(S.downloadsLine)} ${linkHtml(downloads, S.downloadsButton)}</p>`
        : '',
      receipt_link: receipt ? buttonHtml(receipt, S.receiptButton) : '',
    },
  };
}

/**
 * Render a template, falling back to the built-in wording if anything about
 * the stored one throws. Rendering is written not to throw; this is the belt
 * to those braces, because every caller is on a checkout, payment or dispatch
 * path.
 */
export function safeRender(
  id: string,
  params: Record<string, unknown>,
  template: unknown,
  opts: { locale: string; htmlBlocks?: Record<string, string>; warn?: (m: string) => void },
): RenderedEmail {
  try {
    const r = renderEmailTemplate(id, params, template, opts);
    if (r) return r;
  } catch (err) {
    try {
      (opts.warn ?? console.warn)(`[email-templates] rendering "${id}" failed (${err instanceof Error ? err.message : String(err)}); using the built-in wording`);
    } catch { /* a logger must not stop the mail */ }
  }
  return renderEmailTemplate(id, params, undefined, { ...opts, warn: () => {} })!;
}

/**
 * Build the confirmation. Returns null when there is no address to send to.
 *
 * Null rather than throwing: an order can legitimately be created by an
 * operator on the phone with no email captured, and that is not an error worth
 * failing a checkout over.
 */
export function buildOrderConfirmation(
  order: Order,
  opts: ConfirmationOptions = {},
): OrderConfirmation | null {
  const to = String(order.email ?? '').trim();
  if (!to || !to.includes('@')) return null;

  const locale = opts.locale || 'en';
  const S = emailStrings(locale);
  const shop = headerSafe(opts.siteTitle?.trim() || S.fallbackShop);
  const number = headerSafe(String(order.number ?? order.id ?? '—'));
  const siteUrl = opts.siteUrl ? opts.siteUrl.replace(/\/+$/, '') : '';
  const blocks = confirmationBlocks(order, { ...opts, number });

  const rendered = safeRender('order_confirmation', {
    site_title: shop,
    site_url: siteUrl,
    order_number: number,
    order_date: emailDate(order.created_at, locale, { timeZone: opts.timeZone }),
    customer_name: customerName(order),
    order_total: emailMoney(order.total_cents ?? 0, order.currency ?? 'EUR', locale),
    ...blocks.text,
  }, opts.template, { locale, htmlBlocks: blocks.html, warn: opts.warn });

  const footer = { shop, siteUrl, replyNote: S.replyNote };
  return {
    to,
    // Operator-editable (C-112), per language. `opts.subject` still wins for a
    // caller that rendered its own.
    subject: headerSafe(opts.subject || rendered.subject),
    text: `${rendered.text}\n\n${emailFooterText(footer)}`,
    html: emailLayoutHtml({ lang: rendered.locale, ...footer, bodyHtml: rendered.html ?? '' }),
  };
}

/** The shop's timezone from settings, when it is a real one. */
export function shopTimeZone(settings: Record<string, unknown>): string | undefined {
  const tz = settings[SHOP_TIMEZONE_KEY];
  return isValidTimeZone(tz) ? String(tz).trim() : undefined;
}

/** Everything the wiring needs, injected so the sender stays testable. */
export interface ConfirmationDeps {
  readSettings: () => Promise<Record<string, unknown>>;
  send: (msg: { to: string; subject: string; text: string; html?: string }) => Promise<void>;
  /** Payment instructions for this order's method, in the email's language. */
  instructionsFor: (methodId: string, locale?: string) => string | undefined;
  siteUrl?: string;
  /**
   * Where the RECEIPT is served: this CMS's own address.
   *
   * Not always `siteUrl`. On a headless shop Site URL is the storefront — it
   * has to be, so payment providers send buyers back there — but `/receipt` is
   * rendered by the CMS, so a receipt link built from Site URL was a 404 on
   * every such shop. Falls back to `siteUrl` when unset, which is right for a
   * shop whose storefront IS the CMS.
   */
  receiptBaseUrl?: string;
  /**
   * May this address be mailed now? Asked just before the send.
   *
   * Guest checkout is public, and every order it accepts mails the address it
   * was given — so without a per-recipient budget, checkout is a way to send
   * a stranger's inbox as many "thank you for your order" emails as there are
   * orders a script can place, from the shop's own domain. The wiring
   * (commerce-service) spends a small hourly budget per recipient; absent
   * means no budget, which is what the pure tests use.
   */
  allowSend?: (to: string) => Promise<boolean>;
  /** Does the order include downloadable products? Absent = no. */
  hasDownloads?: (order: Order) => Promise<boolean>;
}

/**
 * Send it, swallowing every failure.
 *
 * A mail transport that is down, misconfigured or absent must never fail a
 * checkout. The order is already stored; the customer has already paid or
 * committed to pay. Losing the confirmation is bad, losing the order is worse,
 * and the email log records what was attempted either way.
 */
export async function sendOrderConfirmation(
  order: Order,
  deps: ConfirmationDeps,
): Promise<void> {
  try {
    const settings = await deps.readSettings();
    // `=== false` is the wrong test: the STRING "false" is not `false`, so the
    // operator's "do not email customers" switch did nothing at all.
    //
    // The reason it can BE a string: `POST /api/settings/update` accepts
    // arbitrary JSON and coerces only the keys in `BOOLEAN_KEYS`, so an
    // operator scripting their setup stores the string they sent. (All three
    // drivers store a Setting as a JSON document and parse it back, so a
    // boolean written stays a boolean.)
    if (settingBool(settings[ORDER_EMAIL_KEYS.enabled], true) === false) return;

    const siteTitle = typeof settings.site_title === 'string' ? settings.site_title : undefined;
    // The email language (`email_locale`, then the site default, then English)
    // decides the wording, the money and date formats, the payment
    // instructions' language — and which stored template is used.
    const locale = resolveEmailLocale(settings);

    const { receiptUrl } = await import('./receipt');
    const msg = buildOrderConfirmation(order, {
      siteTitle,
      siteUrl: deps.siteUrl,
      // Only when the origin is known — `receiptUrl` would otherwise build a
      // relative path that is not clickable from a mail client.
      receiptLink: (deps.receiptBaseUrl || deps.siteUrl)
        ? receiptUrl((deps.receiptBaseUrl || deps.siteUrl)!, String(order.id))
        : undefined,
      instructions: deps.instructionsFor(String(order.payment_method ?? ''), locale),
      hasDownloads: deps.hasDownloads ? await deps.hasDownloads(order).catch(() => false) : false,
      locale,
      // Through the shared key builder, not a hand-spelled string: the two can
      // otherwise drift silently and the operator's wording stops being used
      // with nothing to indicate why.
      template: storedTemplateValue('order_confirmation', locale, settings),
      timeZone: shopTimeZone(settings),
    });
    if (!msg) return;

    if (deps.allowSend && !(await deps.allowSend(msg.to))) {
      // Logged without the address: the log is not a second recipient list.
      console.warn(`[order-confirmation] recipient over its hourly budget; not sending the confirmation for order ${String(order.number ?? order.id)}`);
      return;
    }
    await deps.send(msg);
  } catch (err) {
    console.error('Order confirmation email failed:', err instanceof Error ? err.message : err);
  }
}
