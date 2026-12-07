/**
 * `POST /api/admin/invoices/{id}/email` — send an invoice or credit memo to
 * its buyer, the PDF attached (its archive, or its issuer's PDF). The send is
 * recorded on the record (`sent`). Administrators only.
 *
 * 409 when it cannot be sent: a draft, no buyer address (an erased order has
 * none), an archive that fails its checksum, or the mail server refused.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../../lib/localdb';
import { ApiResponseBuilder } from '../../../../../lib/api-response';
import { recordAudit, AUDIT } from '../../../../../lib/audit';
import { emailInvoiceDocument, findInvoiceDocument } from '../../../../../lib/commerce/invoice-records';

export const prerender = false;

export const POST: APIRoute = async ({ params, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (user.role !== 'admin') return ApiResponseBuilder.forbidden('Only an administrator may send an invoice');
    await LocalDB.init();
    const found = await findInvoiceDocument(String(params.id ?? ''));
    if (!found) return ApiResponseBuilder.notFound('Invoice');
    const r = await emailInvoiceDocument(found.order.id, found.doc.id, user.id);
    if (!r.ok) {
      if (r.code === 'not_found') return ApiResponseBuilder.notFound('Invoice');
      return ApiResponseBuilder.error(409, r.message, undefined, { code: `invoices.${r.code}` });
    }
    recordAudit(AUDIT.INVOICE_RECORD, { actor: user.id, ip: locals.ip, target: found.order.id, metadata: { action: 'email', record: found.doc.id } });
    const sent = r.value.sent ?? [];
    return ApiResponseBuilder.success({ id: found.doc.id, sent_to: sent[sent.length - 1]?.to ?? null, sent }, 'Sent');
  } catch (err) {
    console.error('Invoice email error:', err);
    return ApiResponseBuilder.serverError('Failed to send the invoice');
  }
};
