/**
 * The invoices LIST: every invoice and credit memo across orders, filtered
 * for the admin's Invoices screen, its CSV, and tax reporting
 * (`GET /api/admin/invoices?status=&from=&to=`).
 *
 * The filter is pure and tested on its own; `loadInvoiceRows` reads the
 * orders. Records live on their order (`Order.invoice_records`), so the list
 * reads every order — fine for the thousands of orders a shop on this core
 * has; a shop with hundreds of thousands wants an index, which is a storage
 * change, not a filter change.
 *
 * Dates are the record's own: `finalised_at` for a final document (that is
 * its invoice date), `created_at` for a draft, as a day in the shop's timezone
 * (`shop_timezone`, the day printed on the document). `from` / `to` are whole
 * days, inclusive, compared on that day.
 */
import { LocalDB } from '../localdb';
import { escapeCsvCell } from '../csv';
import { settingsMap } from '../settings-map';
import { documentDay, resolveShopTimeZone } from './invoice-numbering';
import {
  documentNumberOf, invoiceDocumentsOf, invoiceLifecycle, invoicesOf, INVOICE_LIFECYCLES, type InvoiceLifecycle,
} from './invoice-records-rules';
import type { InvoiceDocument, Order } from '../../core/models';

export interface InvoiceRow {
  id: string;
  kind: InvoiceDocument['kind'];
  invoice_status: InvoiceLifecycle;
  number: string | null;
  number_source: string | null;
  date: string;
  due_at: string | null;
  paid_at: string | null;
  order_id: string;
  order_number: string;
  buyer: string;
  buyer_tax_id: string;
  currency: string;
  net_cents: number;
  tax_cents: number;
  total_cents: number;
  /** For a credit memo: the number (or id) of the invoice it credits. */
  credits: string | null;
  refund_id: string | null;
  archived: boolean;
}

export interface InvoiceFilter {
  status?: InvoiceLifecycle[];
  kind?: InvoiceDocument['kind'];
  /** YYYY-MM-DD, inclusive. */
  from?: string;
  to?: string;
  /** Matches the document number, the order number or the record id (case-insensitive). */
  q?: string;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The filter from query parameters, or the reason it is not one. */
export function parseInvoiceFilter(params: URLSearchParams): { ok: true; filter: InvoiceFilter } | { ok: false; error: string } {
  const filter: InvoiceFilter = {};
  const status = params.get('status');
  if (status) {
    const list = status.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = list.filter((s) => !(INVOICE_LIFECYCLES as readonly string[]).includes(s));
    if (bad.length) return { ok: false, error: `status must be one or more of: ${INVOICE_LIFECYCLES.join(', ')}` };
    filter.status = list as InvoiceLifecycle[];
  }
  const kind = params.get('kind');
  if (kind) {
    if (kind !== 'invoice' && kind !== 'credit_memo') return { ok: false, error: 'kind must be invoice or credit_memo' };
    filter.kind = kind;
  }
  // `start_date` / `end_date` are the plan's names; `from` / `to` win.
  for (const [k, alt] of [['from', 'start_date'], ['to', 'end_date']] as const) {
    const v = params.get(k) ?? params.get(alt);
    if (!v) continue;
    if (!DAY_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) return { ok: false, error: `${k} must be a date, YYYY-MM-DD` };
    filter[k] = v;
  }
  if (filter.from && filter.to && filter.from > filter.to) return { ok: false, error: 'from must not be after to' };
  const q = params.get('q');
  if (q && q.trim()) filter.q = q.trim().slice(0, 100);
  return { ok: true, filter };
}

/** One record as a row of the list. */
export function invoiceRow(order: Order, doc: InvoiceDocument, docs: readonly InvoiceDocument[], timeZone = 'UTC'): InvoiceRow {
  const invoice = doc.kind === 'credit_memo' ? invoicesOf(docs).find((i) => i.id === doc.invoice_record_id) : undefined;
  const party = doc.kind === 'invoice' ? doc.buyer : invoice?.buyer;
  return {
    id: doc.id,
    kind: doc.kind,
    invoice_status: invoiceLifecycle(doc, docs),
    number: documentNumberOf(doc) ?? doc.internal_reference ?? null,
    number_source: doc.number_source ?? (doc.issuer?.status === 'issued' ? doc.issuer.id : null),
    date: doc.document_date ?? documentDay(doc.finalised_at ?? doc.created_at, timeZone),
    due_at: doc.kind === 'invoice' ? doc.due_at ?? null : null,
    paid_at: doc.kind === 'invoice' ? doc.paid_at ?? null : null,
    order_id: order.id,
    order_number: String(order.number ?? ''),
    buyer: [party?.company, party?.name].filter(Boolean).join(' · '),
    buyer_tax_id: party?.tax_id ?? '',
    currency: doc.currency || order.currency,
    net_cents: doc.net_cents,
    tax_cents: doc.tax_cents,
    total_cents: doc.total_cents,
    credits: doc.kind === 'credit_memo' ? (invoice ? documentNumberOf(invoice) ?? invoice.id : doc.invoice_record_id) : null,
    refund_id: doc.kind === 'credit_memo' ? doc.refund_id ?? null : null,
    archived: !!doc.archive || (doc.issuer?.status === 'issued' && !!doc.issuer.pdf),
  };
}

/** Does a row pass the filter? */
export function rowMatches(row: InvoiceRow, f: InvoiceFilter): boolean {
  if (f.status && !f.status.includes(row.invoice_status)) return false;
  if (f.kind && row.kind !== f.kind) return false;
  if (f.from && row.date < f.from) return false;
  if (f.to && row.date > f.to) return false;
  if (f.q) {
    const q = f.q.toLowerCase();
    if (![row.number, row.order_number, row.id].some((v) => String(v ?? '').toLowerCase().includes(q))) return false;
  }
  return true;
}

/** Newest first; by id within a day, so the order is stable. */
export function sortRows(rows: InvoiceRow[]): InvoiceRow[] {
  return rows.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}

export function rowsFromOrders(orders: readonly Order[], f: InvoiceFilter, timeZone = 'UTC'): InvoiceRow[] {
  const out: InvoiceRow[] = [];
  for (const order of orders) {
    const docs = invoiceDocumentsOf(order);
    for (const d of docs) {
      const row = invoiceRow(order, d, docs, timeZone);
      if (rowMatches(row, f)) out.push(row);
    }
  }
  return sortRows(out);
}

export async function loadInvoiceRows(f: InvoiceFilter): Promise<InvoiceRow[]> {
  const settings = settingsMap((await LocalDB.getSettings()) as { key: string; value: unknown }[]);
  return rowsFromOrders(await LocalDB.getOrders(), f, resolveShopTimeZone(settings));
}

export const INVOICE_CSV_COLUMNS = [
  'number', 'kind', 'invoice_status', 'date', 'due_at', 'paid_at', 'order_number', 'buyer', 'buyer_tax_id',
  'currency', 'net', 'vat', 'total', 'credits', 'refund_id', 'number_source', 'id',
] as const;

const AMOUNT_COLUMNS = new Set(['net', 'vat', 'total']);

/**
 * The CSV a bookkeeper imports: amounts in major units with a dot, a credit
 * memo negative. Every text cell goes through the formula guard
 * (`escapeCsvCell`); the three amount cells are written bare, because they
 * are numbers this code formatted (`-12.34`), and the guard would otherwise
 * turn every negative amount into the text `'-12.34`.
 */
export function invoiceRowsCsv(rows: readonly InvoiceRow[]): string {
  const major = (cents: number, kind: InvoiceRow['kind']) => ((kind === 'credit_memo' ? -cents : cents) / 100).toFixed(2);
  const lines = [INVOICE_CSV_COLUMNS.map((c) => escapeCsvCell(c)).join(',')];
  for (const r of rows) {
    const cells: Record<string, unknown> = {
      number: r.number ?? '', kind: r.kind, invoice_status: r.invoice_status, date: r.date, due_at: r.due_at ?? '', paid_at: (r.paid_at ?? '').slice(0, 10),
      order_number: r.order_number, buyer: r.buyer, buyer_tax_id: r.buyer_tax_id, currency: r.currency,
      net: major(r.net_cents, r.kind), vat: major(r.tax_cents, r.kind), total: major(r.total_cents, r.kind),
      credits: r.credits ?? '', refund_id: r.refund_id ?? '', number_source: r.number_source ?? '', id: r.id,
    };
    lines.push(INVOICE_CSV_COLUMNS.map((c) => {
      const v = String(cells[c] ?? '');
      return AMOUNT_COLUMNS.has(c) && /^-?\d+\.\d{2}$/.test(v) ? v : escapeCsvCell(v);
    }).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
