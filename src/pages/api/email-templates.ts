import type { APIRoute } from 'astro';
import { LocalDB } from '../../lib/localdb';
import { ApiResponseBuilder } from '../../lib/api-response';
import {
  EMAIL_TEMPLATES, getEmailTemplate, emailTemplateKey, storedTemplateValue,
  readOverride, templateProblem, builtinTemplate, builtinLocales,
} from '../../lib/email-templates';
import {
  emailLocaleChoices, defaultEmailLocale, resolveEmailLocale, isEmailLocale, EMAIL_LOCALE_SETTING,
} from '../../lib/email-locale';
import { settingsMap, renderFor } from '../../lib/email-template-admin';
import { sampleOrder } from '../../lib/email-preview';

export const prerender = false;

/**
 * GET    /api/email-templates?locale=el      — the catalogue, in one language
 * PUT    /api/email-templates                — save one template in one language
 * DELETE /api/email-templates?id=…&locale=…  — back to the built-in wording
 *
 * Admin only. These emails carry password resets and sign-in links; the ability
 * to reword them is the ability to phrase a phishing message in the site's own
 * voice, from the site's own address.
 *
 * Every write is validated by the SAME function the renderer validates with, so
 * "it saved" and "it will actually be used" cannot come apart. A template that
 * fails validation at render time falls back to the built-in wording rather
 * than sending something broken.
 *
 * Storage is one settings row per (template, language):
 * `email_template_<id>.<locale>`. The pre-language row `email_template_<id>`
 * is still read for the default email language; saving or resetting that
 * language here retires it, so it cannot resurface later in a different
 * language.
 */

const isAdmin = (locals: App.Locals) => locals.user?.role === 'admin';

export const GET: APIRoute = async ({ url, locals }) => {
  try {
    if (!isAdmin(locals)) return ApiResponseBuilder.forbidden('Only an admin can read email templates');
    await LocalDB.init();
    const settings = await settingsMap();
    const emailLocale = resolveEmailLocale(settings);
    const asked = new URL(url).searchParams.get('locale') ?? '';
    const locale = asked && isEmailLocale(asked) ? asked : emailLocale;
    const choices = emailLocaleChoices();
    const sample = sampleOrder(settings);

    const templates = [];
    for (const def of EMAIL_TEMPLATES) {
      const stored = storedTemplateValue(def.id, locale, settings);
      const override = readOverride(def, stored);
      const problem = stored && !override
        ? (typeof stored === 'object' || typeof stored === 'string' ? templateProblem(def, parseLoose(stored)) : null)
        : null;
      const builtin = builtinTemplate(def, locale);
      templates.push({
        id: def.id,
        label: def.label,
        when: def.when,
        audience: def.audience,
        placeholders: def.placeholders,
        required: def.required,
        blocks: def.blocks ?? [],
        subjectOnly: def.subjectOnly === true,
        bodyOptional: def.bodyOptional === true,
        html: def.html === true,
        // The built-in wording for THIS language, and which language it is
        // really in (English for a language with none for this template).
        defaultSubject: builtin.subject,
        defaultBody: builtin.body,
        builtinLocale: builtin.locale,
        builtinLocales: builtinLocales(def),
        subject: override?.subject ?? builtin.subject,
        body: override && override.body.trim() && !def.subjectOnly ? override.body : builtin.body,
        customised: override !== null,
        customisedLocales: choices.filter((l) => readOverride(def, storedTemplateValue(def.id, l, settings)) !== null),
        // A stored version exists and is not being used: say why.
        storedProblem: problem,
        // What actually goes out, rendered by the real builder.
        preview: await renderFor(def, locale, stored, sample, true, settings).catch(() => null),
      });
    }
    return ApiResponseBuilder.success({
      locale,
      emailLocale,
      // Unset means "the site's default language, then English".
      emailLocaleSetting: typeof settings[EMAIL_LOCALE_SETTING] === 'string' ? settings[EMAIL_LOCALE_SETTING] : '',
      defaultEmailLocale: defaultEmailLocale(),
      locales: choices,
      templates,
    }, 'Email templates');
  } catch (err) {
    console.error('Email template read error:', err);
    return ApiResponseBuilder.serverError('Could not read the email templates');
  }
};

/** A stored value as an edit, for explaining why it is refused. */
function parseLoose(raw: unknown): { subject: string; body: string } {
  let v: unknown = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = {}; } }
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { subject: String(o.subject ?? ''), body: String(o.body ?? '') };
}

export const PUT: APIRoute = async ({ request, locals }) => {
  try {
    if (!isAdmin(locals)) return ApiResponseBuilder.forbidden('Only an admin can change email templates');
    await LocalDB.init();

    const body = await request.json().catch(() => null) as
      { id?: unknown; locale?: unknown; subject?: unknown; body?: unknown } | null;
    const def = getEmailTemplate(String(body?.id ?? ''));
    if (!def) return ApiResponseBuilder.notFound('Email template');
    const settings = await settingsMap();
    // No language given: the one emails are currently sent in, which is what
    // a client written before languages existed meant.
    const locale = body?.locale === undefined || body?.locale === '' ? resolveEmailLocale(settings) : body?.locale;
    if (!isEmailLocale(locale)) return ApiResponseBuilder.badRequest(`Not a language this site can send email in. Choose one of: ${emailLocaleChoices().join(', ')}.`);

    const edit = { subject: String(body?.subject ?? ''), body: String(body?.body ?? '') };
    const problem = templateProblem(def, edit);
    // The refusal names the thing to fix. "Invalid template" is a message an
    // operator can only respond to by giving up.
    if (problem) return ApiResponseBuilder.badRequest(problem);

    const value = {
      subject: edit.subject.trim(),
      // A subject-only template stores no body, so a later change to the
      // built-in document reaches the operator instead of being shadowed by a
      // copy they never meant to keep.
      body: def.subjectOnly ? '' : edit.body.replace(/\r\n?/g, '\n'),
    };
    await LocalDB.updateSetting(emailTemplateKey(def.id, locale), value);
    if (locale === defaultEmailLocale()) await retireLegacy(def.id, settings);

    const after = await settingsMap();
    const stored = storedTemplateValue(def.id, locale, after);
    return ApiResponseBuilder.success(
      { id: def.id, locale, preview: await renderFor(def, locale, stored, sampleOrder(after), true, after) },
      `${def.label} saved`,
    );
  } catch (err) {
    console.error('Email template write error:', err);
    return ApiResponseBuilder.serverError('Could not save that email template');
  }
};

/** Clear the pre-language row, once its language has a row of its own (or has been reset). */
async function retireLegacy(id: string, settings: Record<string, unknown>): Promise<void> {
  const legacy = settings[emailTemplateKey(id)];
  if (legacy !== undefined && legacy !== null && legacy !== '') await LocalDB.updateSetting(emailTemplateKey(id), null);
}

export const DELETE: APIRoute = async ({ url, locals }) => {
  try {
    if (!isAdmin(locals)) return ApiResponseBuilder.forbidden('Only an admin can change email templates');
    await LocalDB.init();
    const params = new URL(url).searchParams;
    const def = getEmailTemplate(params.get('id') ?? '');
    if (!def) return ApiResponseBuilder.notFound('Email template');
    const settings = await settingsMap();
    const locale = params.get('locale') || resolveEmailLocale(settings);
    if (!isEmailLocale(locale)) return ApiResponseBuilder.badRequest(`Not a language this site can send email in. Choose one of: ${emailLocaleChoices().join(', ')}.`);
    // Cleared rather than rewritten with the default: storing a copy of the
    // built-in wording means a later improvement to it never reaches this
    // install.
    await LocalDB.updateSetting(emailTemplateKey(def.id, locale), null);
    if (locale === defaultEmailLocale()) await retireLegacy(def.id, settings);
    const builtin = builtinTemplate(def, locale);
    return ApiResponseBuilder.success(
      { id: def.id, locale, subject: builtin.subject, body: builtin.body },
      `${def.label} is back to the built-in wording`,
    );
  } catch (err) {
    console.error('Email template reset error:', err);
    return ApiResponseBuilder.serverError('Could not reset that email template');
  }
};
