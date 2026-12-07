import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { recordAudit, AUDIT } from '../../../lib/audit';
import { loadPasswordPolicy } from '../../../lib/password-change';
import { commonPasswordListInfo } from '../../../lib/common-passwords';
import {
  DEFAULT_PASSWORD_POLICY,
  PASSWORD_POLICY_FIELDS,
  PASSWORD_POLICY_LIMITS,
  PASSWORD_POLICY_SETTING,
  validatePasswordPolicyPatch,
} from '../../../lib/password-policy';

/**
 * The staff password policy (Users → Password policy). Admin only, both ways:
 * reading it is harmless, but the screen it serves is admin-only and a
 * "who may see the rules" split would be a second rule to keep in sync.
 *
 * The ONLY writer of the `password_policy` setting — the generic settings
 * route refuses the key (lib/settings-validate.ts) — so every change is
 * validated here and lands in the audit log with its before and after.
 */
function body(policy: Awaited<ReturnType<typeof loadPasswordPolicy>>) {
  return {
    policy,
    defaults: DEFAULT_PASSWORD_POLICY,
    limits: PASSWORD_POLICY_LIMITS,
    common_list: { entries: commonPasswordListInfo().entries },
  };
}

export const GET: APIRoute = async ({ locals }) => {
  try {
    await LocalDB.init();
    if (!locals.user || locals.user.role !== 'admin') return ApiResponseBuilder.forbidden('Admin only');
    return ApiResponseBuilder.success(body(await loadPasswordPolicy()));
  } catch (err) {
    console.error('Password policy read error:', err);
    return ApiResponseBuilder.serverError('Failed to read the password policy');
  }
};

/** Partial update: send only the fields that change. Unknown fields are refused. */
export const PATCH: APIRoute = async ({ request, locals }) => {
  try {
    await LocalDB.init();
    const session = locals.user;
    if (!session || session.role !== 'admin') return ApiResponseBuilder.forbidden('Admin only');

    const input = await request.json().catch(() => null);
    const v = validatePasswordPolicyPatch(input);
    if (!v.ok) return ApiResponseBuilder.validationError(`Invalid password policy: ${v.errors.join('; ')}`, { errors: v.errors });

    const before = await loadPasswordPolicy();
    const after = { ...before, ...v.value };
    const changed = PASSWORD_POLICY_FIELDS.filter((k) => before[k] !== after[k]);
    if (changed.length > 0) {
      // Stored whole, so the stored value is always a complete policy.
      await LocalDB.updateSetting(PASSWORD_POLICY_SETTING, after);
      recordAudit(AUDIT.PASSWORD_POLICY_UPDATE, {
        actor: session.id,
        ip: locals.ip,
        metadata: {
          changed,
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: Object.fromEntries(changed.map((k) => [k, after[k]])),
        },
      });
    }
    return ApiResponseBuilder.success(
      body(after),
      changed.length ? 'Password policy updated. It applies to passwords set from now on.' : 'Nothing changed.',
    );
  } catch (err) {
    console.error('Password policy update error:', err);
    return ApiResponseBuilder.serverError('Failed to update the password policy');
  }
};
