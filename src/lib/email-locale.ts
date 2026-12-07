/**
 * The language transactional emails are written in.
 *
 * ## Why this is not the site's routing locale
 *
 * `SITE_LOCALES` / `SITE_DEFAULT_LOCALE` (lib/i18n.ts) drive Astro ROUTING at
 * build time: which `/xx/` prefixes exist and which locale is served
 * un-prefixed. A headless shop whose storefront lives elsewhere has no reason
 * to change its URL structure to get Greek emails, and a shop that does change
 * it gets every URL moved as a side effect. So the email language is its own,
 * staff-only setting, `email_locale`, and `SITE_LOCALES` keeps meaning exactly
 * what it meant.
 *
 * Unset, it falls back to the site's default locale and then to English, so an
 * install that never opens the setting behaves as before.
 *
 * ## Staff-only
 *
 * The key is not `public_`-prefixed and not in `PUBLIC_SETTING_KEYS`, so
 * `settings-visibility.ts` withholds it from anonymous callers. It discloses
 * little, but nothing outside the business needs it either, and keeping it out
 * is the default this codebase relies on.
 *
 * ## Money and dates follow it
 *
 * `formatMoney` takes the READER's locale. On the email path the reader is the
 * recipient, and the shop has declared their language here, so a Greek shop's
 * confirmation says "25,00 €" rather than "€25.00".
 */
import { defaultLocale, locales, parseLocaleList } from './i18n';
import { formatMoney } from './money-format';

/** The settings key. */
export const EMAIL_LOCALE_SETTING = 'email_locale';

/** Languages with built-in email wording. Others fall back to English. */
export const BUNDLED_EMAIL_LOCALES = ['en', 'el', 'de'] as const;
export type BundledEmailLocale = typeof BUNDLED_EMAIL_LOCALES[number];

/**
 * Every language an operator may choose for emails: the bundled three plus
 * whatever the site itself is configured for. A French shop can write its own
 * French templates even though no French defaults ship; until it does, the
 * fallback is the English default.
 */
export function emailLocaleChoices(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [...BUNDLED_EMAIL_LOCALES];
  for (const l of locales(env)) if (!out.includes(l)) out.push(l);
  return out;
}

/** Is `value` a language this install may send email in? */
export function isEmailLocale(value: unknown, env: NodeJS.ProcessEnv = process.env): value is string {
  if (typeof value !== 'string') return false;
  // Same narrow tag shape as the routing locales: this string ends up in a
  // settings KEY (`email_template_<id>.<locale>`) and an `lang` attribute.
  if (parseLocaleList(value).join() !== value) return false;
  return emailLocaleChoices(env).includes(value);
}

/** The email language when the setting is unset: the site default, then English. */
export function defaultEmailLocale(env: NodeJS.ProcessEnv = process.env): string {
  const site = defaultLocale(env);
  return isEmailLocale(site, env) ? site : 'en';
}

/**
 * The email language for this install, from the settings map.
 *
 * Never throws and never returns an unusable value: a stored value that is
 * not a known language (typed through the raw settings API, or left behind by
 * a locale that was since removed) reads as unset rather than sending mail in
 * a language with no wording.
 */
export function resolveEmailLocale(
  settings: Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    const raw = settings?.[EMAIL_LOCALE_SETTING];
    const v = typeof raw === 'string' ? raw.trim() : '';
    return v && isEmailLocale(v, env) ? v : defaultEmailLocale(env);
  } catch {
    return 'en';
  }
}

/**
 * The Intl locale to FORMAT with.
 *
 * English stays the bare `en` it has always been, so an unchanged install's
 * totals read exactly as before ("€25.00"). Greek and German are pinned to
 * their home region, which is the convention a reader expects ("25,00 €").
 */
export function intlLocale(locale: string): string {
  if (locale === 'el') return 'el-GR';
  if (locale === 'de') return 'de-DE';
  // A region tag (`de-AT`, `el-CY`) is already what Intl should format with.
  return locale || 'en';
}

/** Money for an email, in the email's language. Never throws. */
export function emailMoney(cents: unknown, currency: string | null | undefined, locale: string): string {
  return formatMoney(cents, { currency: currency || undefined, locale: intlLocale(locale) });
}

/**
 * A date (and optionally time) for an email, in the email's language.
 *
 * `timeZone` is the shop's own (`shop_timezone`); without it UTC, so an order
 * placed just before midnight is not dated by whichever server happens to send
 * the mail. An unparseable value comes back as the raw string rather than
 * "Invalid Date", and an absent one as the empty string.
 */
export function emailDate(
  iso: unknown,
  locale: string,
  opts: { timeZone?: string; withTime?: boolean } = {},
): string {
  const raw = typeof iso === 'string' ? iso : '';
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const options: Intl.DateTimeFormatOptions = opts.withTime
    ? { dateStyle: 'long', timeStyle: 'short' }
    : { dateStyle: 'long' };
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), { ...options, timeZone: opts.timeZone || 'UTC' }).format(d);
  } catch {
    try {
      return new Intl.DateTimeFormat(intlLocale(locale), { ...options, timeZone: 'UTC' }).format(d);
    } catch {
      return raw.slice(0, opts.withTime ? 16 : 10);
    }
  }
}
