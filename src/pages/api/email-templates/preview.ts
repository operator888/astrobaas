import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { storedTemplateValue } from '../../../lib/email-templates';
import { settingsMap, readDraft, previewOrder, renderFor } from '../../../lib/email-template-admin';

export const prerender = false;

/**
 * POST /api/email-templates/preview
 *   { id, locale?, subject?, body?, order_number? }
 *
 * Render a template — the unsaved draft when `subject`/`body` are sent, the
 * stored one otherwise — against the sample order or a real one, by number.
 * Returns the subject, the plain-text part and the full HTML document.
 *
 * Admin only, like the editor. A draft that would be refused on save is
 * refused here with the same message: the preview never shows wording that
 * could not be sent.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    if (locals.user?.role !== 'admin') return ApiResponseBuilder.forbidden('Only an admin can preview email templates');
    await LocalDB.init();
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const settings = await settingsMap();
    const draft = readDraft(body, settings, (id, l) => storedTemplateValue(id, l, settings));
    if (!draft.ok) return ApiResponseBuilder.error(draft.status, draft.message);
    const target = await previewOrder(body?.order_number, settings);
    if (!target.ok) return ApiResponseBuilder.error(target.status, target.message);
    const preview = await renderFor(draft.def, draft.locale, draft.template, target.order, target.sample, settings);
    if (!preview) return ApiResponseBuilder.notFound('Email template');
    return ApiResponseBuilder.success({ id: draft.def.id, locale: draft.locale, preview }, 'Preview');
  } catch (err) {
    console.error('Email template preview error:', err);
    return ApiResponseBuilder.serverError('Could not render that preview');
  }
};
