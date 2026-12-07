/**
 * The finance module as core's invoice ISSUER (`PLUGIN_HOOKS.INVOICE_ISSUERS`,
 * id `finance`).
 *
 * ## One order, one invoice, one number
 *
 * Core keeps a frozen invoice RECORD per order and a credit-memo record per
 * refund (src/lib/commerce/invoice-records.ts). Before this, the module ALSO
 * turned completed shop orders into invoices of its own, so an order could end
 * with two documents and two numbers. Now, with "Shop-Bestellungen automatisch
 * abrechnen" on:
 *
 *  - core claims the record and calls `issue()` once (compare-and-set before
 *    the call; retries under the same key `astrobaas:<record id>`);
 *  - `issue()` makes — or finds — the finance invoice for that record and
 *    answers with ITS GoBD number and archived PDF. Core stores that number
 *    as the record's number (`number_source: 'finance'`) and serves the
 *    archived PDF instead of rendering its own;
 *  - a credit memo becomes a finance credit note against that invoice, the
 *    refund recorded as its payment.
 *
 * ## Idempotent on the ORDER
 *
 * The finance invoice for an order's first record is filed under the same
 * idempotency ref the old automatic path used (`shop:<order id>`). So:
 *
 *  - a retried payment webhook, the background sweep, "Issue again" — every
 *    call finds the invoice made by the first and answers with its number;
 *  - a shop that already had finance invoices from the old path gets them
 *    LINKED, never re-issued: the first record of such an order is answered
 *    with the existing invoice's number (a lazy link, no migration to run);
 *  - the old AFTER_ORDER_STATUS_CHANGE path, which still covers orders that
 *    have no record (records "by hand only"), finds the same ref and creates
 *    nothing — and it never invoices an order a record already covers.
 *
 * A later record on the same order (a staff correction after "credit in
 * full") is a new sale and gets its own ref, `shop:<order id>:<record id>`.
 *
 * ## What it never does
 *
 * It never blocks a sale or validates a tax id (owner decision): a refusal is
 * said on the record, and a person fixes the cause and presses "Issue again".
 */
import type { CreditMemoRecord, InvoiceDocument, InvoiceIssueContext, InvoiceIssueResult, InvoiceRecord, Order } from 'astrobaas/core';
import { orderToSale } from './shop';
import { FinanceError } from './normalize';
import { readMeta } from './archive';
import type { Finance } from './service';
import type { FinanceDocument } from './types';

export const FINANCE_ISSUER_ID = 'finance';

/**
 * The CORE setting that mirrors the module's "Shop-Bestellungen automatisch
 * abrechnen" switch. The INVOICE_ISSUERS filter is synchronous and is handed
 * core's settings, not the module's store — so the module writes its switch
 * there when it is saved, and the filter reads it without a cache.
 */
export const SHOP_BILLING_SETTING = 'finance_shop_invoicing';

/** Is the finance issuer switched on, as core's settings say? */
export function issuerSwitchOn(settings: Record<string, unknown> | undefined): boolean {
  return settings?.[SHOP_BILLING_SETTING] === true;
}

const recordIndex = (id: string): number => Number(/\.inv-(\d+)$/.exec(id)?.[1] ?? 0);

/**
 * The record that is the order's SALE: its first FINAL invoice record, by
 * record number. A draft that was cancelled never was one (so `inv-2` can be
 * the sale); every later final record is a staff correction made after the
 * sale was credited in full. Not the literal `inv-1`: that read a cancelled
 * draft as the sale and issued the real one as an unpaid second invoice.
 *
 * `issuing` is the record being issued right now — final, though the order
 * copy may predate it.
 */
export function firstSaleRecordId(order: Pick<Order, 'invoice_records'>, issuing?: { id: string; kind: string }): string | null {
  const ids = (Array.isArray(order.invoice_records) ? order.invoice_records : [])
    .filter((r) => r && r.kind === 'invoice' && r.status === 'final')
    .map((r) => r.id);
  if (issuing && issuing.kind === 'invoice' && !ids.includes(issuing.id)) ids.push(issuing.id);
  ids.sort((a, b) => recordIndex(a) - recordIndex(b));
  return ids[0] ?? null;
}

/**
 * The ref an invoice record's finance invoice is filed under. The order's
 * sale shares the old path's ref (`shop:<order id>`), which is what links an
 * invoice made before records existed; a correction gets its own.
 */
export function saleRefFor(recordId: string, orderId: string, isSale: boolean): { external_id: string; ref: string } {
  const external_id = isSale ? orderId : `${orderId}:${recordId}`;
  return { external_id, ref: `shop:${external_id}` };
}

/** The ref of a record's finance invoice, deciding sale-or-correction from the order. */
export function refOfRecord(recordId: string, order: Pick<Order, 'id' | 'invoice_records'>): string {
  return saleRefFor(recordId, order.id, firstSaleRecordId(order, { id: recordId, kind: 'invoice' }) === recordId).ref;
}

/** The ref a credit memo's finance credit note is filed under. */
export function creditRefFor(memoId: string): { external_id: string; ref: string } {
  return { external_id: memoId, ref: `shop-credit:${memoId}` };
}

const PAID = new Set(['paid', 'refunded', 'partially_refunded']);

/** Was the money for this order received? Then the invoice is booked paid. */
export function orderWasPaid(order: Pick<Order, 'payment_status'>): boolean {
  return PAID.has(String(order.payment_status ?? ''));
}

function methodOf(order: Order): string {
  return order.payment_provider === 'stripe' ? 'stripe' : order.payment_provider === 'paypal' ? 'paypal' : 'other';
}

/**
 * The lines of a record as finance lines — gross, at the record's own rates,
 * so the finance invoice adds up to exactly what the record (and the
 * customer) was charged. Shipping is a line of its own.
 */
export function linesFromRecord(doc: Pick<InvoiceDocument, 'lines'>): Record<string, unknown>[] {
  return doc.lines.map((l) => {
    const rate = Math.round((l.tax_rate_bp ?? 0) / 100);
    const total = Math.abs(l.total_cents);
    const qty = l.qty && l.qty > 0 && total % l.qty === 0 ? l.qty : 1;
    return {
      name: qty === 1 && l.qty && l.qty > 1 ? `${l.qty} × ${l.description}` : l.description,
      quantity: qty,
      unit: l.kind === 'shipping' ? 'LS' : 'C62',
      unit_price_cents: total / qty,
      tax_rate: rate,
    };
  });
}

/**
 * The finance tax case of a record, from its frozen per-line treatments — or
 * why it cannot be decided. Core's record says "absent means core cannot
 * tell — never assume", so this does not assume:
 *
 *  - a record without a per-line VAT breakdown (`vat_complete: false`), a
 *    line a person marked `exempt`, and a charged line at 0 % with no
 *    treatment on file are REFUSED: a person decides, and the refusal is shown
 *    on the record;
 *  - a Kleinunternehmer's sales are `small_business` whatever the shop charged;
 *  - `reverse-charge` is read as an intra-Community supply of GOODS (§ 4 Nr. 1b,
 *    Kz 41) — the shop sells goods. A shop selling services or downloads to EU
 *    businesses needs § 3a / Kz 21 instead; that is listed as a Steuerberater
 *    decision in the README.
 */
export function treatmentOfRecord(
  doc: Pick<InvoiceDocument, 'lines'> & { vat_complete?: boolean }, smallBusiness = false,
): { ok: true; treatment: string } | { ok: false; error: string } {
  if (smallBusiness) return { ok: true, treatment: 'small_business' };
  if (doc.vat_complete === false) {
    return { ok: false, error: 'Der Beleg hat keine VAT-Aufschlüsselung je Position (vat_complete: false) — die Rechnung bitte von Hand ausstellen.' };
  }
  for (const l of doc.lines) {
    if (l.tax_treatment === 'exempt') {
      return { ok: false, error: `Position „${l.description}“ ist als steuerfrei markiert — der Steuerfall muss von Hand entschieden werden.` };
    }
    if (!l.tax_treatment && !(l.tax_rate_bp > 0) && l.total_cents !== 0) {
      return { ok: false, error: `Position „${l.description}“ ist ohne USt berechnet, und der Beleg sagt nicht warum — die Rechnung bitte von Hand ausstellen.` };
    }
  }
  const t = new Set(doc.lines.map((l) => l.tax_treatment));
  if (t.has('reverse-charge')) return { ok: true, treatment: 'intra_community_supply' };
  if (t.has('export')) return { ok: true, treatment: 'export' };
  return { ok: true, treatment: 'domestic' };
}

/** The sale an invoice record becomes: the buyer from the order (the record keeps a one-line address), the lines from the record. */
export function saleFromRecord(doc: InvoiceRecord, order: Order, treatment: string): Record<string, unknown> {
  const base = orderToSale(order) ?? { customer: {}, intro: `Ihre Bestellung ${order.number}` };
  // Only the order's SALE carries its payment. A later record is a staff
  // correction: the money was received once, and is moved over from the
  // correction's credit note (see `offsetCorrections`), never booked twice.
  const first = firstSaleRecordId(order, doc) === doc.id;
  const { external_id } = saleRefFor(doc.id, order.id, first);
  return {
    ...base,
    source: 'shop',
    external_id,
    price_mode: 'gross',
    tax_treatment: treatment,
    currency: doc.currency,
    lines: linesFromRecord(doc),
    ...(first && orderWasPaid(order)
      ? { paid: { amount_cents: doc.total_cents, method: methodOf(order), reference: order.payment_reference ?? order.number } }
      : { paid: undefined }),
  };
}

/** What core is told about a finance document: its number, its archived PDF, its id. */
export async function issuedAnswer(d: FinanceDocument): Promise<InvoiceIssueResult> {
  const meta = d.archived_pdf_id ? await readMeta(d.archived_pdf_id) : null;
  const answer: Record<string, unknown> = {
    ok: true,
    number: d.number,
    number_source: FINANCE_ISSUER_ID,
    document_id: d.id,
  };
  // A path RELATIVE to the private uploads root (the contract's private_ref):
  // core streams the archived file, never a re-rendering.
  if (meta?.rel && meta.kind === 'pdf') answer.pdf = { private_ref: `finance/${meta.rel}` };
  return answer as InvoiceIssueResult;
}

/**
 * The issuer core calls. `finFor()` builds a Finance over the module's store
 * at call time, so the issuer always sees the current settings.
 */
export function makeFinanceIssuer(finFor: () => Finance) {
  return {
    id: FINANCE_ISSUER_ID,
    label: 'ECWS Billing',
    async issue(doc: InvoiceDocument, ctx: Pick<InvoiceIssueContext, 'order' | 'invoice' | 'key'>): Promise<InvoiceIssueResult> {
      const fin = finFor();
      const settings = await fin.settings();
      // Core's mirror said yes, the module's own switch is the authority.
      if (!settings.auto_invoice_shop_orders) {
        return { ok: false, declined: true, reason: 'Shop-Bestellungen automatisch abrechnen ist aus' };
      }
      try {
        const corrections = creditRefFor(`${ctx.order.id}.cm-`).ref;
        if (doc.kind === 'invoice') {
          const ref = refOfRecord(doc.id, ctx.order);
          const prior = await fin.documentByRef(ref);
          if (prior && prior.status === 'cancelled') {
            return { ok: false, error: `Die Rechnung ${prior.number} zu dieser Bestellung wurde storniert — neu ausstellen oder diesen Beleg als anderswo ausgestellt markieren.` };
          }
          const company = await fin.company();
          const tc = treatmentOfRecord(doc as InvoiceRecord, company.small_business);
          if (!tc.ok) return { ok: false, error: tc.error };
          const { document } = await fin.inboundSale(saleFromRecord(doc as InvoiceRecord, ctx.order, tc.treatment), 'shop');
          // A correction is paid with what its credit note gave back.
          const settled = ref === `shop:${ctx.order.id}` ? document : await fin.offsetCorrections(document.id, corrections, 'shop');
          return issuedAnswer(settled);
        }
        const memo = doc as CreditMemoRecord;
        const inv = ctx.invoice;
        if (!inv) return { ok: false, error: 'The credit memo names no invoice record.' };
        const { external_id } = creditRefFor(memo.id);
        const invoiceRef = refOfRecord(inv.id, ctx.order);
        const { document } = await fin.inboundCredit({
          source: 'shop-credit', external_id, invoice_ref: invoiceRef,
          price_mode: 'gross', lines: linesFromRecord(memo),
          ...(memo.refund_id ? { refunded: { amount_cents: memo.total_cents, method: methodOf(ctx.order), reference: memo.refund_id } } : {}),
        }, 'shop');
        if (!memo.refund_id) {
          // A correction ("credit in full", no money moved): it settles what is
          // still open on the invoice it credits (as a Storno does), and any
          // correction invoice already issued — in whichever order the two
          // reached the module.
          const credited = await fin.documentByRef(invoiceRef);
          if (credited) await fin.offsetCorrections(credited.id, corrections, 'shop');
          await fin.offsetOrderCorrections(ctx.order.id, corrections, 'shop');
        }
        return issuedAnswer((await fin.documentByRef(creditRefFor(memo.id).ref)) ?? document);
      } catch (e) {
        // A FinanceError is the module refusing the document as it stands
        // (company profile incomplete, a rate it cannot book): a person fixes
        // the cause and presses "Issue again". Anything else may be passing
        // (a disk error) and is retried — idempotent on the ref above.
        if (e instanceof FinanceError) return { ok: false, error: e.message.slice(0, 500) };
        return { ok: false, error: (e as Error).message?.slice(0, 500) || 'The finance module failed', retryable: true };
      }
    },
  };
}
