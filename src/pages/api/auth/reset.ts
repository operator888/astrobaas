import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { validate } from '../../../lib/validate';
import { readResetTokenUid, verifyResetToken } from '../../../lib/auth';
import { checkNewPassword, passwordFields, passwordPolicyRefusal, auditPasswordRefusal } from '../../../lib/password-change';
import { recordAudit, AUDIT } from '../../../lib/audit';

// Public. Complete a password reset with a token from the email. On success the
// password is replaced and session_version is bumped (revoking every existing
// session for that user). The token is single-use: it's bound to the old salt,
// so it stops verifying the instant the password changes.
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    await LocalDB.init();
    const body = await request.json().catch(() => null);
    const result = validate<{ token: string; password: string }>(body, {
      token: { type: 'string', min: 1, max: 2000 },
      // Length is the password policy's call; this only bounds the payload.
      password: { type: 'string', min: 1, max: 200 },
    });
    if (!result.ok) return ApiResponseBuilder.validationError('Invalid payload', result.errors);

    const invalid = () => ApiResponseBuilder.badRequest('This reset link is invalid or has expired.');

    const uid = readResetTokenUid(result.value.token);
    if (!uid) return invalid();
    const user = await LocalDB.getUser(uid);
    if (!user || !verifyResetToken(result.value.token, user)) return invalid();

    // The password policy, reuse included: this is the account's owner
    // choosing (they hold the emailed link). Checked AFTER the token, so the
    // policy — and above all the reuse check — answers nobody without one.
    const { policy, problems } = await checkNewPassword({
      password: result.value.password,
      user,
      checkReuse: true,
    });
    if (problems.length > 0) {
      // The token stays valid after a refusal (the password did not change),
      // so a link holder may try again — reuse is only answered for an
      // otherwise-acceptable password, and only reuseCheckLimit() times per
      // window (lib/password-change.ts). Every refusal is in the audit log.
      auditPasswordRefusal({ actor: uid, target: user.email, ip: locals.ip, via: 'reset', problems });
      return passwordPolicyRefusal(problems);
    }

    const updated = await LocalDB.updateUser(uid, {
      ...(await passwordFields(user, result.value.password, policy)),
      // Revoke all outstanding sessions for this user.
      session_version: (user.session_version ?? 0) + 1,
    });
    if (!updated) return invalid();
    recordAudit(AUDIT.PASSWORD_RESET, { actor: uid, target: user.email, ip: locals.ip });

    return ApiResponseBuilder.success(null, 'Your password has been reset. You can now sign in.');
  } catch (err) {
    console.error('Password reset error:', err);
    return ApiResponseBuilder.serverError('Failed to reset password');
  }
};
