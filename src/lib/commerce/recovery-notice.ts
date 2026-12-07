/**
 * One reminder, before the sweep cancels an unpaid order.
 *
 * ## Why this is worth so little code
 *
 * The abandonment sweep already runs on a timer and already cancels unpaid
 * orders, returning their stock. Everything it needs to decide WHICH orders is
 * already computed. What was missing was a message: the customer's order simply
 * vanished after three days, and on a bank-transfer order that is the most
 * likely outcome of all, because paying takes a deliberate second visit.
 *
 * ## What it says, and what it must not
 *
 * It carries the payment instructions — for a bank transfer that is the IBAN
 * and the reference, which is the whole reason the order is unpaid. It never
 * carries a discount or a "last chance" claim: this is a transactional reminder
 * about the customer's own order, not marketing, and dressing it as an offer is
 * what turns a reminder into something a recipient reports.
 *
 * Pure, like the confirmation and the shipped notice.
 */
import { escapeHtml as esc } from '../escape-html';
import type { Order } from '../../core/models';
import { emailStrings } from './email-strings';
import { emailMoney } from '../email-locale';
import { renderEmailTemplate } from '../email-templates';
import { emailLayoutHtml, emailFooterText, noticeBoxHtml, paragraphHtml } from '../email-layout';
import { orderLinesBlock, orderTotalsBlock } from './order-confirmation';

function headerSafe(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

export interface RecoveryNotice {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface RecoveryOptions {
  siteTitle?: string;
  /** Public site origin, for the footer link. */
  siteUrl?: string;
  /** Already resolved to the email's language by the caller. Plain text. */
  instructions?: string;
  /** Whole days left before the order is cancelled, when known. */
  daysLeft?: number;
  /** A subject that wins over the template's (callers that rendered their own). */
  subject?: string;
  /** The email language (lib/email-locale.ts). Default English. */
  locale?: string;
  /**
   * The stored `order_recovery` template for that language. Only its SUBJECT
   * is used: this body is built in, in every bundled language.
   */
  template?: unknown;
}

export function buildRecoveryNotice(
  order: Order,
  opts: RecoveryOptions = {},
): RecoveryNotice | null {
  const to = String(order.email ?? '').trim();
  if (!to || !to.includes('@')) return null;

  const locale = opts.locale || 'en';
  const S = emailStrings(locale);
  const shop = headerSafe(opts.siteTitle?.trim() || S.fallbackShop);
  const number = headerSafe(String(order.number ?? order.id ?? '—'));
  const total = emailMoney(order.total_cents ?? 0, order.currency, locale);
  const instructions = opts.instructions?.trim() || '';
  const siteUrl = opts.siteUrl ? opts.siteUrl.replace(/\/+$/, '') : '';
  const lead = S.recoveryLead(number);
  const lines = orderLinesBlock(order, locale);
  const totals = orderTotalsBlock(order, locale);
  // Said plainly rather than as urgency. A customer is entitled to know their
  // order will not sit there forever, and "act now" would be a sales line on a
  // message that is not a sales message.
  const deadline = typeof opts.daysLeft === 'number' && opts.daysLeft > 0
    ? (opts.daysLeft === 1 ? S.recoveryCancelTomorrow : S.recoveryCancelInDays(opts.daysLeft))
    : '';

  const text: string[] = [lead, '', lines.text, '', totals.text];
  if (instructions) text.push('', S.paymentDetails, instructions, '', `${S.reference}: ${number}`);
  if (deadline) text.push('', deadline);
  const footer = { shop, siteUrl, replyNote: S.replyNote };

  const body = [
    paragraphHtml(lead),
    lines.html,
    totals.html,
    instructions
      ? noticeBoxHtml(
        `<strong>${esc(S.paymentDetails)}</strong>`
        + `<div style="white-space:pre-wrap;margin:6px 0 10px">${esc(instructions)}</div>`
        + `${esc(S.reference)}: <strong>${esc(number)}</strong>`,
      )
      : '',
    deadline ? paragraphHtml(deadline) : '',
  ].filter(Boolean).join('\n');

  let subject = opts.subject?.trim() || '';
  if (!subject) {
    try {
      subject = renderEmailTemplate('order_recovery', { site_title: shop, order_number: number, order_total: total }, opts.template, { locale })?.subject ?? '';
    } catch { subject = ''; }
  }
  return {
    to,
    subject: headerSafe(subject || `${shop} — ${number}`),
    text: `${text.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n\n${emailFooterText(footer)}`,
    html: emailLayoutHtml({ lang: locale, ...footer, bodyHtml: body }),
  };
}
