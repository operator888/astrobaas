/**
 * GET /api/orders/downloads — the downloads report, for staff.
 *
 * Every download attempt in the download log (lib/commerce/download-log.ts),
 * newest first, filtered by:
 *
 *   from, to      a date (YYYY-MM-DD; `to` is inclusive of that day) or an ISO time
 *   product_id    one product
 *   customer      an email address or a customer id (orders matched by either)
 *   order         an order id or number
 *   outcome       success | expired | limit_reached | revoked | not_found |
 *                 not_available | file_missing | busy
 *   limit, cursor paging (newest first; `next_cursor` for the next page)
 *
 * `?format=csv` returns every matching row (at most 50,000; narrow the dates
 * beyond that) as a CSV attachment instead of a page. Cells are defused against
 * spreadsheet formulas: a User-Agent is text anyone can type.
 *
 * A filter that is present but unusable is a 400, never "match everything":
 * an operator exporting one customer's history must not receive everyone's.
 *
 * Staff who can read orders (admin, manager). The log holds addresses and
 * browsers — personal data — so it is never public and never in the change feed.
 */
import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { canReadCommerce } from '../../../lib/auth';
import {
  DownloadReportFilterError, downloadReport, downloadReportCsv, parseReportFilters,
} from '../../../lib/commerce/download-log';

export const prerender = false;

export const GET: APIRoute = async ({ url, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (!canReadCommerce(user.role)) return ApiResponseBuilder.forbidden('Your role cannot view orders');
    await LocalDB.init();
    const { filters, errors } = parseReportFilters(url.searchParams);
    if (errors.length) {
      return ApiResponseBuilder.error(400, errors.join('; '), undefined, { code: 'downloads.invalid_filter' });
    }
    if (url.searchParams.get('format') === 'csv') {
      const { csv, rows, truncated } = await downloadReportCsv(filters);
      const day = new Date().toISOString().slice(0, 10);
      return new Response(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="downloads-${day}.csv"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Row-Count': String(rows),
          ...(truncated ? { 'X-Truncated': 'true' } : {}),
        },
      });
    }
    const report = await downloadReport(filters);
    const res = ApiResponseBuilder.success(report.rows, undefined, {
      next_cursor: report.next_cursor,
      counts: report.counts,
      total: report.total,
    });
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  } catch (err) {
    if (err instanceof DownloadReportFilterError) {
      return ApiResponseBuilder.error(400, err.message, undefined, { code: 'downloads.invalid_filter' });
    }
    console.error('Downloads report error:', err);
    return ApiResponseBuilder.serverError('Could not load the downloads report');
  }
};
