/**
 * The download log: one row per download ATTEMPT, success and failure.
 *
 * ## Why it has its own collection
 *
 * Downloads used to be logged on the entitlement (`DownloadEntitlement.log`),
 * on the order, capped at the newest 50 entries — so a busy file lost its
 * history, a refusal left no trace at all, and a report across orders meant
 * reading every order. Now every attempt is a {@link DownloadLogRow} in its own
 * collection on every driver (lowdb/libSQL `downloadLog`, relational
 * `download_log`). The order keeps only its SUMMARY: `download_count`,
 * `file_counts` and `last_download_at` on each entitlement.
 *
 * NOT a custom entity: custom-entity writes are content changes, and the
 * content change feed is public. A download log there would publish when each
 * order's files were fetched. Its storage methods never touch the feed.
 *
 * ## What a row holds
 *
 * Time, order, entitlement, line, product, the file's NAME (never its URL or
 * private id), the outcome, bytes served, and the requester's address and
 * User-Agent — read through `requestClient(locals)` (lib/client-address.ts),
 * the same identity the core rate limiter charges, UA capped at 512.
 *
 * A forged or expired signature is NOT logged: it names no order that can be
 * trusted, and logging it would let anyone write rows.
 *
 * ## Retention — why two years
 *
 * `downloads_log_retention_days`, default 730, minimum 30, maximum 3650. The
 * log is personal data (address, browser), so it may be kept only as long as
 * its purpose needs (GDPR Art. 5(1)(e)). Its purpose is evidence that a
 * purchased file was delivered — and the longest ordinary dispute over that is
 * the trader's liability for digital content: at least TWO YEARS from supply
 * under Directive (EU) 2019/770, Art. 11(2) (in Germany § 327j BGB). Card
 * chargeback windows end well inside that (Visa and Mastercard allow at most
 * 540 days). A shop with a longer legal need raises it; one with a shorter one
 * lowers it. The scheduler purges older rows; the order's counts are not
 * touched by the purge.
 *
 * ## Erasure
 *
 * An erased order's rows lose ip and ua and keep everything else, so the
 * shop's counts of what was delivered survive (lib/gdpr.ts).
 *
 * ## Refusals are throttled, served downloads are not
 *
 * Before the log, a refused request wrote nothing; now it writes a row. A
 * leaked link fetched from many addresses would otherwise turn every refusal
 * into a database write (a whole-file rewrite on the document drivers). So at
 * most REFUSAL_ROWS_PER_MINUTE refusal rows are written per entitlement and
 * outcome per minute; the rest are not logged. Every SERVED download is
 * logged — it is also a counted write on the order already.
 *
 * The pure half (settings, the row builder, filter parsing, the migration) is
 * download-log-rows.ts, re-exported here.
 */
import { LocalDB } from '../localdb';
import { settingsMap } from '../settings-map';
import { toCsv } from '../csv';
import {
  DOWNLOAD_LOG_ORDER_IDS_MAX, DOWNLOAD_LOG_PAGE_MAX, decodeLogCursor,
  type DownloadLogQuery, type DownloadLogPage,
} from '../../core/download-log-query';
import type { DownloadLogRow, DownloadOutcome, Order } from '../../core/models';
import {
  DOWNLOAD_CSV_COLUMNS, buildDownloadLogRow, resolveLogRetentionDays,
  type DownloadAttempt, type DownloadReportFilters,
} from './download-log-rows';

export * from './download-log-rows';

/* --------------------------------------------------------------- writes --- */

/** Refusal rows written per entitlement and outcome per minute; see the header. */
export const REFUSAL_ROWS_PER_MINUTE = 20;

/**
 * Write one attempt. Never throws: a download must never fail because its
 * log row could not be written. Returns the row written, or null (not
 * written: a throttled refusal, or a storage error).
 */
export async function recordDownloadAttempt(a: DownloadAttempt): Promise<DownloadLogRow | null> {
  try {
    if (a.outcome !== 'success') {
      const { sharedRateLimitStore } = await import('../rate-limit');
      const key = `dl-refusal-log:${a.orderId}:${a.entitlement?.id ?? a.entitlementId ?? '-'}:${a.outcome}`;
      if (!(await sharedRateLimitStore().hit(key, 60_000, REFUSAL_ROWS_PER_MINUTE))) return null;
    }
    const row = buildDownloadLogRow(a);
    await LocalDB.appendDownloadLog(row);
    return row;
  } catch (err) {
    console.error('[downloads] could not write the download log:', err instanceof Error ? err.message : err);
    return null;
  }
}

/* ------------------------------------------------------------- queries --- */

/** A report filter that cannot be answered honestly. The route turns it into a 400. */
export class DownloadReportFilterError extends Error {}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const hasDownloads = (o: Order) => Array.isArray(o.entitlements) && o.entitlements.length > 0;

/**
 * The orders a customer or order filter names — by email AND customer id,
 * the GDPR export's rule (a guest order carries the address and no customer).
 * Only orders with downloads can have rows, so only those are kept. `null` =
 * no such filter. More than DOWNLOAD_LOG_ORDER_IDS_MAX is an ERROR, never a
 * silent cut: a report for one customer must be that customer's whole report.
 */
async function orderIdsFor(filters: DownloadReportFilters): Promise<string[] | null> {
  if (!filters.customer && !filters.order) return null;
  let ids: Set<string> | null = null;
  if (filters.order) {
    const byId = (await LocalDB.getOrder(filters.order).catch(() => null)) as Order | null;
    const o = byId ?? ((await LocalDB.getOrderByNumber(filters.order).catch(() => null)) as Order | null);
    ids = new Set(o ? [o.id] : []);
  }
  if (filters.customer) {
    const c = norm(filters.customer);
    const mine = ((await LocalDB.getOrders()) as Order[])
      .filter((o) => hasDownloads(o) && (norm(o.email) === c || (!!o.customer_id && String(o.customer_id) === filters.customer)));
    const set = new Set(mine.map((o) => o.id));
    ids = ids ? new Set([...ids].filter((id) => set.has(id))) : set;
  }
  const out = [...(ids ?? [])];
  if (out.length > DOWNLOAD_LOG_ORDER_IDS_MAX) {
    throw new DownloadReportFilterError(
      `This customer has ${out.length} orders with downloads; the report covers at most ${DOWNLOAD_LOG_ORDER_IDS_MAX}. Narrow it by order or date.`,
    );
  }
  return out;
}

/** The storage query for a set of report filters. Throws DownloadReportFilterError. */
export async function toLogQuery(filters: DownloadReportFilters): Promise<DownloadLogQuery> {
  const q: DownloadLogQuery = {};
  const ids = await orderIdsFor(filters);
  if (ids) q.order_ids = ids;
  if (filters.product_id) q.product_id = filters.product_id;
  if (filters.outcome) q.outcome = filters.outcome;
  if (filters.from) q.from = filters.from;
  if (filters.to) q.to = filters.to;
  if (filters.limit) q.limit = filters.limit;
  const after = decodeLogCursor(filters.cursor);
  if (after) q.after = after;
  return q;
}

/** A report row: the stored row plus what staff need to read it. */
export interface DownloadReportRow extends DownloadLogRow {
  order_number?: string;
  /** The order line's name (what was bought), from the order. */
  item?: string;
}

/**
 * Add the order number and line name. ONE storage read for all the orders a
 * batch of rows names (getOrdersByIds), cached across batches by the caller's
 * map — never a read per row.
 */
export async function enrichLogRows(
  rows: readonly DownloadLogRow[],
  cache: Map<string, Order | null> = new Map(),
): Promise<DownloadReportRow[]> {
  const missing = [...new Set(rows.map((r) => r.order_id))].filter((id) => !cache.has(id));
  if (missing.length) {
    const found = (await LocalDB.getOrdersByIds(missing).catch(() => [])) as Order[];
    const byId = new Map(found.map((o) => [o.id, o]));
    for (const id of missing) cache.set(id, byId.get(id) ?? null);
  }
  return rows.map((r) => {
    const o = cache.get(r.order_id);
    const row: DownloadReportRow = { ...r };
    if (o?.number) row.order_number = String(o.number);
    const item = typeof r.line === 'number' ? o?.items?.[r.line]?.name : undefined;
    if (item) row.item = String(item);
    return row;
  });
}

export interface DownloadReport {
  rows: DownloadReportRow[];
  next_cursor: string | null;
  /** Rows matching the filters, all pages, by outcome. */
  counts: Partial<Record<DownloadOutcome, number>>;
  total: number;
}

export async function downloadReport(filters: DownloadReportFilters): Promise<DownloadReport> {
  const q = await toLogQuery(filters);
  const page: DownloadLogPage = await LocalDB.queryDownloadLog(q);
  const counts = await LocalDB.countDownloadLog({ ...q, after: null });
  return {
    rows: await enrichLogRows(page.rows),
    next_cursor: page.next_cursor,
    counts,
    total: Object.values(counts).reduce((n, v) => n + (v ?? 0), 0),
  };
}

/** Rows one CSV export may carry. Beyond that, narrow the dates. */
export const DOWNLOAD_CSV_MAX_ROWS = 50_000;

/**
 * Every matching row as CSV, newest first, at most DOWNLOAD_CSV_MAX_ROWS.
 * Cells go through the shared CSV writer, which defuses spreadsheet formulas —
 * a User-Agent is attacker-typed text.
 */
export async function downloadReportCsv(filters: DownloadReportFilters): Promise<{ csv: string; rows: number; truncated: boolean }> {
  const base = await toLogQuery({ ...filters, cursor: undefined, limit: DOWNLOAD_LOG_PAGE_MAX });
  const cache = new Map<string, Order | null>();
  const all: DownloadReportRow[] = [];
  let after: DownloadLogQuery['after'] = null;
  let truncated = false;
  for (;;) {
    const page: DownloadLogPage = await LocalDB.queryDownloadLog({ ...base, after });
    all.push(...(await enrichLogRows(page.rows, cache)));
    if (all.length >= DOWNLOAD_CSV_MAX_ROWS) { truncated = !!page.next_cursor || all.length > DOWNLOAD_CSV_MAX_ROWS; break; }
    if (!page.next_cursor) break;
    after = decodeLogCursor(page.next_cursor);
    if (!after) break;
  }
  const rows = all.slice(0, DOWNLOAD_CSV_MAX_ROWS);
  return {
    csv: toCsv(DOWNLOAD_CSV_COLUMNS, rows as unknown as Record<string, unknown>[]),
    rows: rows.length,
    truncated,
  };
}

/** One order's history, newest first — for the order panel and the staff API. */
export async function orderDownloadHistory(orderId: string, opts: { limit?: number; cursor?: string } = {}): Promise<DownloadLogPage> {
  const after = decodeLogCursor(opts.cursor);
  return LocalDB.queryDownloadLog({ order_ids: [orderId], limit: opts.limit ?? 200, ...(after ? { after } : {}) });
}

/* ------------------------------------------------------------ retention --- */

/** How often the purge runs at most, per process. It is a cheap indexed delete, but once an hour is plenty. */
export const PURGE_INTERVAL_MS = 3_600_000;
let lastPurgeAt = 0;

/**
 * Delete rows older than the retention window. Throttled to once an hour per
 * process (`force` skips that). Never throws — it runs inside the scheduler's
 * sweep beside publishing and backups.
 */
export async function sweepDownloadLog(now: number = Date.now(), opts: { force?: boolean } = {}): Promise<{ purged: number; before: string | null }> {
  try {
    if (!opts.force && now - lastPurgeAt < PURGE_INTERVAL_MS) return { purged: 0, before: null };
    lastPurgeAt = now;
    const settings = settingsMap((await LocalDB.getSettings()) as { key: string; value: unknown }[]);
    const days = resolveLogRetentionDays(settings);
    const before = new Date(now - days * 86_400_000).toISOString();
    return { purged: await LocalDB.purgeDownloadLog(before), before };
  } catch (err) {
    console.error('[downloads] log purge failed:', err instanceof Error ? err.message : err);
    return { purged: 0, before: null };
  }
}
