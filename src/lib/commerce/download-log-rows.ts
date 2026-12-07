/**
 * The download log's PURE half: settings, the row builder, report-filter
 * parsing, and the migration of legacy on-order logs. No LocalDB import —
 * migrations.ts (which localdb.ts imports) uses it, and a module that reached
 * LocalDB from there would be a cycle and, in test bundles, a second LocalDB.
 *
 * The storage-bound half (writing, querying, the report, the purge) is
 * download-log.ts, which re-exports everything here. The why of the log —
 * its own collection, retention, erasure — is in that file's header.
 */
import crypto from 'node:crypto';
import { settingInt } from '../settings-map';
import { capUserAgent, type RequestClient } from '../client-address';
import { clampLogLimit, decodeLogCursor } from '../../core/download-log-query';
import {
  DOWNLOAD_OUTCOMES,
  type DownloadEntitlement, type DownloadLogRow, type DownloadOutcome, type Order,
} from '../../core/models';
import type { Storage } from '../../core/storage';

/* ------------------------------------------------------------ settings --- */

export const DOWNLOAD_LOG_SETTING_KEYS = {
  /** Days a log row is kept. See download-log.ts for why 730. */
  retentionDays: 'downloads_log_retention_days',
} as const;

export const DEFAULT_LOG_RETENTION_DAYS = 730;
export const MIN_LOG_RETENTION_DAYS = 30;
export const MAX_LOG_RETENTION_DAYS = 3650;

export function resolveLogRetentionDays(settings: Record<string, unknown> | null | undefined): number {
  return settingInt((settings ?? {})[DOWNLOAD_LOG_SETTING_KEYS.retentionDays], DEFAULT_LOG_RETENTION_DAYS,
    { min: MIN_LOG_RETENTION_DAYS, max: MAX_LOG_RETENTION_DAYS });
}

/* ----------------------------------------------------------------- rows --- */

export const isDownloadOutcome = (v: unknown): v is DownloadOutcome =>
  typeof v === 'string' && (DOWNLOAD_OUTCOMES as readonly string[]).includes(v);

export function newDownloadLogId(): string {
  return `dlg_${crypto.randomBytes(12).toString('hex')}`;
}

export interface DownloadAttempt {
  orderId: string;
  outcome: DownloadOutcome;
  entitlement?: Pick<DownloadEntitlement, 'id' | 'line' | 'product_id' | 'files'> | null;
  /** The entitlement id from the link, when the entitlement itself was not found. */
  entitlementId?: string;
  fileIndex?: number;
  client?: Pick<RequestClient, 'ip' | 'ua'> | null;
  bytes?: number;
  delivery?: 'stream' | 'redirect';
  /**
   * The order is erased: the attempt is logged without ip/ua. An erased
   * order's person asked to be forgotten; a fresh row must not undo that.
   */
  erased?: boolean;
  now?: number;
}

/** The row for one attempt. Pure apart from the random id. */
export function buildDownloadLogRow(a: DownloadAttempt): DownloadLogRow {
  const row: DownloadLogRow = {
    id: newDownloadLogId(),
    at: new Date(a.now ?? Date.now()).toISOString(),
    order_id: String(a.orderId),
    outcome: a.outcome,
  };
  const ent = a.entitlement ?? null;
  const entId = ent?.id ?? a.entitlementId;
  if (entId) row.entitlement_id = entId;
  if (ent && Number.isInteger(ent.line)) row.line = ent.line;
  if (ent?.product_id) row.product_id = String(ent.product_id);
  if (typeof a.fileIndex === 'number' && Number.isInteger(a.fileIndex) && a.fileIndex >= 0) {
    row.file_index = a.fileIndex;
    // The NAME the entitlement lists — never the url or the private id.
    const name = ent?.files?.[a.fileIndex]?.name;
    if (name) row.file = String(name).slice(0, 200);
  }
  if (!a.erased) {
    const ip = a.client?.ip;
    if (typeof ip === 'string' && ip) row.ip = ip.slice(0, 64);
    const ua = capUserAgent(a.client?.ua);
    if (ua) row.ua = ua;
  }
  if (typeof a.bytes === 'number' && Number.isFinite(a.bytes) && a.bytes >= 0) row.bytes = Math.floor(a.bytes);
  if (a.delivery) row.delivery = a.delivery;
  return row;
}

/* ------------------------------------------------------- report filters --- */

export interface DownloadReportFilters {
  from?: string;
  to?: string;
  product_id?: string;
  /** An email address or a customer id. */
  customer?: string;
  /** An order id or order number. */
  order?: string;
  outcome?: DownloadOutcome;
  limit?: number;
  cursor?: string;
}

/** A date or date-time from a query string, as an ISO bound; `endOfDay` moves a bare date to the next midnight. */
function isoBound(raw: string | null | undefined, endOfDay: boolean): string | undefined | null {
  if (raw === null || raw === undefined || raw.trim() === '') return undefined;
  const s = raw.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const ms = Date.parse(dateOnly ? `${s}T00:00:00Z` : s);
  if (!Number.isFinite(ms)) return null;
  return new Date(dateOnly && endOfDay ? ms + 86_400_000 : ms).toISOString();
}

/**
 * The report's filters from a query string. `errors` names every parameter
 * that was present but unusable — a filter that silently matched everything
 * would hand an operator the wrong report.
 */
export function parseReportFilters(params: URLSearchParams): { filters: DownloadReportFilters; errors: string[] } {
  const errors: string[] = [];
  const filters: DownloadReportFilters = {};
  const from = isoBound(params.get('from'), false);
  if (from === null) errors.push('from must be a date (YYYY-MM-DD) or an ISO date-time');
  else if (from) filters.from = from;
  const to = isoBound(params.get('to'), true);
  if (to === null) errors.push('to must be a date (YYYY-MM-DD) or an ISO date-time');
  else if (to) filters.to = to;
  const text = (k: string, max = 200) => {
    const v = params.get(k);
    if (v === null || v.trim() === '') return undefined;
    if (v.length > max) { errors.push(`${k} is too long`); return undefined; }
    return v.trim();
  };
  filters.product_id = text('product_id') ?? text('product');
  filters.customer = text('customer');
  filters.order = text('order');
  const outcome = text('outcome');
  if (outcome !== undefined) {
    if (isDownloadOutcome(outcome)) filters.outcome = outcome;
    else errors.push(`outcome must be one of ${DOWNLOAD_OUTCOMES.join(', ')}`);
  }
  const limit = params.get('limit');
  if (limit !== null && limit !== '') filters.limit = clampLogLimit(Number(limit));
  const cursor = params.get('cursor');
  if (cursor) {
    if (decodeLogCursor(cursor)) filters.cursor = cursor;
    else errors.push('cursor is not one this API issued');
  }
  for (const k of Object.keys(filters) as (keyof DownloadReportFilters)[]) if (filters[k] === undefined) delete filters[k];
  return { filters, errors };
}

export const DOWNLOAD_CSV_COLUMNS = [
  'at', 'outcome', 'order_number', 'order_id', 'item', 'product_id', 'line', 'file', 'bytes', 'delivery', 'ip', 'ua', 'entitlement_id', 'source',
] as const;

/* ------------------------------------------------------------ migration --- */

/**
 * The deterministic id of a legacy entry, so running the migration twice
 * writes each row once (appends are insert-or-ignore on the id).
 */
export function legacyLogRowId(orderId: string, entId: string, index: number, at: string): string {
  return `dlg_${crypto.createHash('sha256').update(`${orderId}|${entId}|${index}|${at}`).digest('hex').slice(0, 24)}`;
}

/** A legacy entitlement's log as download-log rows. Pure. */
export function legacyLogRows(orderId: string, ent: DownloadEntitlement): DownloadLogRow[] {
  const log = Array.isArray(ent.log) ? ent.log : [];
  return log.flatMap((e, i) => {
    if (!e || typeof e.at !== 'string') return [];
    const fileIndex = (ent.files ?? []).findIndex((f) => f.name === e.file);
    const row: DownloadLogRow = {
      id: legacyLogRowId(orderId, ent.id, i, e.at),
      at: e.at,
      order_id: orderId,
      entitlement_id: ent.id,
      line: ent.line,
      product_id: ent.product_id,
      outcome: 'success',
      source: 'migration',
    };
    if (e.file) row.file = String(e.file);
    if (fileIndex >= 0) row.file_index = fileIndex;
    if (typeof e.ip === 'string' && e.ip) row.ip = e.ip;
    return [row];
  });
}

/**
 * Migration 18's half for the log: every legacy entitlement log becomes rows
 * in the collection — ONE batched append per order — then is removed from the
 * order (compare-and-set, so a download landing at the same moment is not
 * lost; the loser re-reads). `last_download_at` is filled from the newest
 * legacy entry. Idempotent. `fillSizes` lets the caller measure frozen files
 * in the same write.
 */
export async function migrateLegacyDownloadLogs(
  storage: Pick<Storage, 'getOrders' | 'getOrder' | 'compareAndSetOrderField' | 'appendDownloadLogRows'>,
  fillSizes?: (ents: DownloadEntitlement[]) => Promise<DownloadEntitlement[]>,
): Promise<{ orders: number; rows: number }> {
  let orders = 0;
  let rows = 0;
  for (const listed of (await storage.getOrders()) as Order[]) {
    if (!Array.isArray(listed.entitlements) || listed.entitlements.length === 0) continue;
    for (let attempt = 0; attempt < 12; attempt++) {
      const order = (attempt === 0 ? listed : await storage.getOrder(listed.id)) as Order | null;
      const ents = order && Array.isArray(order.entitlements) ? order.entitlements : [];
      if (!order || ents.length === 0) break;
      const legacy = ents.flatMap((e) => legacyLogRows(order.id, e));
      if (legacy.length) rows += await storage.appendDownloadLogRows(legacy);
      let next: DownloadEntitlement[] = ents.map((e) => {
        if (!Array.isArray(e.log)) return e;
        const { log, ...rest } = e;
        const newest = log.reduce<string | undefined>((m, x) => (x?.at && (!m || x.at > m) ? x.at : m), undefined);
        return (newest && !rest.last_download_at ? { ...rest, last_download_at: newest } : rest) as DownloadEntitlement;
      });
      if (fillSizes) next = await fillSizes(next);
      if (JSON.stringify(next) === JSON.stringify(ents)) break;
      const w = await storage.compareAndSetOrderField(order.id, 'entitlements', (order as { entitlements?: unknown }).entitlements, next);
      if (w.outcome === 'applied') { orders += 1; break; }
      if (w.outcome === 'missing') break;
    }
  }
  return { orders, rows };
}
