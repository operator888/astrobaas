/**
 * The download log's query spec — defined once, honoured by every storage
 * driver (lowdb/libSQL filter in memory with `matchesDownloadLogQuery`; the
 * relational driver translates the same fields to SQL). tests/download-log
 * drives both with the same expectations.
 *
 * Order: NEWEST FIRST by `(at, id)`. Timestamps collide (two downloads in one
 * millisecond), so the id is part of the order and of the cursor: `(at, id)`
 * is a total order and a cursor names exactly one position — the same reason
 * the change feed pages that way (core/change-feed.ts).
 */
import type { DownloadLogRow, DownloadOutcome } from './models';
import { decodeChangeCursor, encodeChangeCursor } from './change-feed';

export interface DownloadLogQuery {
  /** Only rows of these orders. An EMPTY list matches nothing. */
  order_ids?: readonly string[];
  product_id?: string;
  outcome?: DownloadOutcome;
  /** Inclusive lower bound on `at` (ISO). */
  from?: string;
  /** Exclusive upper bound on `at` (ISO). */
  to?: string;
  /** Page size; clamped to 1..DOWNLOAD_LOG_PAGE_MAX. */
  limit?: number;
  /** Rows strictly OLDER than this position (from `next_cursor`). */
  after?: { at: string; id: string } | null;
}

export interface DownloadLogPage {
  rows: DownloadLogRow[];
  /** Pass back as `cursor` for the next (older) page; null on the last page. */
  next_cursor: string | null;
}

export const DOWNLOAD_LOG_PAGE_DEFAULT = 100;
export const DOWNLOAD_LOG_PAGE_MAX = 1000;
/** Orders one query may name. A customer filter resolving to more is cut here. */
export const DOWNLOAD_LOG_ORDER_IDS_MAX = 500;

export function clampLogLimit(limit: unknown): number {
  const n = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(n) || n < 1) return DOWNLOAD_LOG_PAGE_DEFAULT;
  return Math.min(DOWNLOAD_LOG_PAGE_MAX, Math.floor(n));
}

/** Does one row pass the query's filters (not the cursor)? */
export function matchesDownloadLogQuery(row: DownloadLogRow, q: DownloadLogQuery, orderIds?: ReadonlySet<string>): boolean {
  if (q.order_ids && !(orderIds ? orderIds.has(row.order_id) : q.order_ids.includes(row.order_id))) return false;
  if (q.product_id !== undefined && row.product_id !== q.product_id) return false;
  if (q.outcome !== undefined && row.outcome !== q.outcome) return false;
  if (q.from !== undefined && !(row.at >= q.from)) return false;
  if (q.to !== undefined && !(row.at < q.to)) return false;
  return true;
}

/** Newest first, ties broken by id descending. */
export function compareLogRowsNewestFirst(a: Pick<DownloadLogRow, 'at' | 'id'>, b: Pick<DownloadLogRow, 'at' | 'id'>): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

/** Is `row` strictly after the cursor position in newest-first order (i.e. older)? */
export function isAfterCursor(row: Pick<DownloadLogRow, 'at' | 'id'>, after: { at: string; id: string }): boolean {
  return row.at < after.at || (row.at === after.at && row.id < after.id);
}

/** An opaque cursor for the position of `row` (the change feed's encoding: Web APIs only). */
export function encodeLogCursor(row: Pick<DownloadLogRow, 'at' | 'id'>): string {
  return encodeChangeCursor({ ts: row.at, id: row.id });
}

/** The position a cursor names, or null for junk. */
export function decodeLogCursor(cursor: unknown): { at: string; id: string } | null {
  const c = decodeChangeCursor(typeof cursor === 'string' ? cursor : null);
  return c ? { at: c.ts, id: c.id } : null;
}

/**
 * One page from rows already in memory — the document drivers' whole query.
 * The relational driver does the same in SQL.
 */
export function pageDownloadLog(all: readonly DownloadLogRow[], q: DownloadLogQuery): DownloadLogPage {
  const limit = clampLogLimit(q.limit);
  const after = q.after ?? null;
  const ids = q.order_ids ? new Set(q.order_ids) : undefined;
  const rows = all
    .filter((r) => matchesDownloadLogQuery(r, q, ids) && (!after || isAfterCursor(r, after)))
    .sort(compareLogRowsNewestFirst);
  const page = rows.slice(0, limit);
  return {
    rows: page,
    next_cursor: rows.length > limit && page.length ? encodeLogCursor(page[page.length - 1]) : null,
  };
}
