import type { APIRoute } from 'astro';
import { LocalDB } from '../../../lib/localdb';
import { ApiResponseBuilder } from '../../../lib/api-response';
import { validate } from '../../../lib/validate';
import { toPublicUser } from '../../../lib/auth';
import { checkNewPassword, passwordFields, passwordPolicyRefusal, auditPasswordRefusal } from '../../../lib/password-change';
import { recordAudit, AUDIT } from '../../../lib/audit';
import { ROLES } from '../../../core/models';

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    await LocalDB.init();
    const session = locals.user;
    if (!session || session.role !== 'admin') return ApiResponseBuilder.forbidden('Admin only');

    const body = await request.json().catch(() => null);
    const result = validate<{
      name: string;
      email: string;
      role: 'admin' | 'editor' | 'author' | 'viewer';
      password: string;
      status?: 'active' | 'inactive';
    }>(body, {
      name: { type: 'string', min: 1, max: 100 },
      email: { type: 'string', min: 3, max: 200, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ },
      role: { type: 'enum', values: ROLES as unknown as string[] },
      // Length is the password POLICY's call (min 8..128, default 12), so the
      // refusal names the rule; this only bounds the payload.
      password: { type: 'string', min: 1, max: 200 },
      status: { type: 'enum', values: ['active', 'inactive'], optional: true },
    });
    if (!result.ok) return ApiResponseBuilder.validationError('Invalid user payload', result.errors);

    const exists = await LocalDB.getUserByEmail(result.value.email);
    if (exists) return ApiResponseBuilder.badRequest('Email already in use');

    // The password policy. A new account has no history to reuse from.
    const { policy, problems } = await checkNewPassword({
      password: result.value.password,
      email: result.value.email,
      checkReuse: false,
    });
    if (problems.length > 0) {
      auditPasswordRefusal({ actor: session.id, target: result.value.email, ip: locals.ip, via: 'create', problems });
      return passwordPolicyRefusal(problems);
    }

    const user = await LocalDB.createUser({
      name: result.value.name,
      email: result.value.email,
      role: result.value.role,
      status: result.value.status ?? 'active',
      ...(await passwordFields(null, result.value.password, policy)),
      posts_count: 0,
    });
    recordAudit(AUDIT.PASSWORD_CHANGE, {
      actor: session.id,
      target: user.id,
      ip: locals.ip,
      metadata: { via: 'create' },
    });
    // The shared sanitiser: a hand-rolled strip here would miss the next
    // secret field added to User (it would have missed password_history).
    return ApiResponseBuilder.created(toPublicUser(user), 'User created successfully');
  } catch (err) {
    console.error('User create error:', err);
    return ApiResponseBuilder.serverError('Failed to create user');
  }
};
