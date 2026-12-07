/**
 * The server side of the email-template editor, shared by its three routes
 * (`/api/email-templates`, `/preview`, `/test`).
 *
 * Read once per request: the settings map, the email language, the site
 * address, and the order a preview is rendered against. Every route renders
 * through `renderPreview`, which calls the real builders, so what the editor
 * shows, what a test send delivers and what a customer receives are the same
 * bytes.
 */
import { LocalDB } from './localdb';
import type { Order } from '../core/models';
import {
  getEmailTemplate, templateProblem, type EmailTemplateDef, type EmailTemplateOverride,
} from './email-templates';
import { resolveEmailLocale, isEmailLocale } from './email-locale';
import { renderPreview, sampleOrder, type PreviewResult } from './email-preview';

/** The settings table as a map. */
export async function settingsMap(): Promise<Record<string, unknown>> {
  const rows = await LocalDB.getSettings();
  const map: Record<string, unknown> = {};
  for (const r of rows as Array<{ key: string; value: unknown }>) map[r.key] = r.value;
  return map;
}

/** The public site address the links in a preview point at. */
export function previewSiteUrl(settings: Record<string, unknown>): string | undefined {
  const s = typeof settings.site_url === 'string' && settings.site_url.trim() ? settings.site_url.trim() : process.env.SITE_URL;
  return s || undefined;
}

/** Sample bank details, so the preview shows the payment block before a shop has configured its own. */
const SAMPLE_INSTRUCTIONS = 'Bank: Example Bank\nIBAN: GR00 0000 0000 0000 0000 0000 000\nBeneficiary: Example Shop';

/** Payment instructions for an order's method, in the email language. */
export async function previewInstructions(order: Order, settings: Record<string, unknown>, locale: string, isSample: boolean): Promise<string | undefined> {
  try {
    const { manualInstructions } = await import('./payments/registry');
    const own = manualInstructions(String(order.payment_method ?? ''), settings, locale);
    if (own) return own;
  } catch { /* the preview goes on without them */ }
  return isSample && order.payment_method === 'bank-transfer' ? SAMPLE_INSTRUCTIONS : undefined;
}

export type DraftResult =
  | { ok: true; def: EmailTemplateDef; locale: string; template: unknown }
  | { ok: false; status: number; message: string };

/**
 * Read `{ id, locale, subject?, body? }` from a request body.
 *
 * A subject or body present means "render this DRAFT", validated by the same
 * function the save and the renderer use — so a preview can never show
 * wording that would not be sent. Neither present means "the stored one".
 */
export function readDraft(
  body: Record<string, unknown> | null,
  settings: Record<string, unknown>,
  stored: (id: string, locale: string) => unknown,
): DraftResult {
  const def = getEmailTemplate(String(body?.id ?? ''));
  if (!def) return { ok: false, status: 404, message: 'No such email template' };
  const locale = body?.locale === undefined || body?.locale === '' ? resolveEmailLocale(settings) : body.locale;
  if (!isEmailLocale(locale)) return { ok: false, status: 400, message: 'That is not a language this site can send email in.' };
  if (body && (body.subject !== undefined || body.body !== undefined)) {
    const edit: EmailTemplateOverride = { subject: String(body.subject ?? ''), body: String(body.body ?? '') };
    const problem = templateProblem(def, edit);
    if (problem) return { ok: false, status: 400, message: problem };
    return { ok: true, def, locale, template: edit };
  }
  return { ok: true, def, locale, template: stored(def.id, locale) };
}

/** The order to render against: one by number, or the sample. */
export async function previewOrder(
  orderNumber: unknown,
  settings: Record<string, unknown>,
): Promise<{ ok: true; order: Order; sample: boolean } | { ok: false; status: number; message: string }> {
  const n = typeof orderNumber === 'string' ? orderNumber.trim() : '';
  if (!n) return { ok: true, order: sampleOrder(settings), sample: true };
  if (n.length > 64) return { ok: false, status: 400, message: 'That order number is too long.' };
  const order = await LocalDB.getOrderByNumber(n);
  if (!order) return { ok: false, status: 404, message: `There is no order ${n}.` };
  return { ok: true, order: order as Order, sample: false };
}

/** Render one template for the editor. */
export async function renderFor(
  def: EmailTemplateDef,
  locale: string,
  template: unknown,
  order: Order,
  sample: boolean,
  settings: Record<string, unknown>,
): Promise<PreviewResult | null> {
  return renderPreview(def.id, locale, template, order, {
    settings,
    siteUrl: previewSiteUrl(settings),
    instructions: await previewInstructions(order, settings, locale, sample),
  });
}
