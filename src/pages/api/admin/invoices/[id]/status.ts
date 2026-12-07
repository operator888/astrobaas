/**
 * `PATCH /api/admin/invoices/{id}/status` — `{ "status": "paid" | "cancelled" }`.
 *
 *  - paid:       a final invoice is marked paid now (a bank transfer that
 *                arrived). Paid already → 200, unchanged.
 *  - cancelled:  a draft is cancelled; a FINAL invoice is cancelled by a
 *                storno credit memo, numbered in the credit-memo series, and
 *                KEEPS its own number and archived PDF.
 *
 * There is no way back to `issued`, and no way to edit: a final document is
 * immutable. Administrators only, like every write on these records.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../../lib/localdb';
import { ApiResponseBuilder } from '../../../../../lib/api-response';
import { recordAudit, AUDIT } from '../../../../../lib/audit';
import { cancelInvoiceRecord, findInvoiceDocument, markInvoicePaid } from '../../../../../lib/commerce/invoice-records';
import { documentNumberOf, documentState, invoiceDocumentsOf, invoiceLifecycle } from '../../../../../lib/commerce/invoice-records-rules';

export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (user.role !== 'admin') return ApiResponseBuilder.forbidden('Only an administrator may change an invoice');
    const body = (await request.json().catch(() => null)) as { status?: unknown } | null;
    const status = body?.status;
    if (status !== 'paid' && status !== 'cancelled') {
      return ApiResponseBuilder.error(422, 'status must be "paid" or "cancelled"', undefined, { code: 'invoices.invalid' });
    }
    await LocalDB.init();
    const found = await findInvoiceDocument(String(params.id ?? ''));
    if (!found || found.doc.kind !== 'invoice') return ApiResponseBuilder.notFound('Invoice');
    const orderId = found.order.id;
    const r = status === 'paid' ? await markInvoicePaid(orderId, found.doc.id) : await cancelInvoiceRecord(orderId, found.doc.id);
    if (!r.ok) {
      if (r.code === 'not_found') return ApiResponseBuilder.notFound('Invoice');
      return ApiResponseBuilder.error(409, r.message, undefined, { code: `invoices.${r.code}` });
    }
    if (r.changed) {
      recordAudit(AUDIT.INVOICE_RECORD, { actor: user.id, ip: locals.ip, target: orderId, metadata: { action: status === 'paid' ? 'pay' : 'cancel', record: found.doc.id } });
    }
    const docs = invoiceDocumentsOf(await LocalDB.getOrder(orderId));
    const doc = docs.find((d) => d.id === found.doc.id)!;
    return ApiResponseBuilder.success(
      { record: { ...doc, state: documentState(doc), invoice_status: invoiceLifecycle(doc, docs), document_number: documentNumberOf(doc) } },
      r.changed ? 'Invoice updated' : 'Nothing to change',
    );
  } catch (err) {
    console.error('Invoice status error:', err);
    return ApiResponseBuilder.serverError('Failed to change the invoice');
  }
};
