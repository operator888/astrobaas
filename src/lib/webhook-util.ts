/**
 * Pure webhook helpers — no storage/network imports, so they're unit-testable
 * in isolation. The delivery side (fireEvent) lives in webhooks.ts.
 */
import type { Webhook } from '../core/models';

/** Standard event names fired by the core. Plugins/custom types add more. */
export const WEBHOOK_EVENTS = [
  'post.created',
  'post.updated',
  'post.deleted',
  'content.created',
  'content.updated',
  'content.deleted',
  // A stranger submitting a public form (`writable: 'public'`). Separate from
  // content.created so a "rebuild the site on publish" hook can leave it out.
  'content.submitted',
  'product.created',
  'product.updated',
  'product.deleted',
  'order.created',
  'order.status_changed',
  /**
   * A refund and the credit memo that documents it (lib/commerce/invoice-records.ts).
   * `{ order_id, refund_id, amount_minor, memo_amount_minor, currency, memo_id,
   * memo_number, memo_url }` — `amount_minor` is the REFUND's amount,
   * `memo_amount_minor` what this memo credits (they differ only when one
   * refund is split over several invoices); `memo_number` is the memo's document number (core's, or its
   * issuer's; null while an issuer has not answered), `memo_url` its PDF
   * (staff, or an API key with `orders:read`). Fired once per memo, when the
   * memo is made: at the refund when the order has a final invoice, else when
   * one is finalised. With several invoices on one order a refund can reach
   * more than one, and then fires once per memo.
   */
  'order.refund_issued',
  /**
   * A coupon use counted by a placed order. `{ code, coupon_id, order_id,
   * email_hash }` — the buyer as a SHA-256 of the lower-cased address
   * (`couponEmailKey`), never the address itself. A cancellation before
   * payment hands the use back; that shows as `order.status_changed`.
   */
  'coupon.redeemed',
  'customer.created',
  /**
   * The newsletter list (C-113).
   *
   * The roadmap's old note said "webhook out covers 80% of ESP sync today". It
   * covered none of it: there was no subscriber event of any kind, so nothing
   * could be forwarded to Mailchimp, Brevo or anything else.
   *
   * `subscriber.confirmed` rather than `subscriber.created` because that is the
   * moment with meaning: the address only exists here once somebody has clicked
   * the double-opt-in link, and it is the only moment at which forwarding it to
   * an ESP is lawful. There is deliberately no event for the unconfirmed
   * signup — an ESP receiving that would be importing an address nobody
   * consented with.
   *
   * `subscriber.unsubscribed` is the one that MUST fire. An unsubscribe this
   * site honours and the ESP does not is the shape that ends in a spam
   * complaint, and it is why an integration built on `confirmed` alone would
   * be worse than none.
   */
  'subscriber.confirmed',
  'subscriber.unsubscribed',
  /**
   * A confirmed `newsletter` consent in the consent ledger
   * (src/lib/consent-service.ts) — the double opt-in completed, from core's own
   * forms or from a plugin's `host.consent.confirm`. Payload
   * `{ email_hash, source, at }`: the sha256 of the address, never the address,
   * so an integration that only counts or correlates signups never holds it.
   * Fired together with `subscriber.confirmed`, which keeps carrying the
   * address for ESP sync.
   */
  'newsletter.subscribed',
  /**
   * The finance module (src/plugins/finance). Fired only while it is active.
   * `invoice.paid` is the one most integrations want: unlock a licence, start
   * a project, thank a customer — when the money is actually there.
   */
  'invoice.finalized',
  'invoice.paid',
  'invoice.cancelled',
  'invoice.dunned',
  'credit_note.finalized',
  'quote.finalized',
  'quote.accepted',
  'quote.rejected',
  'document.sent',
  'expense.created',
] as const;

/**
 * Does `wh` subscribe to `event`? Inactive hooks never match. Supports exact
 * names, the `'*'` catch-all, and `'prefix.*'` wildcards (e.g. `'post.*'`).
 */
export function webhookMatches(wh: Pick<Webhook, 'events' | 'active'>, event: string): boolean {
  if (!wh.active || !Array.isArray(wh.events)) return false;
  return wh.events.some(
    e => e === '*' || e === event || (e.endsWith('.*') && event.startsWith(e.slice(0, -1))),
  );
}

/** Build the exact request body for a delivery (also what gets signed). */
export function webhookBody(event: string, data: unknown, timestamp: string): string {
  return JSON.stringify({ event, timestamp, data });
}
