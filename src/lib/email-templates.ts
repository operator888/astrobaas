/**
 * Operator-editable wording for the emails this site sends (C-112), per
 * language.
 *
 * ## Wording, not delivery
 *
 * A template supplies a SUBJECT and a BODY. It does not decide who is written
 * to, when, or whether the mail is sent at all — those stay in the code that
 * knows. That boundary is what stops "the operator can edit the emails" from
 * becoming "the operator can accidentally stop the password reset from being
 * sent".
 *
 * ## The placeholder grammar
 *
 * A body is plain text. `{{name}}` (letters, digits, underscore; spaces inside
 * the braces allowed; case-insensitive) is replaced when the email is sent.
 * There are two kinds:
 *
 * - INLINE placeholders (`{{order_number}}`, `{{customer_name}}`) are one line
 *   of text, inserted where they stand.
 * - BLOCK placeholders (`{{order_lines}}`, `{{order_totals}}`, …, listed per
 *   template in `blocks`) are rendered by CODE: the itemised lines, the totals,
 *   the bank details. The operator decides where a block goes and what prose
 *   surrounds it, never what is inside it — so a total cannot be retyped
 *   wrong, and the plain-text and HTML parts always agree, because both come
 *   from the same numbers.
 *
 * Anything else in the braces is refused on save with the list of what is
 * available. Nothing else is syntax: there is no markup, no conditionals, no
 * loops. A `<b>` the operator types arrives as the four characters `<b>`.
 *
 * ## One template, two parts
 *
 * The TEXT part is the body with every placeholder replaced by its text
 * rendering; blank lines left by an empty block collapse to one.
 *
 * The HTML part is built from the same body: each blank-line-separated
 * paragraph becomes a `<p>` of ESCAPED text, a line break inside one a `<br>`,
 * and a block placeholder is replaced by the code-rendered HTML of that block
 * (a table, a highlighted box, a button). A block in the middle of a paragraph
 * splits it, so markup is never nested inside a `<p>`. The builders then wrap
 * the result in the shared frame (lib/email-layout.ts).
 *
 * Templates whose email has always been plain text (password reset, sign-in
 * link, newsletter confirmation, form notice) stay text-only: no HTML part,
 * no way for an operator to paste a tracking pixel into a password reset.
 *
 * ## Per language
 *
 * Stored under `email_template_<id>.<locale>`, one row per (template,
 * language). The language is the email language (`email_locale`,
 * lib/email-locale.ts). Rendering order:
 *
 *   1. the stored template for the email language, if it passes validation;
 *   2. the built-in default for that language;
 *   3. the built-in English.
 *
 * The pre-language key `email_template_<id>` (installs that customised before
 * this existed) is read as the stored template of the DEFAULT email language,
 * so an install that changes nothing keeps its wording. Saving or resetting
 * that language through the editor retires it.
 *
 * ## Required placeholders are the whole safety story
 *
 * Each template declares the placeholders it cannot do without, and a body
 * missing one is refused on save with the reason. Rendering has the second
 * door: a stored template that fails the same validation — written before a
 * placeholder was added, or pushed through the raw settings API — falls back
 * to the built-in default with a logged warning, rather than sending something
 * broken. Nothing here throws: a template is never a reason for a checkout to
 * fail.
 */
import { headerSafe } from './email-mime';
import { escapeHtml as esc } from './escape-html';
import { paragraphHtml, linkHtml } from './email-layout';
import { TEMPLATE_DEFAULTS, bundledLanguage, type TemplateText } from './commerce/email-strings';
import {
  EMAIL_LOCALE_SETTING, defaultEmailLocale, resolveEmailLocale,
} from './email-locale';

export interface EmailTemplateDef {
  id: string;
  label: string;
  /** When this is sent, in a sentence an operator can act on. */
  when: string;
  /** Every placeholder this template is given. */
  placeholders: readonly string[];
  /** Without these the email does not do its job. Enforced on save and at render. */
  required: readonly string[];
  /**
   * Placeholders whose content is rendered by code as a whole block — lines,
   * totals, a box, a button. They may not go in the subject.
   */
  blocks?: readonly string[];
  /** The body also yields an HTML part. */
  html?: boolean;
  /** Who reads it: the shop's customer, or the shop's own staff. */
  audience: 'customer' | 'staff';
  /** The built-in English subject (also the last fallback). */
  defaultSubject: string;
  /** The built-in English body. */
  defaultBody: string;
  /**
   * Only the subject is editable: the body is built by code and is not yet a
   * template (see `TEMPLATE_DEFAULTS` for which and why).
   */
  subjectOnly?: boolean;
  /**
   * An empty stored body means "keep the built-in body". For the two
   * templates that used to be subject-only, so an install that customised
   * only the subject keeps that subject after upgrading.
   */
  bodyOptional?: boolean;
}

const en = (id: string): TemplateText => TEMPLATE_DEFAULTS[id].en;

/**
 * The catalogue.
 *
 * Only emails whose WORDING an operator would want to change. The bounce
 * notice, the health probe and the newsletter campaign body are absent: the
 * first two are for the operator's own eyes and the third is already composed
 * per send. The "paid after cancellation" alarm is absent too: it is a
 * staff-only alert about money that has to go back, it is built in every
 * bundled language, and an editable version is one where the refund
 * instruction can be deleted.
 */
export const EMAIL_TEMPLATES: readonly EmailTemplateDef[] = [
  {
    id: 'order_confirmation',
    label: 'Order confirmation',
    when: 'To the customer, as soon as an order is placed.',
    placeholders: [
      'site_title', 'site_url', 'order_number', 'order_date', 'customer_name', 'order_total',
      'order_lines', 'order_totals', 'next_step', 'payment_instructions', 'downloads', 'receipt_link',
    ],
    blocks: ['order_lines', 'order_totals', 'next_step', 'payment_instructions', 'downloads', 'receipt_link'],
    // The itemisation and the totals are the document; the bank details are
    // what makes a bank-transfer order payable at all (empty for every other
    // method, so keeping it costs nothing).
    required: ['order_number', 'order_lines', 'order_totals', 'payment_instructions'],
    html: true,
    audience: 'customer',
    bodyOptional: true,
    defaultSubject: en('order_confirmation').subject,
    defaultBody: en('order_confirmation').body,
  },
  {
    id: 'sale_notify',
    label: 'New-order notice to the shop',
    when: 'To the shop’s own sale-notification addresses, when an order comes in.',
    placeholders: [
      'site_title', 'order_number', 'order_total', 'payment_state', 'payment_method',
      'customer_email', 'customer_name', 'order_date',
      'order_summary', 'order_lines', 'admin_link', 'payment_warning',
    ],
    blocks: ['order_summary', 'order_lines', 'admin_link', 'payment_warning'],
    // The warning is the line that stops an unpaid order being shipped.
    required: ['order_number', 'order_summary', 'order_lines', 'payment_warning'],
    html: true,
    audience: 'staff',
    defaultSubject: en('sale_notify').subject,
    defaultBody: en('sale_notify').body,
  },
  {
    id: 'order_shipped',
    label: 'Order shipped',
    when: 'To the customer, the first time tracking is recorded on their order.',
    placeholders: [
      'site_title', 'site_url', 'order_number', 'customer_name', 'carrier', 'tracking_number',
      'tracking', 'order_lines', 'receipt_link',
    ],
    blocks: ['tracking', 'order_lines', 'receipt_link'],
    required: ['order_number', 'tracking'],
    html: true,
    audience: 'customer',
    bodyOptional: true,
    defaultSubject: en('order_shipped').subject,
    defaultBody: en('order_shipped').body,
  },
  {
    id: 'downloads_ready',
    label: 'Downloads ready',
    when: 'To the customer, when their downloads become available, and when staff resend them.',
    placeholders: ['site_title', 'site_url', 'order_number', 'customer_name', 'resend_note', 'downloads_list', 'download_link'],
    blocks: ['resend_note', 'downloads_list', 'download_link'],
    required: ['order_number', 'download_link'],
    html: true,
    audience: 'customer',
    defaultSubject: en('downloads_ready').subject,
    defaultBody: en('downloads_ready').body,
  },
  {
    id: 'stock_back',
    label: 'Back in stock',
    when: 'Once, to somebody who asked to be told when a sold-out product returned.',
    placeholders: ['site_title', 'product_name', 'product_url'],
    required: ['product_name'],
    subjectOnly: true,
    audience: 'customer',
    defaultSubject: en('stock_back').subject,
    defaultBody: en('stock_back').body,
  },
  {
    id: 'order_recovery',
    label: 'Unpaid order reminder',
    when: 'Once, to a customer whose order is still unpaid — before it is cancelled.',
    placeholders: ['site_title', 'order_number', 'order_total', 'days_left', 'payment_instructions'],
    required: ['order_number'],
    subjectOnly: true,
    audience: 'customer',
    defaultSubject: en('order_recovery').subject,
    defaultBody: en('order_recovery').body,
  },
  {
    id: 'password_reset',
    label: 'Password reset',
    when: 'When somebody asks to reset their password.',
    placeholders: ['site_title', 'reset_link', 'expires_in'],
    // Without the link the mail sends, looks fine, and is useless.
    required: ['reset_link'],
    audience: 'customer',
    defaultSubject: en('password_reset').subject,
    defaultBody: en('password_reset').body,
  },
  {
    id: 'magic_link',
    label: 'Sign-in link',
    when: 'When somebody signs in with a link instead of a password.',
    placeholders: ['site_title', 'sign_in_link', 'expires_in'],
    required: ['sign_in_link'],
    audience: 'customer',
    defaultSubject: en('magic_link').subject,
    defaultBody: en('magic_link').body,
  },
  {
    id: 'newsletter_confirm',
    label: 'Newsletter confirmation',
    when: 'To a new subscriber, to confirm they meant to subscribe.',
    placeholders: ['site_title', 'confirm_link'],
    // Double opt-in without a confirm link is a subscriber who can never be
    // mailed and a list that looks broken.
    required: ['confirm_link'],
    audience: 'customer',
    defaultSubject: en('newsletter_confirm').subject,
    defaultBody: en('newsletter_confirm').body,
  },
  {
    id: 'submission_notice',
    label: 'New form submission',
    when: 'To the site owner, when somebody sends a form.',
    placeholders: ['site_title', 'what', 'admin_link'],
    required: [],
    audience: 'staff',
    defaultSubject: en('submission_notice').subject,
    defaultBody: en('submission_notice').body,
  },
] as const;

export function getEmailTemplate(id: string): EmailTemplateDef | undefined {
  return EMAIL_TEMPLATES.find((t) => t.id === id);
}

/**
 * The settings key one template's override lives under.
 *
 * With a locale: `email_template_<id>.<locale>`, the per-language row. Without
 * one: the pre-language key, still read for the default email language.
 */
export function emailTemplateKey(id: string, locale?: string): string {
  return locale ? `email_template_${id}.${locale}` : `email_template_${id}`;
}

/**
 * The built-in wording for a language, and the language it actually is in —
 * English when the language has none for this template.
 */
export function builtinTemplate(def: EmailTemplateDef, locale: string): TemplateText & { locale: string } {
  const all = TEMPLATE_DEFAULTS[def.id] as Record<string, TemplateText | undefined> | undefined;
  // `el-GR` uses the Greek built-in: the region does not change the wording.
  const lang = bundledLanguage(locale, (l) => !!all?.[l]);
  const own = lang ? all?.[lang] : undefined;
  if (own && lang) return { ...own, locale: lang };
  return { subject: def.defaultSubject, body: def.defaultBody, locale: 'en' };
}

/** Which languages have built-in wording for this template. */
export function builtinLocales(def: EmailTemplateDef): string[] {
  return Object.keys(TEMPLATE_DEFAULTS[def.id] ?? { en: true });
}

/**
 * What the settings table holds for this template in this language, or
 * `undefined`.
 *
 * Falls back to the pre-language key only for the DEFAULT email language: that
 * is the language an install that customised before languages existed was
 * sending in, so its wording keeps going out. For any other language, the
 * old row says nothing.
 */
export function storedTemplateValue(
  id: string,
  locale: string,
  settings: Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  const own = settings?.[emailTemplateKey(id, locale)];
  if (own !== undefined && own !== null && own !== '') return own;
  if (locale === defaultEmailLocale(env)) {
    const legacy = settings?.[emailTemplateKey(id)];
    if (legacy !== undefined && legacy !== null && legacy !== '') return legacy;
  }
  return undefined;
}

export interface EmailTemplateOverride {
  subject: string;
  body: string;
}

const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;

/** Every placeholder a string uses, lower-cased and de-duplicated. */
export function placeholdersIn(text: string): string[] {
  return [...new Set([...String(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1].toLowerCase()))];
}

/**
 * Why this edit cannot be saved, or `null`.
 *
 * Every message names the specific thing to fix. "Invalid template" is a
 * message an operator can only respond to by giving up.
 */
export function templateProblem(def: EmailTemplateDef, edit: EmailTemplateOverride): string | null {
  const subject = String(edit?.subject ?? '').trim();
  const body = String(edit?.body ?? '').trim();
  const keepsBuiltinBody = def.subjectOnly || (def.bodyOptional && !body);
  if (!subject) return 'The subject cannot be empty.';
  // A subject-only template keeps the built-in body, so an empty one here is
  // the normal case rather than a mistake.
  if (!body && !keepsBuiltinBody) return 'The message cannot be empty.';
  if (subject.length > 200) return 'The subject is too long (200 characters at most).';
  if (body.length > 20_000) return 'The message is too long (20,000 characters at most).';

  // A subject is a header. CR/LF in one is how an injected header gets added,
  // and this is an operator-supplied string.
  if (/[\r\n]/.test(String(edit.subject ?? ''))) return 'The subject cannot contain a line break.';

  const known = new Set(def.placeholders.map((p) => p.toLowerCase()));
  const used = [...placeholdersIn(subject), ...placeholdersIn(body)];
  const unknown = [...new Set(used.filter((p) => !known.has(p)))];
  if (unknown.length) {
    return `This email has no ${unknown.map((u) => `{{${u}}}`).join(', ')}. Available: ${def.placeholders.map((p) => `{{${p}}}`).join(', ')}.`;
  }

  // A block is several lines (or a table) by nature; in a header it would be
  // flattened into one unreadable line — and some blocks carry a signed link.
  const blocks = new Set((def.blocks ?? []).map((b) => b.toLowerCase()));
  const blockInSubject = placeholdersIn(subject).filter((p) => blocks.has(p));
  if (blockInSubject.length) {
    return `${blockInSubject.map((m) => `{{${m}}}`).join(', ')} cannot go in the subject — it is a block of several lines. Put it in the message.`;
  }

  // A required placeholder must be in the BODY. The first version of this
  // accepted it in the subject too, which was worse than useless: it let an
  // operator save a password reset whose body says "contact support" and whose
  // SUBJECT LINE carries the live token — into MTA logs, notification previews
  // and lock-screen banners, where a subject is the one part that travels
  // furthest and is logged most.
  //
  // A template that keeps its built-in body is checked against that body,
  // which is the body that will actually be sent.
  const inBody = new Set(placeholdersIn(keepsBuiltinBody ? def.defaultBody : body));
  const missing = def.required.filter((r) => !inBody.has(r.toLowerCase()));
  if (missing.length) {
    return `${missing.map((m) => `{{${m}}}`).join(', ')} has to stay in the message — without it this email does not do its job.`;
  }

  // A SECRET does not belong in a subject line, wherever else it appears.
  const secretInSubject = def.required.filter(
    (r) => /link|token|code|password/i.test(r) && placeholdersIn(subject).includes(r.toLowerCase()),
  );
  if (secretInSubject.length) {
    return `${secretInSubject.map((m) => `{{${m}}}`).join(', ')} cannot go in the subject — a subject line is logged by mail servers and shown on lock screens.`;
  }
  return null;
}

/** The stored value as an edit, whatever shape the driver returned it in, or `null`. */
function parseStored(raw: unknown): EmailTemplateOverride | null {
  if (!raw) return null;
  let value: unknown = raw;
  if (typeof value === 'string') {
    // The relational driver stores settings as TEXT, so a saved object comes
    // back as its JSON. Same shape the other object-valued settings handle.
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    subject: String((value as any).subject ?? ''),
    body: String((value as any).body ?? ''),
  };
}

/** Read a stored override, or `null` when there is none or it is unusable. */
export function readOverride(def: EmailTemplateDef, raw: unknown): EmailTemplateOverride | null {
  const edit = parseStored(raw);
  if (!edit) return null;
  // The second door. A template written before a placeholder was renamed would
  // otherwise send a customer `{{order_no}}` verbatim.
  return templateProblem(def, edit) ? null : edit;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

type Segment = { kind: 'text'; text: string } | { kind: 'inline' | 'block'; name: string; value: string };

/**
 * Split a template into literal text and placeholders, with each value looked
 * up.
 *
 * One tokenizer for both parts is what makes them agree. It also does the one
 * piece of tidying a missing value needs: "Hello {{customer_name}}," with no
 * name would read "Hello ," — so the space before an EMPTY inline value is
 * dropped when punctuation or the end of a line follows it.
 */
function segments(text: string, values: Record<string, string>, blocks: ReadonlySet<string>): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(PLACEHOLDER)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: 'text', text: text.slice(last, at) });
    const name = m[1].toLowerCase();
    out.push({ kind: blocks.has(name) ? 'block' : 'inline', name, value: values[name] ?? '' });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });

  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    if (s.kind !== 'inline' || s.value !== '') continue;
    const prev = out[i - 1];
    const next = out[i + 1];
    const nextText = next?.kind === 'text' ? next.text : next ? 'x' : '';
    if (prev?.kind === 'text' && /[ \t]+$/.test(prev.text) && (/^[,.;:!?·]/.test(nextText) || /^(\r?\n|$)/.test(nextText))) {
      prev.text = prev.text.replace(/[ \t]+$/, '');
    }
  }
  return out;
}

/** Tidy a rendered text part: no trailing spaces, at most one blank line in a row. */
function tidyText(text: string): string {
  return text
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The plain-text part: every placeholder replaced by its text. */
function renderBodyText(body: string, values: Record<string, string>, blocks: ReadonlySet<string>): string {
  return tidyText(segments(body, values, blocks).map((s) => (s.kind === 'text' ? s.text : s.value)).join(''));
}

/**
 * The HTML part, from the same body. See the module docblock for the rules.
 *
 * Literal text and inline values are escaped here; block HTML comes from the
 * builder (`htmlBlocks`), which escapes its own values. A block with no HTML
 * rendering falls back to its text, escaped.
 */
function renderBodyHtml(
  body: string,
  values: Record<string, string>,
  blocks: ReadonlySet<string>,
  htmlBlocks: Record<string, string>,
): string {
  const out: string[] = [];
  for (const para of body.split(/\n[ \t]*\n/)) {
    let current = '';
    const flush = () => {
      const html = current.replace(/^(\s|\n)+|(\s|\n)+$/g, '');
      if (html) out.push(`<p style="margin:0 0 16px;line-height:1.55">${html.replace(/\n/g, '<br>')}</p>`);
      current = '';
    };
    for (const s of segments(para, values, blocks)) {
      if (s.kind === 'text') {
        current += esc(s.text);
      } else if (s.kind === 'inline') {
        // A web address becomes a link; everything else is text.
        current += s.name.endsWith('_url') && /^https?:\/\//i.test(s.value) ? linkHtml(s.value) : esc(s.value);
      } else {
        flush();
        const html = htmlBlocks[s.name];
        if (html) out.push(html);
        else if (s.value.trim()) out.push(paragraphHtml(s.value.trim()));
      }
    }
    flush();
  }
  return out.join('\n');
}

/**
 * Fill a template's text.
 *
 * A placeholder with no value becomes the empty string rather than staying as
 * `{{customer_name}}`, because an unfilled placeholder in a customer's inbox
 * is worse than a slightly awkward sentence. Values are inserted verbatim —
 * this is plain text, and there is nothing to escape.
 */
export function fillTemplate(text: string, params: Record<string, unknown>): string {
  return segments(String(text ?? ''), lowerValues(params), new Set())
    .map((s) => (s.kind === 'text' ? s.text : s.value)).join('');
}

function lowerValues(params: Record<string, unknown> | null | undefined): Record<string, string> {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    lower[k.toLowerCase()] = v === null || v === undefined ? '' : String(v);
  }
  return lower;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  /**
   * The body as HTML (without the frame), for templates that have an HTML
   * part and when the caller supplied the blocks' HTML.
   */
  html?: string;
  /** True when the operator's own wording was used. Surfaced in the preview. */
  customised: boolean;
  /** The language the wording is actually in (English when that one has none). */
  locale: string;
  /**
   * Set when a stored template existed and could not be used: the reason it
   * was refused. The built-in wording went out instead.
   */
  fallbackReason?: string;
}

export interface RenderOptions {
  /** The email language. Default English. */
  locale?: string;
  /** Code-rendered HTML for the block placeholders. Its presence asks for an HTML part. */
  htmlBlocks?: Record<string, string>;
  /** Where the fallback warning goes. Default `console.warn`. */
  warn?: (message: string) => void;
}

/**
 * The subject and body to send.
 *
 * `settingValue` is what the settings table holds for this template in this
 * language (see `storedTemplateValue`), passed in rather than read here — this
 * stays pure, so every caller and every test runs the identical code.
 *
 * Never throws for a stored value of any shape; returns `null` only for an id
 * that is not in the catalogue.
 */
export function renderEmailTemplate(
  id: string,
  params: Record<string, unknown>,
  settingValue?: unknown,
  opts: RenderOptions = {},
): RenderedEmail | null {
  const def = getEmailTemplate(id);
  if (!def) return null;
  const locale = opts.locale || 'en';
  const builtin = builtinTemplate(def, locale);
  const warn = opts.warn ?? ((m: string) => console.warn(m));

  const stored = parseStored(settingValue);
  const problem = stored ? templateProblem(def, stored) : null;
  const override = stored && !problem ? stored : null;
  let fallbackReason: string | undefined;
  if (stored && problem) {
    fallbackReason = problem;
    // Logged, never thrown: the customer still gets an email, in the built-in
    // wording, and the operator can see why in the log.
    try { warn(`[email-templates] the stored "${id}" template (${locale}) cannot be used — ${problem} Sending the built-in wording instead.`); } catch { /* a logger must not stop the mail */ }
  }

  const values = lowerValues(params);
  const blocks = new Set((def.blocks ?? []).map((b) => b.toLowerCase()));

  // A subject-only template never takes its body from the override, even if
  // one somehow got stored — the built-in document is the one that agrees with
  // what the code renders beside it. A body-optional one with an empty stored
  // body keeps the built-in body for its language.
  const bodySource = def.subjectOnly || !override || !override.body.trim()
    ? builtin.body
    : override.body;
  const body = bodySource.replace(/\r\n?/g, '\n');
  const subjectSource = override?.subject ?? builtin.subject;
  // A block in a subject is refused on save; the built-ins have none. Should
  // one get there anyway, it renders as nothing rather than as many lines.
  const subjectValues = { ...values };
  for (const b of blocks) subjectValues[b] = '';
  const subject = segments(subjectSource, subjectValues, new Set())
    .map((s) => (s.kind === 'text' ? s.text : s.value)).join('');

  const text = renderBodyText(body, values, blocks);
  const html = def.html && opts.htmlBlocks
    ? renderBodyHtml(body, values, blocks, opts.htmlBlocks)
    : undefined;
  return {
    // headerSafe last, so an operator's subject and a filled-in value are both
    // flattened — a customer name containing a newline is the injection here.
    subject: headerSafe(subject),
    text,
    ...(html !== undefined ? { html } : {}),
    customised: override !== null,
    locale: override ? locale : builtin.locale,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

/**
 * Render a template from a settings MAP: resolve the email language, pick the
 * stored row for it, render. The one call every builder's wiring makes.
 */
export function renderTemplateFromSettings(
  id: string,
  params: Record<string, unknown>,
  settings: Record<string, unknown> | null | undefined,
  opts: Omit<RenderOptions, 'locale'> & { locale?: string; env?: NodeJS.ProcessEnv } = {},
): RenderedEmail | null {
  const env = opts.env ?? process.env;
  const locale = opts.locale ?? resolveEmailLocale(settings ?? {}, env);
  return renderEmailTemplate(id, params, storedTemplateValue(id, locale, settings, env), { ...opts, locale });
}

/**
 * Render a template using the settings table, for a caller inside a request.
 *
 * Exists so the senders share one line rather than copies of "read the
 * setting, call the renderer, fall back". A read that fails does not stop the
 * email: the built-in wording goes out instead, because a database hiccup must
 * not swallow a password reset.
 */
export async function renderStoredTemplate(
  id: string,
  params: Record<string, unknown>,
  readSetting: (key: string) => Promise<{ value?: unknown } | null | undefined>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RenderedEmail | null> {
  const read = async (key: string): Promise<unknown> => {
    try { return (await readSetting(key))?.value; } catch { return undefined; }
  };
  const locale = resolveEmailLocale({ [EMAIL_LOCALE_SETTING]: await read(EMAIL_LOCALE_SETTING) }, env);
  const map: Record<string, unknown> = {
    [emailTemplateKey(id, locale)]: await read(emailTemplateKey(id, locale)),
  };
  if (locale === defaultEmailLocale(env)) map[emailTemplateKey(id)] = await read(emailTemplateKey(id));
  return renderEmailTemplate(id, params, storedTemplateValue(id, locale, map, env), { locale });
}
