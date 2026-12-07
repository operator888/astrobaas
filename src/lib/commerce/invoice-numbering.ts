/**
 * Core document NUMBERING and the invoice TEMPLATE settings — the pure half.
 * No storage, no I/O. The atomic write that takes a number is
 * `Storage.compareAndSetOrderInvoiceRecordsNumbered`; the rule for WHEN a
 * record takes one is `wantsCoreNumber` in invoice-records-rules.ts.
 *
 * ## One document, one number, one authority
 *
 * A finalised invoice or credit memo carries a document number from exactly
 * one place:
 *
 *  - an ISSUER (a myDATA provider, the finance plugin's GoBD numbering, a
 *    Peppol access point), when one claims the record. Its number is stored
 *    with `number_source: '<issuer id>'`, and core assigns none;
 *  - CORE, when no active issuer claims it (none is active, or every one
 *    declined it) and core numbering is on (`invoice_numbering: 'core'`,
 *    the default on a fresh install; see migration 17 for upgrades). Stored with `number_source: 'core'`.
 *
 * Core numbering is gapless and never reuses a number: the number is taken
 * in the same atomic write that stores the record carrying it, so a lost race
 * takes nothing, and nothing ever gives a number back. A cancelled invoice
 * keeps its number (it is cancelled by a credit memo, which takes the next
 * number of its own series). Each series — invoices, credit memos — has its
 * own counter, pattern and starting number.
 *
 * ## The pattern
 *
 * `{YYYY}` is the year the document was finalised, in the SHOP'S timezone
 * (`shop_timezone`, default UTC): an invoice finalised at 00:30 on 1 January in
 * Athens is 22:30 on 31 December in UTC, and belongs to the new year; `{SEQ}` the number,
 * `{SEQ:5}` the number zero-padded to 5 digits. Anything else is literal text
 * from a small character set. With `invoice_number_reset: 'yearly'` and a
 * pattern containing `{YYYY}`, each year counts from the starting number
 * again; a pattern WITHOUT `{YYYY}` never resets, whatever the setting says,
 * because a yearly reset there would print the same number twice.
 */

import { resolveShopTimeZone } from './order-stats';

export { resolveShopTimeZone };

export const NUMBERING_KEYS = {
  /**
   * 'core' (default) | 'off' — 'off' keeps records as non-fiscal records with no
   * number. Unset reads as 'core' (a fresh install); migration 17 writes 'off'
   * for every shop upgraded from before it that never used the internal reference.
   */
  mode: 'invoice_numbering',
  invoicePattern: 'invoice_number_pattern',
  memoPattern: 'credit_memo_number_pattern',
  /** 'yearly' (default) | 'never'. */
  reset: 'invoice_number_reset',
  invoiceStart: 'invoice_number_start',
  memoStart: 'credit_memo_number_start',
} as const;

export const TEMPLATE_KEYS = {
  /** Days from finalisation to the due date. Default 14; 0 = due on receipt. */
  dueDays: 'invoice_due_days',
  /** Free text printed under the totals, e.g. bank details. */
  paymentTerms: 'invoice_payment_terms',
  /** Free text printed at the foot of every page. */
  footer: 'invoice_footer',
  /** A media-library image URL (`/uploads/…`) printed at the top. */
  logo: 'invoice_logo',
  /** Email each invoice / credit memo to the buyer when it is issued. Default off. */
  emailOnIssue: 'invoice_email_on_issue',
} as const;

export type NumberSeries = 'invoice' | 'credit_memo';
export const NUMBERING_MODES = ['core', 'off'] as const;
export type NumberingMode = (typeof NUMBERING_MODES)[number];
export const NUMBER_RESETS = ['yearly', 'never'] as const;
export type NumberReset = (typeof NUMBER_RESETS)[number];

export const DEFAULT_NUMBER_PATTERNS: Record<NumberSeries, string> = {
  invoice: 'INV-{YYYY}-{SEQ:5}',
  credit_memo: 'CM-{YYYY}-{SEQ:5}',
};
export const MAX_NUMBER_PATTERN_LENGTH = 40;
export const MAX_START_NUMBER = 999_999_999;
export const DEFAULT_DUE_DAYS = 14;
export const MAX_DUE_DAYS = 365;
export const MAX_TERMS_LENGTH = 500;
export const MAX_FOOTER_LENGTH = 1000;

const SEQ_RE = /\{SEQ(?::(\d{1,2}))?\}/g;

/** Why a pattern cannot be used, or null. */
export function numberPatternProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'must be text';
  const v = value.trim();
  if (!v) return 'must not be empty';
  if (v.length > MAX_NUMBER_PATTERN_LENGTH) return `must be at most ${MAX_NUMBER_PATTERN_LENGTH} characters`;
  const seqs = [...v.matchAll(SEQ_RE)];
  if (seqs.length !== 1) return 'must contain {SEQ} (or {SEQ:5} for five digits) exactly once';
  const pad = seqs[0][1] === undefined ? 1 : Number(seqs[0][1]);
  if (pad < 1 || pad > 12) return '{SEQ:n} pads to 1–12 digits';
  const rest = v.replace(SEQ_RE, '').replace(/\{YYYY\}/g, '');
  if (/[{}]/.test(rest)) return 'may use only {YYYY}, {SEQ} and {SEQ:n} as placeholders';
  if (!/^[A-Za-z0-9 _./#-]*$/.test(rest)) return 'may use letters, digits, spaces and - _ . / #';
  return null;
}

/** `INV-{YYYY}-{SEQ:5}` with n = 7 in 2026 → `INV-2026-00007`. */
export function formatDocumentNumber(pattern: string, n: number, year: string): string {
  return pattern
    .replace(/\{YYYY\}/g, year)
    .replace(SEQ_RE, (_m, pad) => String(n).padStart(pad === undefined ? 1 : Number(pad), '0'));
}

export interface NumberingSettings {
  mode: NumberingMode;
  patterns: Record<NumberSeries, string>;
  reset: NumberReset;
  starts: Record<NumberSeries, number>;
}

function startOf(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= MAX_START_NUMBER ? n : 1;
}

/** The numbering settings as every reader must see them. Junk reads as the default. */
export function resolveNumbering(map: Record<string, unknown>): NumberingSettings {
  const pat = (k: string, series: NumberSeries) => {
    const v = map[k];
    return typeof v === 'string' && numberPatternProblem(v) === null ? v.trim() : DEFAULT_NUMBER_PATTERNS[series];
  };
  const invoice = pat(NUMBERING_KEYS.invoicePattern, 'invoice');
  let memo = pat(NUMBERING_KEYS.memoPattern, 'credit_memo');
  // The series count separately, so one pattern for both would print the
  // same number on an invoice and on a credit memo. The memo series is told
  // apart instead (and the settings screen shows it).
  if (memo === invoice) memo = `CM-${invoice}`;
  return {
    mode: map[NUMBERING_KEYS.mode] === 'off' ? 'off' : 'core',
    patterns: { invoice, credit_memo: memo },
    reset: map[NUMBERING_KEYS.reset] === 'never' ? 'never' : 'yearly',
    starts: { invoice: startOf(map[NUMBERING_KEYS.invoiceStart]), credit_memo: startOf(map[NUMBERING_KEYS.memoStart]) },
  };
}

/**
 * The year a document belongs to, for `{YYYY}` and the yearly counter: the
 * year of its finalisation, which is the date printed on it — also when it is
 * numbered later (every issuer declined it after New Year), so the number and
 * the document date always agree.
 */
export function documentYear(at: string | undefined, timeZone = 'UTC'): string {
  return documentDay(at, timeZone).slice(0, 4);
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * The calendar day (`YYYY-MM-DD`) of instant `at` in the shop's timezone —
 * the date printed on a document, and the year its number counts in. An
 * unreadable instant is "now"; an unknown zone is UTC.
 */
export function documentDay(at: string | number | Date | undefined, timeZone = 'UTC'): string {
  const t = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(String(at ?? ''));
  const d = new Date(Number.isFinite(t) ? t : Date.now());
  let fmt = dayFormatters.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
      return d.toISOString().slice(0, 10);
    }
    dayFormatters.set(timeZone, fmt);
  }
  const p = fmt.formatToParts(d);
  const get = (k: string) => p.find((x) => x.type === k)?.value ?? '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : d.toISOString().slice(0, 10);
}

/**
 * The counter a document of `series` finalised in `year` takes its number
 * from. Shares the `nextSequence` namespace, under its own prefix.
 */
export function counterName(settings: NumberingSettings, series: NumberSeries, year: string): string {
  const yearly = settings.reset === 'yearly' && settings.patterns[series].includes('{YYYY}');
  return yearly ? `invoice_number:${series}:${year}` : `invoice_number:${series}`;
}

/**
 * Both counters a number of `series` in `year` must keep up to date: the
 * yearly one and the never-reset one. Only one hands the number out
 * (`counterName`); the other is raised to at least it in the same atomic
 * write. So a shop that switches its reset mode — or adds or removes
 * `{YYYY}` — continues past every number already issued and never prints one
 * twice: the never-reset counter is always ≥ every number of the series, and
 * the year's counter ≥ every number of that year.
 */
export function allCounterNames(series: NumberSeries, year: string): string[] {
  return [`invoice_number:${series}:${year}`, `invoice_number:${series}`];
}

/* ------------------------------------------------------------ template -- */

export interface TemplateSettings {
  dueDays: number;
  paymentTerms: string;
  footer: string;
  logo: string;
  emailOnIssue: boolean;
}

const LOGO_RE = /^\/uploads\/[A-Za-z0-9/_.-]{1,400}\.(png|jpe?g|webp)$/i;

export function resolveTemplate(map: Record<string, unknown>): TemplateSettings {
  const str = (k: string, max: number) => (typeof map[k] === 'string' ? (map[k] as string).trim().slice(0, max) : '');
  const days = Number(map[TEMPLATE_KEYS.dueDays]);
  const logo = str(TEMPLATE_KEYS.logo, 500);
  return {
    dueDays: Number.isInteger(days) && days >= 0 && days <= MAX_DUE_DAYS ? days : DEFAULT_DUE_DAYS,
    paymentTerms: str(TEMPLATE_KEYS.paymentTerms, MAX_TERMS_LENGTH),
    footer: str(TEMPLATE_KEYS.footer, MAX_FOOTER_LENGTH),
    logo: LOGO_RE.test(logo) && !logo.includes('..') ? logo : '',
    emailOnIssue: map[TEMPLATE_KEYS.emailOnIssue] === true || map[TEMPLATE_KEYS.emailOnIssue] === 'true',
  };
}

/** `2026-10-26T…` + 14 days → `2026-11-09`, counted from the document's day in the shop's timezone. */
export function dueDateOf(finalisedAt: string, days: number, timeZone = 'UTC'): string {
  const day = documentDay(finalisedAt, timeZone);
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * `settings-validate.ts` asks this for every key. `undefined` = not mine;
 * `null` = valid; a string = the problem.
 */
export function validateNumberingSetting(key: string, value: unknown): string | null | undefined {
  const empty = value === null || value === undefined || value === '';
  switch (key) {
    case NUMBERING_KEYS.mode:
      return empty || (NUMBERING_MODES as readonly unknown[]).includes(value) ? null : `must be one of: ${NUMBERING_MODES.join(', ')}`;
    case NUMBERING_KEYS.reset:
      return empty || (NUMBER_RESETS as readonly unknown[]).includes(value) ? null : `must be one of: ${NUMBER_RESETS.join(', ')}`;
    case NUMBERING_KEYS.invoicePattern:
    case NUMBERING_KEYS.memoPattern:
      return empty ? null : numberPatternProblem(value);
    case NUMBERING_KEYS.invoiceStart:
    case NUMBERING_KEYS.memoStart: {
      if (empty) return null;
      const n = typeof value === 'number' ? value : Number(value);
      return Number.isInteger(n) && n >= 1 && n <= MAX_START_NUMBER ? null : `must be a whole number from 1 to ${MAX_START_NUMBER}`;
    }
    case TEMPLATE_KEYS.dueDays: {
      if (empty) return null;
      const n = typeof value === 'number' ? value : Number(value);
      return Number.isInteger(n) && n >= 0 && n <= MAX_DUE_DAYS ? null : `must be a whole number of days from 0 to ${MAX_DUE_DAYS}`;
    }
    case TEMPLATE_KEYS.paymentTerms:
      if (empty) return null;
      return typeof value === 'string' && value.length <= MAX_TERMS_LENGTH ? null : `must be text of at most ${MAX_TERMS_LENGTH} characters`;
    case TEMPLATE_KEYS.footer:
      if (empty) return null;
      return typeof value === 'string' && value.length <= MAX_FOOTER_LENGTH ? null : `must be text of at most ${MAX_FOOTER_LENGTH} characters`;
    case TEMPLATE_KEYS.logo:
      if (empty) return null;
      return typeof value === 'string' && LOGO_RE.test(value.trim()) && !value.includes('..')
        ? null : 'must be a PNG, JPEG or WebP from the media library (/uploads/…)';
    case TEMPLATE_KEYS.emailOnIssue:
      return empty || typeof value === 'boolean' || value === 'true' || value === 'false' ? null : 'must be true or false';
    default:
      return undefined;
  }
}
