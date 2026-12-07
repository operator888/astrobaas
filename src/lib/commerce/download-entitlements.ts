/**
 * Download entitlements: who may download which purchased file, how often,
 * until when — and the signed links that let them.
 *
 * ## Why this file exists
 *
 * The roadmap said digital downloads were shipped. What shipped was a field:
 * `Product.downloads = [{ name, url }]`, published in full on the public
 * product API. No record of who bought what, no limit, no expiry, no log — and
 * the "paid" file's URL readable by anyone who asked for the catalogue. This
 * is the feature that field implied.
 *
 * ## The model
 *
 * One {@link DownloadEntitlement} per paid order line of a downloadable
 * product, stored ON THE ORDER (`Order.entitlements`). On the order because it
 * is a fact about that purchase: it is backed up, exported to the buyer and
 * erased with the order, and it needs no fourth table on three drivers.
 *
 * - **Granted** when the order reaches `processing` or `completed` — the
 *   statuses that mean "paid, being worked on" (payments/capture.ts moves a
 *   paid order to `processing`; staff move a bank-transfer order there when
 *   the money arrives). NOT on `on-hold`: a risk-held order is paid and
 *   deliberately not fulfilled until a person has looked.
 * - **Revoked** when the order is cancelled or refunded in full (the refund
 *   path moves a fully refunded order to `refunded`). Re-opening the order
 *   lifts those automatic revocations; a STAFF revocation stays.
 * - Both are also checked LIVE on every download: a link works only while the
 *   order is in a granting status, whatever the stored record says. So a
 *   missed hook, or a status written by some other path, fails closed.
 *
 * ## The count cannot be overrun
 *
 * The limit is PER FILE, as the plan states it ("limit 5: each file up to 5
 * times"): a bundle of three files with a limit of 2 lets the buyer fetch
 * each file twice. `download_count` is the total, `file_counts` per file.
 *
 * Counting is read-modify-write ("4 of 5 used, make it 5"), so two downloads
 * at once would both read 4 and both be allowed. The write is the order
 * compare-and-set primitive (`Storage.compareAndSetOrderField`, the one the
 * order-tags work introduced): it lands only if the entitlements are still
 * what this request read, and a loser re-reads and decides again. A download
 * is counted when it is GRANTED, before a byte is sent — an interrupted
 * transfer uses one of the downloads.
 *
 * ## The log
 *
 * Every attempt — served or refused — is a row in the download log, its own
 * collection (download-log.ts). The order keeps only the summary: the counts
 * and `last_download_at`. Orders from before the log stored the newest 50
 * downloads on the entitlement (`log`); migration 18 moved those into the
 * collection.
 *
 * ## Links
 *
 * A link is `/api/downloads/<token>`, the token an HMAC (the same purpose-
 * tagged signing every other token here uses, `signPurposeToken('download')`)
 * over the order, the entitlement and the file. It is minted when shown and
 * never stored, and it expires after `downloads_link_ttl_hours` (24 by
 * default) or at the entitlement's own expiry, whichever is first. The file's
 * real location is never in it:
 *
 * - a PRIVATE file is streamed by the core from the private uploads directory;
 * - an https file is reached by a redirect issued only after every check
 *   passes — the URL is then visible to the buyer, which is the documented
 *   cost of hosting it elsewhere.
 *
 * ## Why the email carries no download link
 *
 * Mail scanners (Outlook Safe Links, corporate gateways) fetch every link in a
 * message to check it. A counted link in an email would spend the buyer's
 * downloads before they open it. The email names the files and links to the
 * RECEIPT, whose own link has always been in the confirmation; the receipt
 * page mints fresh download links each time it is opened.
 */
import crypto from 'node:crypto';
import { LocalDB } from '../localdb';
import { signPurposeToken, verifyPurposeToken } from '../auth';
import { settingBool, settingInt, settingStr, settingsMap } from '../settings-map';
import { isErased } from './order-lookup';
import { escapeHtml as esc } from '../escape-html';
import { emailStrings } from './email-strings';
import { emailDate, resolveEmailLocale } from '../email-locale';
import { storedTemplateValue } from '../email-templates';
import { emailLayoutHtml, emailFooterText, buttonHtml } from '../email-layout';
import { customerName, safeRender } from './order-confirmation';
import { readPrivateFileMeta, openPrivateFileStream } from '../media/private-files';
import { recordDownloadAttempt } from './download-log';
import type { RequestClient } from '../client-address';

export { measureDownloadSize, withDownloadSizes } from './download-files';
import {
  DOWNLOAD_EXPIRY_DAYS_MAX, DOWNLOAD_LIMIT_MAX, normalizeDownloads, privateDownloadId,
} from '../product-fields';
import {
  type DownloadEntitlement, type DownloadOutcome, type EntitlementRevokeReason,
  type Order, type OrderStatus, type Product, type ProductDownload,
} from '../../core/models';

/* ------------------------------------------------------------ settings --- */

/** Settings keys — exported so the admin form and the reader cannot drift. */
export const DOWNLOAD_SETTING_KEYS = {
  /** Downloads per entitlement when the product sets none. 0 = unlimited. */
  limit: 'downloads_limit_default',
  /** Days an entitlement lasts when the product sets none. 0 = never expires. */
  expiryDays: 'downloads_expiry_days_default',
  /** Hours one signed link stays valid. */
  linkTtlHours: 'downloads_link_ttl_hours',
} as const;

/** Unlimited by default; a merchant who wants a cap sets one. */
export const DEFAULT_DOWNLOAD_LIMIT = 0;
/** Ninety days: long enough to come back for a file, short enough to end. */
export const DEFAULT_DOWNLOAD_EXPIRY_DAYS = 90;
/** One day. A link is a bearer credential; the receipt mints a new one. */
export const DEFAULT_LINK_TTL_HOURS = 24;
/** A link may be valid for a month at most. */
export const MAX_LINK_TTL_HOURS = 24 * 30;

export interface DownloadSettings {
  /** 0 = unlimited. */
  limit: number;
  /** 0 = never. */
  expiryDays: number;
  linkTtlHours: number;
}

/** The shop defaults from a settings map. Junk reads as the default; 0 is kept. */
export function resolveDownloadSettings(settings: Record<string, unknown> | null | undefined): DownloadSettings {
  const s = settings ?? {};
  return {
    limit: settingInt(s[DOWNLOAD_SETTING_KEYS.limit], DEFAULT_DOWNLOAD_LIMIT, { min: 0, max: DOWNLOAD_LIMIT_MAX }),
    expiryDays: settingInt(s[DOWNLOAD_SETTING_KEYS.expiryDays], DEFAULT_DOWNLOAD_EXPIRY_DAYS, { min: 0, max: DOWNLOAD_EXPIRY_DAYS_MAX }),
    linkTtlHours: settingInt(s[DOWNLOAD_SETTING_KEYS.linkTtlHours], DEFAULT_LINK_TTL_HOURS, { min: 1, max: MAX_LINK_TTL_HOURS }),
  };
}

/* --------------------------------------------------------------- rules --- */

/** The order statuses in which a buyer's downloads work. */
export const ENTITLED_STATUSES: readonly OrderStatus[] = ['processing', 'completed'];

/** Is this order, as it is NOW, one whose buyer may download? */
export function orderGrantsDownloads(order: Pick<Order, 'status' | 'payment_status'> | null | undefined): boolean {
  if (!order) return false;
  if (isErased(order)) return false;
  if (order.payment_status === 'refunded') return false;
  return ENTITLED_STATUSES.includes(order.status);
}

/** Why an order no longer grants, for the automatic revocation. */
function revokeReasonFor(order: Pick<Order, 'status' | 'payment_status'>): EntitlementRevokeReason | null {
  if (order.status === 'refunded' || order.payment_status === 'refunded') return 'refunded';
  if (order.status === 'cancelled' || order.status === 'failed') return 'cancelled';
  return null;
}

const AUTOMATIC_REASONS: ReadonlySet<EntitlementRevokeReason> = new Set(['refunded', 'cancelled']);

/** Does this product sell files? */
export function isDownloadableProduct(p: Pick<Product, 'downloadable' | 'downloads'> | null | undefined): boolean {
  return !!p && p.downloadable === true && Array.isArray(p.downloads) && normalizeDownloads(p.downloads).length > 0;
}

/** The limit a new entitlement for this product gets. `null` = unlimited. */
export function effectiveLimit(p: Pick<Product, 'download_limit'>, d: DownloadSettings): number | null {
  const own = typeof p.download_limit === 'number' && Number.isFinite(p.download_limit) && p.download_limit >= 0
    ? Math.floor(p.download_limit) : null;
  const n = own ?? d.limit;
  return n > 0 ? n : null;
}

/** The expiry days a new entitlement for this product gets. `null` = never. */
export function effectiveExpiryDays(p: Pick<Product, 'download_expiry_days'>, d: DownloadSettings): number | null {
  const own = typeof p.download_expiry_days === 'number' && Number.isFinite(p.download_expiry_days) && p.download_expiry_days >= 0
    ? Math.floor(p.download_expiry_days) : null;
  const n = own ?? d.expiryDays;
  return n > 0 ? n : null;
}

export type EntitlementState = 'active' | 'expired' | 'exhausted' | 'revoked' | 'inactive';

/**
 * What an entitlement is right now. `inactive` = the ORDER does not grant
 * downloads at the moment (unpaid, on hold, cancelled, refunded, erased).
 * Precedence: order first, then a revocation, then expiry, then the count.
 */
export function entitlementState(
  ent: DownloadEntitlement,
  order: Pick<Order, 'status' | 'payment_status'>,
  now: number = Date.now(),
): EntitlementState {
  // A refunded or cancelled order reads as REVOKED, not as "not paid yet":
  // telling a refunded buyer to wait for their payment would be false.
  if (!orderGrantsDownloads(order)) return !isErased(order) && revokeReasonFor(order) ? 'revoked' : 'inactive';
  if (ent.revoked_at) return 'revoked';
  if (ent.expires_at && Date.parse(ent.expires_at) <= now) return 'expired';
  const files = Array.isArray(ent.files) ? ent.files : [];
  if (ent.download_limit !== null && files.length > 0
    && files.every((_, i) => fileDownloadCount(ent, i) >= (ent.download_limit as number))) return 'exhausted';
  return 'active';
}

/** Downloads counted for one file. */
export function fileDownloadCount(ent: DownloadEntitlement, fileIndex: number): number {
  const n = Array.isArray(ent.file_counts) ? Number(ent.file_counts[fileIndex]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Downloads left — for one file, or (no index) the most any file has left —
 * or null for unlimited.
 */
export function remainingDownloads(ent: DownloadEntitlement, fileIndex?: number): number | null {
  if (ent.download_limit === null) return null;
  const limit = ent.download_limit;
  const left = (i: number) => Math.max(0, limit - fileDownloadCount(ent, i));
  if (fileIndex !== undefined) return left(fileIndex);
  const files = Array.isArray(ent.files) ? ent.files : [];
  return files.length ? Math.max(...files.map((_, i) => left(i))) : 0;
}

function newEntitlementId(): string {
  return `ent_${crypto.randomBytes(12).toString('hex')}`;
}

/** A fresh entitlement for one order line. Pure apart from the random id. */
export function buildEntitlement(
  lineIndex: number,
  line: { name?: string; product_id?: string },
  product: Pick<Product, 'id' | 'downloads' | 'download_limit' | 'download_expiry_days'>,
  settings: DownloadSettings,
  now: number,
): DownloadEntitlement {
  const days = effectiveExpiryDays(product, settings);
  return {
    id: newEntitlementId(),
    line: lineIndex,
    product_id: String(line.product_id ?? product.id),
    name: String(line.name ?? 'Download'),
    files: normalizeDownloads(product.downloads),
    download_limit: effectiveLimit(product, settings),
    download_count: 0,
    file_counts: normalizeDownloads(product.downloads).map(() => 0),
    expires_at: days === null ? null : new Date(now + days * 86_400_000).toISOString(),
    granted_at: new Date(now).toISOString(),
  };
}

/**
 * The entitlements an order SHOULD have, given its status now. Returns null
 * when nothing would change. Pure: the products are looked up by the caller.
 *
 *  - granting status: every downloadable line without one gets one, and an
 *    automatic revocation (refund/cancel) is lifted — the order was re-opened;
 *  - refunded/cancelled: every live entitlement is revoked with that reason;
 *  - anything else (pending, on-hold): nothing changes.
 */
export function planEntitlements(
  order: Order,
  products: ReadonlyMap<string, Product>,
  settings: DownloadSettings,
  now: number,
): { next: DownloadEntitlement[]; granted: DownloadEntitlement[] } | null {
  const current = Array.isArray(order.entitlements) ? order.entitlements : [];
  if (isErased(order)) return null;
  if (orderGrantsDownloads(order)) {
    let changed = false;
    const next = current.map((e) => {
      if (e.revoked_at && e.revoked_reason && AUTOMATIC_REASONS.has(e.revoked_reason)) {
        changed = true;
        const { revoked_at: _a, revoked_reason: _b, ...rest } = e;
        return rest as DownloadEntitlement;
      }
      return e;
    });
    const granted: DownloadEntitlement[] = [];
    const haveLine = new Set(current.map((e) => e.line));
    (Array.isArray(order.items) ? order.items : []).forEach((line, i) => {
      if (haveLine.has(i) || !line?.product_id) return;
      const product = products.get(line.product_id);
      if (!product || !isDownloadableProduct(product)) return;
      const ent = buildEntitlement(i, line, product, settings, now);
      granted.push(ent);
      next.push(ent);
      changed = true;
    });
    return changed ? { next, granted } : null;
  }
  const reason = revokeReasonFor(order);
  if (!reason) return null;
  let changed = false;
  const at = new Date(now).toISOString();
  const next = current.map((e) => {
    if (e.revoked_at) return e;
    changed = true;
    return { ...e, revoked_at: at, revoked_reason: reason };
  });
  return changed ? { next, granted: [] } : null;
}

/* ---------------------------------------------------------- the writes --- */

/** Rounds a write may lose before giving up. Each loss is someone else's write landing. */
const MAX_ATTEMPTS = 12;

async function readSettings(): Promise<Record<string, unknown>> {
  return settingsMap((await LocalDB.getSettings()) as { key: string; value: unknown }[]);
}

async function productsFor(order: Order): Promise<Map<string, Product>> {
  const out = new Map<string, Product>();
  for (const line of Array.isArray(order.items) ? order.items : []) {
    const id = line?.product_id;
    if (!id || out.has(id)) continue;
    const p = (await LocalDB.getProduct(id)) as Product | null;
    if (p) out.set(id, p);
  }
  return out;
}

export interface ReconcileResult {
  order: Order | null;
  /** Entitlements created by THIS call — what a "your downloads" email announces. */
  granted: DownloadEntitlement[];
}

/**
 * Bring an order's entitlements in line with its status (see planEntitlements).
 * Idempotent and safe to call from anywhere — after a status change, and on
 * read wherever a buyer or staff looks, so an order that reached a paid status
 * by a path that did not call this still gets its downloads.
 */
export async function reconcileEntitlements(orderId: string, now: number = Date.now()): Promise<ReconcileResult> {
  const settings = resolveDownloadSettings(await readSettings());
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const order = (await LocalDB.getOrder(orderId)) as Order | null;
    if (!order) return { order: null, granted: [] };
    const plan = planEntitlements(order, await productsFor(order), settings, now);
    if (!plan) return { order, granted: [] };
    const stored = (order as { entitlements?: unknown }).entitlements;
    const w = await LocalDB.compareAndSetOrderField(orderId, 'entitlements', stored, plan.next);
    if (w.outcome === 'applied') return { order: w.order, granted: plan.granted };
    if (w.outcome === 'missing') return { order: null, granted: [] };
  }
  return { order: (await LocalDB.getOrder(orderId)) as Order | null, granted: [] };
}

/**
 * Run after an order's status changed: grant or revoke, and announce new
 * downloads to the buyer. Never throws — a status change must not fail
 * because the downloads could not be updated (the live check covers it).
 */
export async function afterOrderStatusChange(order: Order): Promise<Order> {
  try {
    const r = await reconcileEntitlements(order.id);
    // Not awaited: a slow mail server must not hold up a status change — a
    // payment webhook waits on this. notifyDownloadsReady never throws.
    if (r.granted.length && r.order) void notifyDownloadsReady(r.order, r.granted);
    return r.order ?? order;
  } catch (err) {
    console.error('[downloads] could not update entitlements:', err instanceof Error ? err.message : err);
    return order;
  }
}

export type StaffAction = 'revoke' | 'restore' | 'reset' | 'grant' | 'extend' | 'resend';

export type StaffActionResult =
  | { ok: true; order: Order; entitlements: DownloadEntitlement[]; sent?: boolean }
  | { ok: false; status: 404 | 409 | 422 | 429 | 503; message: string };

export interface ExtendOptions {
  /** Days added to the expiry, counted from the later of now and the current expiry. */
  days?: number;
  /** Downloads added to the per-file limit. */
  downloads?: number;
}

/**
 * The entitlement after an `extend`. Pure. An entitlement that never expires
 * or has no limit is unchanged in that respect — there is nothing to extend.
 * An expired one is extended from NOW, so "7 more days" means seven days the
 * buyer can actually use.
 */
export function extendedEntitlement(e: DownloadEntitlement, opts: ExtendOptions, now: number): DownloadEntitlement {
  const next = { ...e };
  if (opts.days && e.expires_at) {
    const parsed = Date.parse(e.expires_at);
    const from = Math.max(now, Number.isFinite(parsed) ? parsed : now);
    next.expires_at = new Date(from + opts.days * 86_400_000).toISOString();
  }
  if (opts.downloads && e.download_limit !== null) {
    next.download_limit = Math.min(DOWNLOAD_LIMIT_MAX, e.download_limit + opts.downloads);
  }
  return next;
}

/**
 * A staff action on one entitlement — `revoke`, `restore` (undo a revocation
 * of any reason; the live order check still applies) and `reset` (the count
 * back to 0, the log kept). `grant` reconciles the whole order, for an order
 * that predates this feature or reached a paid status by another path.
 */
export async function staffEntitlementAction(
  orderId: string,
  action: StaffAction,
  entitlementId?: string,
  now: number = Date.now(),
  extend: ExtendOptions = {},
): Promise<StaffActionResult> {
  if (action === 'resend') return resendDownloadLinks(orderId);
  if (action === 'grant') {
    const r = await reconcileEntitlements(orderId, now);
    if (!r.order) return { ok: false, status: 404, message: 'Order not found' };
    if (r.granted.length) await notifyDownloadsReady(r.order, r.granted).catch(() => {});
    return { ok: true, order: r.order, entitlements: r.order.entitlements ?? [] };
  }
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const order = (await LocalDB.getOrder(orderId)) as Order | null;
    if (!order) return { ok: false, status: 404, message: 'Order not found' };
    if (isErased(order)) return { ok: false, status: 409, message: 'This order was erased; its downloads cannot be changed' };
    const current = Array.isArray(order.entitlements) ? order.entitlements : [];
    const idx = current.findIndex((e) => e.id === entitlementId);
    if (idx < 0) return { ok: false, status: 404, message: 'Entitlement not found' };
    const e = current[idx];
    let updated: DownloadEntitlement;
    if (action === 'revoke') {
      if (e.revoked_at && e.revoked_reason === 'staff') return { ok: true, order, entitlements: current };
      updated = { ...e, revoked_at: new Date(now).toISOString(), revoked_reason: 'staff' };
    } else if (action === 'restore') {
      if (!e.revoked_at) return { ok: true, order, entitlements: current };
      const { revoked_at: _a, revoked_reason: _b, ...rest } = e;
      updated = rest as DownloadEntitlement;
    } else if (action === 'reset') {
      if (e.download_count === 0 && !(e.file_counts ?? []).some((n) => n > 0)) return { ok: true, order, entitlements: current };
      updated = { ...e, download_count: 0, file_counts: (e.files ?? []).map(() => 0) };
    } else if (action === 'extend') {
      if (!extend.days && !extend.downloads) return { ok: false, status: 422, message: 'extend needs days or downloads' };
      updated = extendedEntitlement(e, extend, now);
      if (JSON.stringify(updated) === JSON.stringify(e)) return { ok: true, order, entitlements: current };
    } else {
      return { ok: false, status: 422, message: 'Unknown action' };
    }
    const next = current.slice();
    next[idx] = updated;
    const w = await LocalDB.compareAndSetOrderField(orderId, 'entitlements', (order as { entitlements?: unknown }).entitlements, next);
    if (w.outcome === 'applied') return { ok: true, order: w.order, entitlements: w.order.entitlements ?? [] };
    if (w.outcome === 'missing') return { ok: false, status: 404, message: 'Order not found' };
  }
  return { ok: false, status: 503, message: 'The order was being changed at the same time; try again' };
}

/* --------------------------------------------------------------- links --- */

const PURPOSE = 'download';

/** A signed link token for one file of one entitlement. Never stored. */
export function makeDownloadToken(
  orderId: string,
  ent: Pick<DownloadEntitlement, 'id' | 'expires_at'>,
  fileIndex: number,
  ttlMs: number,
  now: number = Date.now(),
): string {
  let ttl = ttlMs;
  if (ent.expires_at) {
    const left = Date.parse(ent.expires_at) - now;
    if (Number.isFinite(left)) ttl = Math.max(1000, Math.min(ttl, left));
  }
  return signPurposeToken(PURPOSE, { oid: String(orderId), eid: ent.id, f: fileIndex }, ttl);
}

export interface DownloadTokenClaims { orderId: string; entitlementId: string; fileIndex: number }

/** What a token names, or null for a forged, expired or malformed one. */
export function readDownloadToken(token: string | null | undefined): DownloadTokenClaims | null {
  const p = verifyPurposeToken(PURPOSE, token);
  if (!p) return null;
  const { oid, eid, f } = p as { oid?: unknown; eid?: unknown; f?: unknown };
  if (typeof oid !== 'string' || !oid || oid.length > 200) return null;
  if (typeof eid !== 'string' || !/^ent_[0-9a-f]{24}$/.test(eid)) return null;
  if (typeof f !== 'number' || !Number.isInteger(f) || f < 0 || f > 1000) return null;
  return { orderId: oid, entitlementId: eid, fileIndex: f };
}

/** The relative link a token is served at. */
export function downloadPath(token: string): string {
  return `/api/downloads/${encodeURIComponent(token)}`;
}

/* ------------------------------------------------------------ download --- */

export type DownloadRefusal =
  | 'link_invalid' | 'not_available' | 'revoked' | 'expired' | 'limit_reached' | 'file_missing' | 'busy';

/** Where a refusal happened — what the download log needs to attribute it. */
export interface ClaimContext {
  orderId: string;
  entitlementId: string;
  fileIndex: number;
  entitlement?: DownloadEntitlement;
  /** The order was erased: the attempt is logged without ip/ua. */
  erased?: boolean;
}

export type ClaimResult =
  | { ok: true; file: ProductDownload; entitlement: DownloadEntitlement; order: Order; fileIndex: number }
  | {
    ok: false; code: DownloadRefusal; status: number; message: string;
    /** The log outcome; null/absent = not logged (a forged or expired signature). */
    outcome?: DownloadOutcome | null;
    context?: ClaimContext;
  };

const REFUSALS: Record<DownloadRefusal, { status: number; message: string }> = {
  link_invalid: { status: 403, message: 'This download link is invalid or has expired. Open your receipt for a fresh link.' },
  not_available: { status: 403, message: 'These downloads are not available for this order.' },
  revoked: { status: 403, message: 'Access to this download has been withdrawn.' },
  expired: { status: 403, message: 'Access to this download has expired.' },
  limit_reached: { status: 403, message: 'The download limit for this purchase has been reached.' },
  file_missing: { status: 404, message: 'This file is no longer available. Please contact the shop.' },
  busy: { status: 503, message: 'Too many downloads at once; try again in a moment.' },
};

export function refusal(code: DownloadRefusal): { ok: false; code: DownloadRefusal; status: number; message: string } {
  return { ok: false, code, ...REFUSALS[code] };
}

/**
 * The file an entitlement's slot points at NOW: the product's current file
 * of the same name when there is one (a merchant fixed the URL), else the
 * copy frozen at grant (the product was deleted or the file renamed).
 */
export async function resolveEntitlementFile(ent: DownloadEntitlement, fileIndex: number): Promise<ProductDownload | null> {
  const frozen = ent.files?.[fileIndex];
  if (!frozen) return null;
  const product = (await LocalDB.getProduct(ent.product_id).catch(() => null)) as Product | null;
  const live = product ? normalizeDownloads(product.downloads).find((d) => d.name === frozen.name) : undefined;
  return live ?? frozen;
}

/**
 * Check a link and COUNT the download — one step, compare-and-set, so two
 * downloads at once can never both take the last one. Returns the file to
 * serve; the caller streams or redirects. Writes no log row: `serveDownload`
 * does, once it knows how the attempt ended.
 */
export async function claimDownload(
  token: string | null | undefined,
  now: number = Date.now(),
): Promise<ClaimResult> {
  const claims = readDownloadToken(token);
  if (!claims) return { ...refusal('link_invalid'), outcome: null };
  const base: ClaimContext = { orderId: claims.orderId, entitlementId: claims.entitlementId, fileIndex: claims.fileIndex };
  // What the buyer sees, and what the log records. A missing order and an
  // unpaid one both read `not_available` to the buyer — telling them apart
  // would confirm which orders exist — but the log says which it was.
  const refuse = (code: DownloadRefusal, outcome: DownloadOutcome, context: ClaimContext = base): ClaimResult =>
    ({ ...refusal(code), outcome, context });
  let last: ClaimContext = base;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const order = (await LocalDB.getOrder(claims.orderId)) as Order | null;
    if (!order) return refuse('not_available', 'not_found');
    if (isErased(order)) return refuse('not_available', 'not_found', { ...base, erased: true });
    const current = Array.isArray(order.entitlements) ? order.entitlements : [];
    const idx = current.findIndex((e) => e.id === claims.entitlementId);
    if (idx < 0) return refuse('not_available', 'not_found');
    const ent = current[idx];
    const ctx: ClaimContext = { ...base, entitlement: ent };
    last = ctx;
    // A refunded or cancelled order reads as `revoked` (entitlementState).
    const state = entitlementState(ent, order, now);
    if (state === 'inactive') return refuse('not_available', 'not_available', ctx);
    if (state === 'revoked') return refuse('revoked', 'revoked', ctx);
    if (state === 'expired') return refuse('expired', 'expired', ctx);
    if (state === 'exhausted') return refuse('limit_reached', 'limit_reached', ctx);
    // The limit is per file: this file's own count decides.
    if (ent.download_limit !== null && fileDownloadCount(ent, claims.fileIndex) >= ent.download_limit) {
      return refuse('limit_reached', 'limit_reached', ctx);
    }
    const file = await resolveEntitlementFile(ent, claims.fileIndex);
    if (!file) return refuse('file_missing', 'file_missing', ctx);
    // A private file that is gone is refused BEFORE it is counted: a buyer
    // must not spend a download on a file the shop lost.
    const pf = privateDownloadId(file.url);
    if (pf && !(await readPrivateFileMeta(pf))) return refuse('file_missing', 'file_missing', ctx);

    const fileCounts = (ent.files ?? []).map((_, i) => fileDownloadCount(ent, i));
    fileCounts[claims.fileIndex] = (fileCounts[claims.fileIndex] ?? 0) + 1;
    // The summary stays on the order; the history is the download log. A
    // legacy `log` (before migration 18) is carried as it is, never appended to.
    const updated: DownloadEntitlement = {
      ...ent, download_count: (ent.download_count || 0) + 1, file_counts: fileCounts,
      last_download_at: new Date(now).toISOString(),
    };
    const next = current.slice();
    next[idx] = updated;
    const w = await LocalDB.compareAndSetOrderField(order.id, 'entitlements', (order as { entitlements?: unknown }).entitlements, next);
    if (w.outcome === 'applied') return { ok: true, file, entitlement: updated, order: w.order, fileIndex: claims.fileIndex };
    if (w.outcome === 'missing') return refuse('not_available', 'not_found', ctx);
    // 'changed': another download (or a staff action) landed; decide again.
  }
  return refuse('busy', 'busy', last);
}

/** What the download route sends. */
export type ServeResult =
  | { kind: 'stream'; stream: ReadableStream<Uint8Array>; size: number; mimeType: string; filename: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'refuse'; code: DownloadRefusal };

/**
 * The whole download: check and count the link (claimDownload), open the
 * file, and LOG the attempt — served or refused — with the requester's
 * address and browser as `requestClient(locals)` gives them. The route only
 * turns the result into a Response. A refusal never names a file's location,
 * and the log row names the file by its listed name only.
 */
export async function serveDownload(
  token: string | null | undefined,
  client: Pick<RequestClient, 'ip' | 'ua'> | null,
  now: number = Date.now(),
): Promise<ServeResult> {
  const claim = await claimDownload(token, now);
  if (!claim.ok) {
    if (claim.outcome && claim.context) {
      await recordDownloadAttempt({
        orderId: claim.context.orderId,
        entitlement: claim.context.entitlement ?? null,
        entitlementId: claim.context.entitlementId,
        fileIndex: claim.context.fileIndex,
        outcome: claim.outcome,
        client,
        erased: claim.context.erased,
        now,
      });
    }
    return { kind: 'refuse', code: claim.code };
  }
  const attempt = { orderId: claim.order.id, entitlement: claim.entitlement, fileIndex: claim.fileIndex, client, now };
  const { file } = claim;
  const pfId = privateDownloadId(file.url);
  if (pfId) {
    const meta = await readPrivateFileMeta(pfId);
    const opened = meta ? await openPrivateFileStream(meta) : null;
    if (!meta || !opened) {
      // Counted already: the file vanished between the check and the open.
      // Logged as the failure it was; the private id goes to the server log only.
      console.error(`[downloads] private file ${pfId} for entitlement ${claim.entitlement.id} is missing`);
      await recordDownloadAttempt({ ...attempt, outcome: 'file_missing' });
      return { kind: 'refuse', code: 'file_missing' };
    }
    const ext = meta.rel.split('.').pop() ?? '';
    const filename = /\.[a-z0-9]{2,5}$/i.test(file.name) || !ext ? file.name : `${file.name}.${ext}`;
    await recordDownloadAttempt({ ...attempt, outcome: 'success', bytes: opened.size, delivery: 'stream' });
    return { kind: 'stream', stream: opened.stream, size: opened.size, mimeType: meta.mime_type, filename };
  }
  // https or own media: the buyer is sent there; the bytes come from that host.
  await recordDownloadAttempt({ ...attempt, outcome: 'success', delivery: 'redirect' });
  return { kind: 'redirect', location: file.url };
}

/* ----------------------------------------------------------- the buyer --- */

export interface BuyerDownloadFile {
  name: string;
  href: string | null;
  /** Downloads left for this file; null = unlimited. */
  remaining: number | null;
  /** The file's size in bytes, when known (ProductDownload.size_bytes). */
  size_bytes?: number;
}
export interface BuyerDownload {
  name: string;
  state: EntitlementState;
  files: BuyerDownloadFile[];
  /** null = unlimited. */
  remaining: number | null;
  limit: number | null;
  expires_at: string | null;
}

/**
 * What the buyer sees: each entitlement with its state and, when active, a
 * freshly signed link per file. Never the file's location, never the log.
 */
export function buyerDownloads(
  order: Order,
  linkTtlHours: number,
  opts: { origin?: string; now?: number } = {},
): BuyerDownload[] {
  const now = opts.now ?? Date.now();
  const base = (opts.origin ?? '').replace(/\/$/, '');
  return (Array.isArray(order.entitlements) ? order.entitlements : []).map((ent) => {
    const state = entitlementState(ent, order, now);
    return {
      name: ent.name,
      state,
      files: (ent.files ?? []).map((f, i) => {
        const left = remainingDownloads(ent, i);
        return {
          name: f.name,
          href: state === 'active' && left !== 0
            ? `${base}${downloadPath(makeDownloadToken(order.id, ent, i, linkTtlHours * 3_600_000, now))}`
            : null,
          remaining: left,
          ...(typeof f.size_bytes === 'number' ? { size_bytes: f.size_bytes } : {}),
        };
      }),
      remaining: remainingDownloads(ent),
      limit: ent.download_limit,
      expires_at: ent.expires_at,
    };
  });
}

/** Does this order hold (or will it, once paid) any downloads? */
export async function orderHasDownloadableLines(order: Order): Promise<boolean> {
  if (Array.isArray(order.entitlements) && order.entitlements.length) return true;
  for (const p of (await productsFor(order)).values()) if (isDownloadableProduct(p)) return true;
  return false;
}

/* --------------------------------------------------------------- GDPR --- */

/**
 * Entitlements after an erasure: kept as the shop's record of what was
 * delivered (counts and times), every IP address removed, and every one
 * revoked — an erased order's downloads end with it.
 */
export function anonymisedEntitlements(ents: DownloadEntitlement[] | undefined, now: number = Date.now()): DownloadEntitlement[] | undefined {
  if (!Array.isArray(ents) || ents.length === 0) return undefined;
  const at = new Date(now).toISOString();
  // The download log's own rows are scrubbed separately (scrubDownloadLog);
  // a legacy on-order log, if migration 18 has not removed it yet, loses its IPs here.
  return ents.map((e) => ({
    ...e,
    revoked_at: e.revoked_at ?? at,
    revoked_reason: 'erased' as const,
    ...(Array.isArray(e.log) ? { log: e.log.map(({ at: when, file }) => ({ at: when, file })) } : {}),
  }));
}

/* -------------------------------------------------------------- email --- */

export interface DownloadsReadyEmail { to: string; subject: string; text: string; html: string }

const headerSafe = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();


export interface DownloadsReadyOptions {
  siteTitle?: string;
  /** Public site origin, for the footer link. */
  siteUrl?: string;
  receiptLink?: string;
  /** Staff asked for it again: the email says so. */
  resend?: boolean;
  /** The email language (lib/email-locale.ts). Default English. */
  locale?: string;
  /** The stored `downloads_ready` template for that language. Absent = built-in. */
  template?: unknown;
  warn?: (message: string) => void;
}

/**
 * The "your downloads are ready" email. Pure. Lists the files and links to
 * the receipt's downloads section — never a counted link (see the header).
 * Returns null when there is no address or no receipt link to send.
 *
 * The prose is a template (`downloads_ready`, per language); the file list,
 * the link to the receipt and the "sent again" note are blocks rendered here.
 */
export function buildDownloadsReadyEmail(
  order: Pick<Order, 'email' | 'number' | 'id'> & Partial<Pick<Order, 'name' | 'billing_address' | 'shipping_address'>>,
  ents: readonly DownloadEntitlement[],
  opts: DownloadsReadyOptions,
): DownloadsReadyEmail | null {
  const to = String(order.email ?? '').trim();
  if (!to || !to.includes('@') || !opts.receiptLink || ents.length === 0) return null;
  const locale = opts.locale || 'en';
  const S = emailStrings(locale);
  const shop = headerSafe(opts.siteTitle?.trim() || S.fallbackShop);
  const number = headerSafe(String(order.number ?? order.id ?? ''));
  const siteUrl = opts.siteUrl ? opts.siteUrl.replace(/\/+$/, '') : '';
  const link = `${opts.receiptLink}#downloads`;
  const terms = (e: DownloadEntitlement) => {
    const parts: string[] = [];
    if (e.download_limit !== null) parts.push(S.downloadsPerFile(e.download_limit));
    if (e.expires_at) parts.push(S.downloadsUntil(emailDate(e.expires_at, locale) || e.expires_at.slice(0, 10)));
    return parts.length ? ` (${parts.join(', ')})` : '';
  };
  const listText = ents.flatMap((e) => [`${e.name}${terms(e)}`, ...e.files.map((f) => `  - ${f.name}`)]).join('\n');
  const listHtml = ents
    .map((e) => `<p style="margin:0 0 4px"><strong>${esc(e.name)}</strong>${esc(terms(e))}</p>`
      + `<ul style="margin:0 0 16px;padding-left:20px">${e.files.map((f) => `<li>${esc(f.name)}</li>`).join('')}</ul>`)
    .join('');

  const rendered = safeRender('downloads_ready', {
    site_title: shop,
    site_url: siteUrl,
    order_number: number,
    customer_name: customerName(order),
    resend_note: opts.resend ? S.downloadsResend : '',
    downloads_list: listText,
    download_link: `${S.downloadsFromReceipt}: ${link}`,
  }, opts.template, {
    locale,
    warn: opts.warn,
    htmlBlocks: {
      resend_note: opts.resend ? `<p style="margin:0 0 16px;line-height:1.55">${esc(S.downloadsResend)}</p>` : '',
      downloads_list: listHtml,
      download_link: buttonHtml(link, S.downloadsButtonFiles),
    },
  });
  const footer = { shop, siteUrl, replyNote: S.replyNote };
  return {
    to,
    subject: headerSafe(rendered.subject),
    text: `${rendered.text}\n\n${emailFooterText(footer)}`,
    html: emailLayoutHtml({ lang: rendered.locale, ...footer, bodyHtml: rendered.html ?? '' }),
  };
}

/** The options the two senders share: language, stored template, links. */
function downloadsEmailContext(settings: Record<string, unknown>) {
  const locale = resolveEmailLocale(settings);
  return {
    siteTitle: settingStr(settings.site_title) || undefined,
    siteUrl: settingStr(settings.site_url) || settingStr(process.env.SITE_URL) || undefined,
    locale,
    template: storedTemplateValue('downloads_ready', locale, settings),
  };
}


/** Emails of this kind one address may receive per hour. */
export const DOWNLOAD_EMAILS_PER_RECIPIENT_PER_HOUR = 5;

/**
 * Send the downloads email for newly granted entitlements. Follows the
 * customer-email switch (`order_confirmation_enabled`: a shop whose
 * storefront mails its own customers turns that off) and a per-recipient
 * hourly budget. Never throws.
 */
export async function notifyDownloadsReady(order: Order, granted: readonly DownloadEntitlement[]): Promise<void> {
  try {
    if (!granted.length) return;
    const settings = await readSettings();
    if (settingBool(settings.order_confirmation_enabled, true) === false) return;
    const origin = settingStr(settings.public_site_url) || settingStr(settings.site_url) || settingStr(process.env.SITE_URL);
    if (!origin) return;
    const { receiptUrl } = await import('./receipt');
    const msg = buildDownloadsReadyEmail(order, granted, {
      ...downloadsEmailContext(settings),
      receiptLink: receiptUrl(origin, String(order.id)),
    });
    if (!msg) return;
    const { sharedRateLimitStore } = await import('../rate-limit');
    const digest = crypto.createHash('sha256').update(`downloads|${msg.to.toLowerCase()}`).digest('hex').slice(0, 32);
    const res = await sharedRateLimitStore().consume(`downloads-email:${digest}`, 3_600_000, DOWNLOAD_EMAILS_PER_RECIPIENT_PER_HOUR);
    if (!res.allowed) return;
    const { sendEmail } = await import('../email');
    await sendEmail(msg);
  } catch (err) {
    console.error('[downloads] email failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * Staff's "resend download links": email the buyer a FRESH receipt link
 * (a newly signed receipt token), whose downloads section mints fresh signed
 * download links each time it is opened.
 *
 * The email deliberately carries the receipt link and not the counted
 * download links themselves — mail scanners fetch every link in a message and
 * would spend the buyer's downloads (see the header). Through the configured
 * transport (`sendEmail`), under the same per-recipient hourly budget as the
 * automatic email. Unlike that one it does NOT follow
 * `order_confirmation_enabled`: a person asked for this message.
 */
export async function resendDownloadLinks(orderId: string): Promise<StaffActionResult> {
  const r = await reconcileEntitlements(orderId);
  const order = r.order;
  if (!order) return { ok: false, status: 404, message: 'Order not found' };
  if (isErased(order)) return { ok: false, status: 409, message: 'This order was erased; nothing can be sent for it' };
  const ents = order.entitlements ?? [];
  const live = ents.filter((e) => entitlementState(e, order) === 'active');
  if (!live.length) return { ok: false, status: 409, message: 'This order has no active downloads to send' };
  const settings = await readSettings();
  const origin = settingStr(settings.public_site_url) || settingStr(settings.site_url) || settingStr(process.env.SITE_URL);
  if (!origin) return { ok: false, status: 422, message: 'Set the public site URL first: the email links to the receipt there' };
  const { receiptUrl } = await import('./receipt');
  const msg = buildDownloadsReadyEmail(order, live, {
    ...downloadsEmailContext(settings),
    receiptLink: receiptUrl(origin, String(order.id)),
    resend: true,
  });
  if (!msg) return { ok: false, status: 422, message: 'The order has no email address to send to' };
  const { sharedRateLimitStore } = await import('../rate-limit');
  const digest = crypto.createHash('sha256').update(`downloads|${msg.to.toLowerCase()}`).digest('hex').slice(0, 32);
  const budget = await sharedRateLimitStore().consume(`downloads-email:${digest}`, 3_600_000, DOWNLOAD_EMAILS_PER_RECIPIENT_PER_HOUR);
  if (!budget.allowed) return { ok: false, status: 429, message: 'This address has been sent its download links several times this hour; try later' };
  try {
    const { sendEmail } = await import('../email');
    await sendEmail(msg);
  } catch (err) {
    console.error('[downloads] resend failed:', err instanceof Error ? err.message : err);
    return { ok: false, status: 503, message: 'The email could not be sent; check the email settings' };
  }
  return { ok: true, order, entitlements: ents, sent: true };
}

/** The shop defaults, read from storage. For routes and pages. */
export async function loadDownloadSettings(): Promise<DownloadSettings> {
  return resolveDownloadSettings(await readSettings());
}
