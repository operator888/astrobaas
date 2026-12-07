/**
 * `GET /api/admin/invoices` — every invoice and credit memo across orders,
 * for the Invoices screen and for tax reporting.
 *
 *   ?status=draft,issued,paid,cancelled,failed   lifecycle (one or several)
 *   ?kind=invoice|credit_memo
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD               the document date, inclusive
 *                                                (`start_date` / `end_date` too)
 *   ?q=                                          document number, order number, record id
 *   ?format=csv                                  the whole filtered list as CSV
 *   ?page=&per_page=                             JSON paging (per_page ≤ 200)
 *
 * Staff who may read orders. Under the commerce switch and the `orders`
 * scope, like every other route over these records.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../lib/localdb';
import { ApiResponseBuilder } from '../../../../lib/api-response';
import { canReadCommerce } from '../../../../lib/auth';
import { invoiceRowsCsv, loadInvoiceRows, parseInvoiceFilter } from '../../../../lib/commerce/invoice-list';

export const prerender = false;

export const GET: APIRoute = async ({ url, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (!canReadCommerce(user.role)) return ApiResponseBuilder.forbidden('Your role cannot view invoices');
    const parsed = parseInvoiceFilter(url.searchParams);
    if (!parsed.ok) return ApiResponseBuilder.error(422, parsed.error, undefined, { code: 'invoices.invalid' });
    await LocalDB.init();
    const rows = await loadInvoiceRows(parsed.filter);
    if (url.searchParams.get('format') === 'csv') {
      const day = new Date().toISOString().slice(0, 10);
      return new Response(invoiceRowsCsv(rows), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="invoices-${day}.csv"`,
          'Cache-Control': 'no-store, private',
        },
      });
    }
    const perPage = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('per_page') ?? '50', 10) || 50));
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
    const totals = rows.reduce((t, r) => {
      const sign = r.kind === 'credit_memo' ? -1 : 1;
      const k = r.currency || '?';
      t[k] = t[k] ?? { net_cents: 0, tax_cents: 0, total_cents: 0 };
      t[k].net_cents += sign * r.net_cents;
      t[k].tax_cents += sign * r.tax_cents;
      t[k].total_cents += sign * r.total_cents;
      return t;
    }, {} as Record<string, { net_cents: number; tax_cents: number; total_cents: number }>);
    return ApiResponseBuilder.success(
      { invoices: rows.slice((page - 1) * perPage, page * perPage), totals_by_currency: totals },
      undefined,
      { total: rows.length, page, limit: perPage },
    );
  } catch (err) {
    console.error('Invoices list error:', err);
    return ApiResponseBuilder.serverError('Failed to list the invoices');
  }
};
