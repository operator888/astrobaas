import type { APIRoute } from 'astro';
import { LocalDB } from '../../../../lib/localdb';
import { ApiResponseBuilder } from '../../../../lib/api-response';
import { canReadCommerce, canWriteCommerce } from '../../../../lib/auth';
import { recordAudit, AUDIT } from '../../../../lib/audit';
import {
  entitlementState, remainingDownloads, staffEntitlementAction, type StaffAction,
} from '../../../../lib/commerce/download-entitlements';
import { orderDownloadHistory } from '../../../../lib/commerce/download-log';
import { decodeLogCursor } from '../../../../core/download-log-query';
import { DOWNLOAD_EXPIRY_DAYS_MAX, DOWNLOAD_LIMIT_MAX } from '../../../../lib/product-fields';
import type { DownloadEntitlement, Order } from '../../../../core/models';

/**
 * `/api/orders/{id}/downloads` — one order's download entitlements, for staff.
 *
 *  GET   every entitlement with its state, count, limit, expiry and files,
 *        plus `log`: the order's download history from the download log
 *        (newest first, every attempt with its outcome, time, file, IP,
 *        User-Agent and bytes) and `log_next_cursor` for older rows
 *        (`?log_cursor=`, `?log_limit=` up to 1000)
 *  POST  { action: 'revoke' | 'restore' | 'reset', entitlement_id }
 *        { action: 'extend', entitlement_id, days?, downloads? } — more days
 *          (from the later of now and the current expiry) and/or more
 *          downloads per file
 *        { action: 'grant' } — create what a paid order is owed (an order
 *          older than this feature, or one that reached a paid status by a
 *          path that did not grant)
 *        { action: 'resend' } — email the buyer a fresh receipt link, whose
 *          downloads section mints fresh signed links
 *
 * The buyer's own view is /api/downloads?receipt=…, which never shows the
 * log, the file locations or other people's addresses.
 */
export const prerender = false;

const ACTIONS: readonly StaffAction[] = ['revoke', 'restore', 'reset', 'grant', 'extend', 'resend'];
/** Actions on the whole order rather than one entitlement. */
const ORDER_ACTIONS: readonly StaffAction[] = ['grant', 'resend'];

function shape(order: Order, ents: readonly DownloadEntitlement[]) {
  return {
    id: order.id,
    entitlements: ents.map((e) => ({
      ...e,
      state: entitlementState(e, order),
      remaining: remainingDownloads(e),
    })),
  };
}

/** A whole number in 1..max; undefined when absent; null when present and unusable. */
function positiveInt(v: unknown, max: number): number | undefined | null {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}

export const GET: APIRoute = async ({ params, locals, url }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (!canReadCommerce(user.role)) return ApiResponseBuilder.forbidden('Your role cannot view orders');
    await LocalDB.init();
    const order = (await LocalDB.getOrder(params.id!)) as Order | null;
    if (!order) return ApiResponseBuilder.notFound('Order');
    const cursor = url?.searchParams.get('log_cursor') || undefined;
    if (cursor && !decodeLogCursor(cursor)) {
      return ApiResponseBuilder.error(400, 'log_cursor is not one this API issued', undefined, { code: 'downloads.invalid_cursor' });
    }
    const limit = Number(url?.searchParams.get('log_limit') ?? '') || undefined;
    const history = await orderDownloadHistory(order.id, { cursor, limit });
    return ApiResponseBuilder.success({
      ...shape(order, order.entitlements ?? []),
      log: history.rows,
      log_next_cursor: history.next_cursor,
    });
  } catch (err) {
    console.error('Order downloads get error:', err);
    return ApiResponseBuilder.serverError('Failed to load downloads');
  }
};

export const POST: APIRoute = async ({ params, request, locals }) => {
  try {
    const user = locals.user;
    if (!user) return ApiResponseBuilder.unauthorized();
    if (!canWriteCommerce(user.role)) return ApiResponseBuilder.forbidden('Your role cannot update orders');
    await LocalDB.init();
    const body = (await request.json().catch(() => null)) as {
      action?: unknown; entitlement_id?: unknown; days?: unknown; downloads?: unknown;
    } | null;
    const action = body?.action;
    if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) {
      return ApiResponseBuilder.error(422, `action must be one of ${ACTIONS.join(', ')}`, undefined, { code: 'downloads.invalid_action' });
    }
    const entId = typeof body?.entitlement_id === 'string' ? body.entitlement_id : undefined;
    if (!(ORDER_ACTIONS as readonly string[]).includes(action) && !entId) {
      return ApiResponseBuilder.error(422, 'entitlement_id is required', undefined, { code: 'downloads.invalid_action' });
    }
    let extend: { days?: number; downloads?: number } = {};
    if (action === 'extend') {
      const days = positiveInt(body?.days, DOWNLOAD_EXPIRY_DAYS_MAX);
      const downloads = positiveInt(body?.downloads, DOWNLOAD_LIMIT_MAX);
      if (days === null || downloads === null || (days === undefined && downloads === undefined)) {
        return ApiResponseBuilder.error(422,
          `extend needs days (1–${DOWNLOAD_EXPIRY_DAYS_MAX}) and/or downloads (1–${DOWNLOAD_LIMIT_MAX})`,
          undefined, { code: 'downloads.invalid_extend' });
      }
      extend = { ...(days ? { days } : {}), ...(downloads ? { downloads } : {}) };
    }
    const r = await staffEntitlementAction(params.id!, action as StaffAction, entId, Date.now(), extend);
    if (!r.ok) {
      if (r.status === 404) return ApiResponseBuilder.notFound(r.message.startsWith('Order') ? 'Order' : 'Entitlement');
      return ApiResponseBuilder.error(r.status, r.message);
    }
    recordAudit(AUDIT.ORDER_DOWNLOADS_UPDATE, {
      actor: user.id,
      target: r.order.id,
      metadata: { order: r.order.id, action, ...(entId ? { entitlement: entId } : {}), ...extend },
    });
    return ApiResponseBuilder.success(
      { ...shape(r.order, r.entitlements), ...(r.sent ? { sent: true } : {}) },
      action === 'resend' ? 'Download links sent' : 'Downloads updated',
    );
  } catch (err) {
    console.error('Order downloads action error:', err);
    return ApiResponseBuilder.serverError('Failed to update downloads');
  }
};
