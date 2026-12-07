import type { APIRoute } from 'astro';
import crypto from 'node:crypto';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { storedTemplateValue } from '../../../lib/email-templates';
import { settingsMap, readDraft, previewOrder, renderFor } from '../../../lib/email-template-admin';
import { emailStrings } from '../../../lib/commerce/email-strings';
import { isSendableAddress, envelopeAddress, headerSafe } from '../../../lib/email-mime';

export const prerender = false;

/** Test sends one admin may make per hour. Enough to iterate on wording; not a mailer. */
export const TEST_SENDS_PER_HOUR = 10;

/**
 * POST /api/email-templates/test
 *   { id, locale?, subject?, body?, order_number?, to? }
 *
 * Render exactly what the preview renders and SEND it, through `deliverEmail`
 * — the same transport, the same Reply-To rules and the same email log as a
 * real message — to `to`, or to the signed-in admin's own address. The
 * subject is prefixed "[Test]" in the email's language, so a test is never
 * mistaken for an order.
 *
 * Admin only, and rate-limited per admin (TEST_SENDS_PER_HOUR): the address is
 * free-form, and an endpoint that sends the shop's own email to any address is
 * one to keep slow.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const user = locals.user;
    if (user?.role !== 'admin') return ApiResponseBuilder.forbidden('Only an admin can send a test email');
    await LocalDB.init();
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const settings = await settingsMap();

    let to = typeof body?.to === 'string' ? body.to.trim() : '';
    if (!to) to = String(((await LocalDB.getUser(user.id)) as { email?: string } | null)?.email ?? '').trim();
    // ONE bare address. CR/LF is checked separately because `to` is a header,
    // and the address must be exactly what `envelopeAddress` reduces it to: a
    // display-name form like `a@x.com, b@y.com <me@z.com>` passes
    // `isSendableAddress` (which looks inside the angle brackets) and would
    // reach two inboxes on a transport that writes `to` as given.
    if (!to || /[\r\n]/.test(to) || to.length > 254 || !isSendableAddress(to) || envelopeAddress(to) !== to) {
      return ApiResponseBuilder.badRequest('Enter one email address to send the test to.');
    }

    const draft = readDraft(body, settings, (id, l) => storedTemplateValue(id, l, settings));
    if (!draft.ok) return ApiResponseBuilder.error(draft.status, draft.message);
    const target = await previewOrder(body?.order_number, settings);
    if (!target.ok) return ApiResponseBuilder.error(target.status, target.message);

    // Spent only once the request is otherwise valid: a typo in the address
    // should not cost the operator one of their ten.
    const { sharedRateLimitStore } = await import('../../../lib/rate-limit');
    const key = crypto.createHash('sha256').update(`email-test|${user.id}`).digest('hex').slice(0, 32);
    const budget = await sharedRateLimitStore().consume(`email-template-test:${key}`, 3_600_000, TEST_SENDS_PER_HOUR);
    if (!budget.allowed) {
      return ApiResponseBuilder.error(429, `That is ${TEST_SENDS_PER_HOUR} test emails this hour. Try again later.`);
    }

    const preview = await renderFor(draft.def, draft.locale, draft.template, target.order, target.sample, settings);
    if (!preview) return ApiResponseBuilder.notFound('Email template');

    const { deliverEmail } = await import('../../../lib/email');
    try {
      await deliverEmail({
        to,
        subject: headerSafe(`${emailStrings(draft.locale).testPrefix} ${preview.subject}`),
        text: preview.text,
        ...(preview.html ? { html: preview.html } : {}),
      });
    } catch (err) {
      console.error('Email template test send failed:', err instanceof Error ? err.message : err);
      return ApiResponseBuilder.error(503, 'The test email could not be sent. Check the mail configuration (npm run mail:test shows what the server says).');
    }
    return ApiResponseBuilder.success({ id: draft.def.id, locale: draft.locale, to, sent: true }, 'Test email sent');
  } catch (err) {
    console.error('Email template test error:', err);
    return ApiResponseBuilder.serverError('Could not send the test email');
  }
};
