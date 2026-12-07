/**
 * `GET /api/invoice-records/{id}/pdf` — one invoice or credit-memo RECORD as
 * a PDF file.
 *
 * Two ways in, and only two:
 *  - staff who may read orders, for any record (drafts included);
 *  - the buyer, with the receipt token from their confirmation email
 *    (`?token=`), for a FINAL record of the order that token names — under
 *    exactly the receipt's rules (`receiptIsAvailable`: not erased, not
 *    cancelled).
 *
 * Everything else — a bad token, a token for another order, a draft, an
 * unknown id — is the same 404, so the route is not an oracle for which
 * records exist.
 *
 * WHICH bytes (`documentPdf` in invoice-records.ts):
 *  - the issuer's own PDF when its issuer returned one (`private_ref`
 *    streamed, `url` redirected to);
 *  - else the ARCHIVE written when the document got its number, checked
 *    against its SHA-256 — never a fresh render, so an issued document does
 *    not change when the template does. A checksum mismatch is a 500 and an
 *    error report, never a quiet re-render;
 *  - else (no number yet, numbering off, or finalised before archiving
 *    existed) a render of the record as it is, which says plainly when it is
 *    not a tax document.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../lib/localdb';
import { canReadCommerce } from '../../../../lib/auth';
import { settingsMap } from '../../../../lib/settings-map';
import { readReceiptToken, receiptIsAvailable } from '../../../../lib/commerce/receipt';
import { documentPdf, findInvoiceDocument } from '../../../../lib/commerce/invoice-records';
import { invoicePdfFilename } from '../../../../lib/commerce/invoice-pdf';
import { documentNumberOf } from '../../../../lib/commerce/invoice-records-rules';
import { reportError } from '../../../../lib/observability';

export const prerender = false;

function notFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Cache-Control': 'no-store, private', 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

export const GET: APIRoute = async ({ params, url, locals }) => {
  await LocalDB.init();
  const found = await findInvoiceDocument(String(params.id ?? ''));
  if (!found) return notFound();
  const { order, doc } = found;

  const staff = !!locals.user && canReadCommerce(locals.user.role);
  if (!staff) {
    const tokenOrder = readReceiptToken(url.searchParams.get('token'));
    if (!tokenOrder || tokenOrder !== order.id) return notFound();
    if (!receiptIsAvailable(order)) return notFound();
    if (doc.status !== 'final') return notFound();
  }

  const settings = settingsMap((await LocalDB.getSettings()) as { key: string; value: unknown }[]);
  let pdf: Awaited<ReturnType<typeof documentPdf>>;
  try {
    pdf = await documentPdf(found, settings);
  } catch (err) {
    reportError(err, { where: 'invoice-record.pdf' });
    return new Response('PDF unavailable', { status: 500, headers: { 'Cache-Control': 'no-store, private' } });
  }
  if (pdf.kind === 'link') {
    return new Response(null, { status: 302, headers: { Location: pdf.url, 'Cache-Control': 'no-store, private' } });
  }
  if (pdf.kind === 'error') {
    reportError(new Error(`${doc.id}: ${pdf.message}`), { where: 'invoice-record.pdf' });
    return new Response('PDF unavailable', { status: 500, headers: { 'Cache-Control': 'no-store, private' } });
  }

  return new Response(Buffer.from(pdf.bytes), {
    headers: {
      'Content-Type': 'application/pdf',
      // inline: staff open it from the order screen to read it; the buyer's
      // browser offers to save it either way.
      'Content-Disposition': `inline; filename="${invoicePdfFilename(doc, order.number, documentNumberOf(doc))}"`,
      'Cache-Control': 'no-store, private',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Length': String(pdf.bytes.length),
      // Which bytes these are: the archive, the issuer's own, or a render.
      'X-Invoice-Source': pdf.source,
    },
  });
};
