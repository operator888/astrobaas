import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { validate } from '../../../lib/validate';
import { checkNewPassword } from '../../../lib/password-change';
import { estimatePasswordStrength, PASSWORD_POLICY_LIMITS } from '../../../lib/password-policy';

/**
 * Live feedback for a password form: which policy rules a candidate breaks,
 * and a strength estimate for the meter. Changes nothing.
 *
 * ## Why this cannot be used as an oracle
 *
 *  - It needs a signed-in STAFF session (not under /api/auth/, so the
 *    middleware refuses anonymous callers and enforces CSRF), and it is
 *    counted against that person's staff rate-limit bucket.
 *  - It does NOT check reuse. "Is this one of your recent passwords?" is the
 *    only answer here that is about a secret; it is given only when a password
 *    is actually being set, by the account's owner (lib/password-change.ts).
 *    Everything this route can say — length, character classes, "contains
 *    your email", "on the common list" — is computable from public data.
 *  - Every rule runs on every call, so the time taken does not say which rule
 *    failed first.
 *
 * `user_id` lets an admin check a password against ANOTHER account's email
 * (the user-edit form); anyone else is checked against their own account.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    await LocalDB.init();
    const session = locals.user;
    if (!session) return ApiResponseBuilder.unauthorized();

    const raw = await request.json().catch(() => null);
    const result = validate<{ password: string; user_id?: string; email?: string }>(raw, {
      password: { type: 'string', min: 0, max: PASSWORD_POLICY_LIMITS.max_password_length + 1 },
      user_id: { type: 'string', min: 1, max: 100, optional: true },
      // For an account that does not exist yet (the admin's "Add user" form).
      email: { type: 'string', min: 0, max: 200, optional: true },
    });
    if (!result.ok) return ApiResponseBuilder.validationError('Invalid payload', result.errors);
    const { password, user_id, email } = result.value;

    let context: { email?: string } = {};
    if (session.role === 'admin' && email !== undefined && !user_id) {
      context = { email };
    } else {
      const targetId = session.role === 'admin' && user_id ? user_id : session.id;
      const target = await LocalDB.getUser(targetId);
      if (!target && targetId !== session.id) return ApiResponseBuilder.notFound('User');
      context = { email: target?.email };
    }

    const { policy, problems } = await checkNewPassword({ password, ...context, checkReuse: false });
    return ApiResponseBuilder.success({
      ok: problems.length === 0,
      problems,
      strength: estimatePasswordStrength(password, problems),
      min_length: policy.min_length,
      note: 'Reuse of a recent password is checked when the password is saved.',
    });
  } catch (err) {
    console.error('Password check error:', err);
    return ApiResponseBuilder.serverError('Failed to check the password');
  }
};
