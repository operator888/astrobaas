/**
 * `GET /api/admin/invoices/{id}` — one invoice or credit memo: the full
 * record, its lifecycle, its document number, and where its PDF and print
 * view are. `{id}` is the record id (`<order id>.inv-<n>` / `.cm-<n>`).
 * Staff who may read orders.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../lib/localdb';
import { ApiResponseBuilder } from '../../../../lib/api-response';
import { canReadCommerce } from '../../../../lib/auth';
import { findInvoiceDocument } from '../../../../lib/commerce/invoice-records';
import { documentNumberOf, documentState, invoiceLifecycle } from '../../../../lib/commerce/invoice-records-rules';
import { invoiceRow } from '../../../../lib/commerce/invoice-list';
import { resolveShopTimeZone } from '../../../../lib/commerce/invoice-numbering';
import { settingsMap } from '../../../../lib/settings-map';

export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (!canReadCommerce(user.role)) return ApiResponseBuilder.forbidden('Your role cannot view invoices');
    await LocalDB.init();
    const found = await findInvoiceDocument(String(params.id ?? ''));
    if (!found) return ApiResponseBuilder.notFound('Invoice');
    const { order, doc, docs } = found;
    const id = encodeURIComponent(doc.id);
    const timeZone = resolveShopTimeZone(settingsMap((await LocalDB.getSettings()) as { key: string; value: unknown }[]));
    return ApiResponseBuilder.success({
      record: { ...doc, state: documentState(doc), invoice_status: invoiceLifecycle(doc, docs), document_number: documentNumberOf(doc) },
      summary: invoiceRow(order, doc, docs, timeZone),
      order: { id: order.id, number: order.number, email: order.email ?? null },
      pdf_url: `/api/invoice-records/${id}/pdf`,
      print_url: `/invoices/${id}/print`,
      thermal_url: `/invoices/${id}/print?format=thermal`,
    });
  } catch (err) {
    console.error('Invoice get error:', err);
    return ApiResponseBuilder.serverError('Failed to load the invoice');
  }
};
