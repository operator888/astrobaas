/**
 * An invoice or credit memo as a DOCUMENT: its PDF rendered with the shop's
 * template, the write-once archive of that PDF, the issuer's own PDF, and
 * the email that carries it. The I/O half; `invoice-records.ts` decides when,
 * and records what happened on the record (through its compare-and-set).
 *
 * ## Archived once, never re-rendered
 *
 * When a record gets its number, its PDF is rendered ONCE and written to
 * `<private uploads>/invoices/<YYYY>/<record id>.pdf` with the `wx` flag:
 * the file is created, or the write fails — it is never overwritten. Its
 * SHA-256 is stored on the record, and every serve checks it. A logo, a
 * footer or a translation changed later does not change a document already
 * issued; the archive is what was issued. A record without an archive (one
 * finalised before this existed, or with numbering off) is rendered on view.
 *
 * The directory is outside `public/`, so no static handler serves it, and it
 * is part of the offsite backup beside the finance archive.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getPrivateUploadsDir, getUploadsDir } from '../paths';
import { formatMoney } from '../money-format';
import { publicStrings, fill } from '../i18n/public-strings';
import { receiptFontBytes } from './receipt-font';
import { invoicePdfBytes, invoicePdfFilename } from './invoice-pdf';
import { documentNumberOf, invoicesOf } from './invoice-records-rules';
import { documentDay, resolveShopTimeZone, resolveTemplate } from './invoice-numbering';
import { loadSharp } from '../media/sharp';
import { locales } from '../i18n';
import { settingStr } from '../settings-map';
import type { InvoiceArchive, InvoiceDocument, Order } from '../../core/models';

/** The archive's subdirectory of the private uploads root. Backed up (backup/offsite.ts). */
export const INVOICE_ARCHIVE_DIR = 'invoices';

/**
 * The language a document is written in: the order's own locale when it
 * carries one this site serves, else the shop's default. (Orders do not
 * record a locale today, so in practice it is the shop's.)
 */
export function documentLocale(order: Order, settings: Record<string, unknown>): string {
  const own = (order as { locale?: unknown }).locale;
  if (typeof own === 'string' && locales().includes(own)) return own;
  return settingStr(settings['default_locale'], 'en');
}

/** The logo as PNG bytes for the PDF, or null. Never throws: a document without its logo beats no document. */
async function logoPng(url: string): Promise<Uint8Array | null> {
  if (!url) return null;
  try {
    const root = getUploadsDir();
    const abs = path.resolve(root, url.replace(/^\/uploads\//, ''));
    if (!abs.startsWith(root + path.sep)) return null;
    const buf = await fs.readFile(abs);
    const sharp = await loadSharp();
    if (!sharp) return /\.png$/i.test(abs) ? new Uint8Array(buf) : null;
    return new Uint8Array(await sharp(buf).resize({ width: 600, height: 240, fit: 'inside', withoutEnlargement: true }).png().toBuffer());
  } catch (err) {
    console.warn(`[invoices] the invoice logo ${url} could not be read; rendering without it:`, err instanceof Error ? err.message : err);
    return null;
  }
}

export interface RenderInput {
  order: Order;
  doc: InvoiceDocument;
  docs: readonly InvoiceDocument[];
  settings: Record<string, unknown>;
  issuerLabel?: string;
}

/** Render a record's PDF with the shop's template, in the document's language. */
export async function renderInvoicePdf(input: RenderInput): Promise<Uint8Array> {
  const { order, doc, docs, settings } = input;
  const locale = documentLocale(order, settings);
  const template = resolveTemplate(settings);
  const credited = doc.kind === 'credit_memo' ? invoicesOf(docs).find((i) => i.id === doc.invoice_record_id) : undefined;
  return invoicePdfBytes(
    doc,
    {
      strings: publicStrings(locale).invoice,
      orderNumber: String(order.number ?? order.id),
      date: doc.document_date ?? documentDay(doc.finalised_at ?? doc.created_at, resolveShopTimeZone(settings)),
      money: (cents) => formatMoney(cents, { currency: doc.currency || order.currency, locale }),
      ...(input.issuerLabel ? { issuerLabel: input.issuerLabel } : {}),
      template: { paymentTerms: template.paymentTerms, footer: template.footer, logo: await logoPng(template.logo) },
      ...(credited ? { creditedNumber: documentNumberOf(credited) ?? undefined } : {}),
    },
    await receiptFontBytes(),
    credited ? { seller: credited.seller, buyer: credited.buyer } : undefined,
  );
}

/* --------------------------------------------------------------- archive -- */

const SAFE = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 200);

/** Where a record's archive goes, relative to the private uploads root. */
export function archiveRefOf(doc: Pick<InvoiceDocument, 'id' | 'finalised_at' | 'created_at'>): string {
  const year = String(doc.finalised_at ?? doc.created_at ?? '').slice(0, 4);
  return `${INVOICE_ARCHIVE_DIR}/${/^\d{4}$/.test(year) ? year : 'undated'}/${SAFE(doc.id)}.pdf`;
}

/**
 * A path under the private uploads root, or null when it would leave it.
 * Used for the archive and for an issuer's `private_ref`.
 */
export function privatePath(ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref || ref.length > 400) return null;
  if (ref.startsWith('/') || ref.includes('\\') || ref.includes('\0') || ref.split('/').some((p) => p === '..' || p === '.' || p === '')) return null;
  if (!/\.pdf$/i.test(ref)) return null;
  const root = path.resolve(getPrivateUploadsDir());
  const abs = path.resolve(root, ref);
  return abs.startsWith(root + path.sep) ? abs : null;
}

const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * Write the archive ONCE. The file is created with `wx`; if it already
 * exists (a crash after the write and before the record noted it), the
 * existing bytes ARE the archive, and their checksum is returned — the first
 * write wins, and nothing is ever overwritten.
 */
export async function writeArchive(
  ref: string, bytes: Uint8Array, now = new Date().toISOString(),
): Promise<InvoiceArchive & { created?: true }> {
  const abs = privatePath(ref);
  if (!abs) throw new Error(`Refusing an archive path outside the private uploads root: ${ref}`);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  // Written whole to a temp file, then LINKED into place: link() fails with
  // EEXIST if the archive exists, and a reader never sees a half-written
  // archive (two completions at once would otherwise checksum a partial file).
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, bytes, { flag: 'wx', mode: 0o440 });
  try {
    await fs.link(tmp, abs);
    return { ref, sha256: sha256(bytes), bytes: bytes.length, at: now, created: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    const existing = new Uint8Array(await fs.readFile(abs));
    return { ref, sha256: sha256(existing), bytes: existing.length, at: now };
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/** The archived bytes, `'tampered'` when they no longer match the checksum, or null when missing. */
export async function readArchive(archive: InvoiceArchive): Promise<Uint8Array | 'tampered' | null> {
  const abs = privatePath(archive.ref);
  if (!abs) return null;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await fs.readFile(abs));
  } catch {
    return null;
  }
  return sha256(bytes) === archive.sha256 ? bytes : 'tampered';
}

/* ------------------------------------------------------- issuer's own PDF -- */

/** An issuer's `pdf.url`: https, or a site-relative path. Anything else is dropped. */
export function cleanIssuerPdf(raw: unknown): { url?: string; private_ref?: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  if (typeof x.private_ref === 'string' && privatePathShape(x.private_ref)) return { private_ref: x.private_ref };
  if (typeof x.url === 'string') {
    const u = x.url.trim();
    if (u.length <= 2000 && (/^https:\/\/[^\s<>"]+$/i.test(u) || /^\/(?!\/)[^\s<>"\\]*$/.test(u))) return { url: u };
  }
  return undefined;
}

/** The SHAPE check of a private_ref, without touching the filesystem root. */
function privatePathShape(ref: string): boolean {
  return ref.length > 0 && ref.length <= 400 && !ref.startsWith('/') && !ref.includes('\\') && !ref.includes('\0')
    && !ref.split('/').some((p) => p === '..' || p === '.' || p === '') && /\.pdf$/i.test(ref);
}

/** Remove an archive THIS process just created and nobody recorded (see archiveDocument). */
export async function discardArchive(ref: string): Promise<void> {
  const abs = privatePath(ref);
  if (!abs) return;
  await fs.chmod(abs, 0o640).catch(() => {});
  await fs.unlink(abs).catch(() => {});
}

/** The bytes of an issuer's private PDF, or null. */
export async function readIssuerPdf(ref: string): Promise<Uint8Array | null> {
  const abs = privatePath(ref);
  if (!abs) return null;
  try {
    return new Uint8Array(await fs.readFile(abs));
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- email -- */

export interface InvoiceEmail {
  to: string;
  subject: string;
  text: string;
  attachments: { filename: string; contentType: string; content: Uint8Array }[];
}

/**
 * The message that carries a document to its buyer, in the document's
 * language. With no PDF bytes (an issuer that only gave a URL), the link is
 * in the text instead of an attachment.
 */
export function composeInvoiceEmail(input: {
  order: Order; doc: InvoiceDocument; to: string; settings: Record<string, unknown>; pdf: Uint8Array | null; link?: string;
}): InvoiceEmail {
  const { order, doc, settings } = input;
  const s = publicStrings(documentLocale(order, settings)).invoice;
  const shop = settingStr(settings['trader_legal_name']) || settingStr(settings['site_title']) || 'Shop';
  const number = documentNumberOf(doc) ?? doc.id;
  const memo = doc.kind === 'credit_memo';
  const vars = { number, shop, order: String(order.number ?? order.id) };
  const lines = [fill(memo ? s.emailBodyMemo : s.emailBodyInvoice, vars)];
  if (!input.pdf && input.link) lines.push('', input.link);
  lines.push('', shop);
  return {
    to: input.to,
    subject: fill(memo ? s.emailSubjectMemo : s.emailSubjectInvoice, vars),
    text: lines.join('\n'),
    attachments: input.pdf
      ? [{ filename: invoicePdfFilename(doc, order.number, number), contentType: 'application/pdf', content: input.pdf }]
      : [],
  };
}
