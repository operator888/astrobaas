/**
 * The HTML frame and building blocks every transactional email shares.
 *
 * ## Inline styles, deliberately
 *
 * The one place in this codebase where they are right. The CSP rule that
 * forbids them applies to pages this app serves; an email is rendered by a
 * mail client, where inline styles are the only ones that reliably survive —
 * Gmail strips `<style>` blocks in some views and Outlook ignores most of
 * them. So every element carries its own `style`, and the layout is tables,
 * because that is what every client lays out the same way.
 *
 * ## What is not here
 *
 * No images (a logo would be a remote fetch — a tracking pixel by another
 * name — or an attachment), no web fonts, no external CSS, no script. A
 * single 600px column that shrinks to the screen, so it reads on a phone
 * without a media query (which some clients drop).
 *
 * ## Escaping
 *
 * Every function here takes TEXT and escapes it, except where a parameter is
 * named `…Html` — those take markup produced by another function in this
 * module (or the template renderer), never an operator's or customer's raw
 * string. That naming is the whole contract.
 */
import { escapeHtml as esc } from './escape-html';

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = '#18181b';
const MUTED = '#52525b';
const RULE = '#e4e4e7';
const ACCENT = '#1d4ed8';
const BOX = '#f4f6fb';

/** One paragraph of plain text; line breaks inside it are kept. */
export function paragraphHtml(text: string): string {
  return `<p style="margin:0 0 16px;line-height:1.55">${esc(text).replace(/\r?\n/g, '<br>')}</p>`;
}

/** A link styled as a button. `href` must already be a URL this code built. */
export function buttonHtml(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px"><tr>`
    + `<td style="border-radius:6px;background:${ACCENT}">`
    + `<a href="${esc(href)}" style="display:inline-block;padding:12px 22px;color:#ffffff;text-decoration:none;font-weight:600;font-family:${FONT}">${esc(label)}</a>`
    + `</td></tr></table>`;
}

/** A plain text link. */
export function linkHtml(href: string, label?: string): string {
  return `<a href="${esc(href)}" style="color:${ACCENT}">${esc(label ?? href)}</a>`;
}

/** A highlighted box around already-built markup. */
export function noticeBoxHtml(innerHtml: string, tone: 'info' | 'warn' = 'info'): string {
  const bg = tone === 'warn' ? '#fef2f2' : BOX;
  const edge = tone === 'warn' ? '#b91c1c' : ACCENT;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px"><tr>`
    + `<td style="background:${bg};border-left:4px solid ${edge};padding:14px 16px;line-height:1.55">${innerHtml}</td>`
    + `</tr></table>`;
}

export interface ItemRow {
  qty: number;
  name: string;
  /** Formatted line total. Omit for a list with no prices. */
  amount?: string;
  /** Secondary lines under the name (variant, add-ons). Plain text. */
  notes?: string[];
}

/** The items table: name on the left, amount right-aligned. */
export function itemsTableHtml(rows: readonly ItemRow[]): string {
  const body = rows.map((r) => {
    const notes = (r.notes ?? [])
      .map((n) => `<br><span style="color:${MUTED};font-size:13px">${esc(n)}</span>`).join('');
    return `<tr>`
      + `<td style="padding:10px 0;border-bottom:1px solid ${RULE};vertical-align:top">${esc(r.qty)} × ${esc(r.name)}${notes}</td>`
      + `<td align="right" style="padding:10px 0 10px 12px;border-bottom:1px solid ${RULE};vertical-align:top;white-space:nowrap">${r.amount !== undefined ? esc(r.amount) : ''}</td>`
      + `</tr>`;
  }).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px;border-collapse:collapse">${body}</table>`;
}

export interface TotalRow {
  label: string;
  amount: string;
  /** The grand total: bold and ruled above. */
  strong?: boolean;
  /** A "VAT included" note: smaller and muted. */
  muted?: boolean;
}

/** The totals block, amounts right-aligned. */
export function totalsTableHtml(rows: readonly TotalRow[]): string {
  const body = rows.map((r) => {
    const style = r.strong
      ? `padding:10px 0 4px;border-top:2px solid ${INK};font-weight:700;font-size:16px`
      : r.muted ? `padding:2px 0;color:${MUTED};font-size:13px` : 'padding:3px 0';
    return `<tr><td style="${style}">${esc(r.label)}</td>`
      + `<td align="right" style="${style};white-space:nowrap">${esc(r.amount)}</td></tr>`;
  }).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;border-collapse:collapse">${body}</table>`;
}

/** Label / value rows, for the owner's notice. */
export function factsTableHtml(rows: ReadonlyArray<{ label: string; value: string }>): string {
  const body = rows.map((r) => `<tr><td style="padding:3px 16px 3px 0;color:${MUTED};vertical-align:top;white-space:nowrap">${esc(r.label)}</td>`
    + `<td style="padding:3px 0">${esc(r.value)}</td></tr>`).join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;border-collapse:collapse">${body}</table>`;
}

export interface LayoutOptions {
  /** `lang` attribute: the email's language. */
  lang: string;
  /** Shop name, shown in the header and the footer. Plain text. */
  shop: string;
  /** Public site address for the footer link. Omitted means no link. */
  siteUrl?: string;
  /** Footer line inviting a reply. Omitted for staff-only mail. */
  replyNote?: string;
  /** The rendered body. Markup from the template renderer. */
  bodyHtml: string;
}

/**
 * The whole document: header with the shop name, one white column, footer.
 *
 * `lang` is reduced to the safe tag shape before it reaches the attribute,
 * though every caller passes a value from `resolveEmailLocale`.
 */
export function emailLayoutHtml(o: LayoutOptions): string {
  const lang = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(o.lang) ? o.lang : 'en';
  const site = o.siteUrl ? o.siteUrl.replace(/\/+$/, '') : '';
  const footer = [
    `<strong style="color:${INK}">${esc(o.shop)}</strong>`,
    site ? linkHtml(site, site.replace(/^https?:\/\//, '')) : '',
    o.replyNote ? esc(o.replyNote) : '',
  ].filter(Boolean).join('<br>');
  return [
    `<!doctype html>`,
    `<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${esc(o.shop)}</title></head>`,
    `<body style="margin:0;padding:0;background:#f4f4f5">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5"><tr><td align="center" style="padding:24px 12px">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border:1px solid ${RULE};border-radius:8px;font-family:${FONT};font-size:15px;color:${INK}">`,
    `<tr><td style="padding:20px 24px;border-bottom:1px solid ${RULE};font-size:18px;font-weight:700">${esc(o.shop)}</td></tr>`,
    `<tr><td style="padding:24px">${o.bodyHtml}</td></tr>`,
    `<tr><td style="padding:16px 24px;border-top:1px solid ${RULE};color:${MUTED};font-size:13px;line-height:1.6">${footer}</td></tr>`,
    `</table>`,
    `</td></tr></table>`,
    `</body></html>`,
  ].join('\n');
}

/** The plain-text footer that matches `emailLayoutHtml`. */
export function emailFooterText(o: { shop: string; siteUrl?: string; replyNote?: string }): string {
  const site = o.siteUrl ? o.siteUrl.replace(/\/+$/, '') : '';
  // "-- " (with the space) is the signature separator mail clients recognise.
  return ['-- ', o.shop, site, o.replyNote ?? ''].filter(Boolean).join('\n');
}
