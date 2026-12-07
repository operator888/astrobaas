/**
 * Setting a staff password, with the policy enforced — the ONE place every
 * route that sets a password asks.
 *
 * ## Every path that sets a password (call-site sweep, 2026-10-13)
 *
 *  - POST /api/users/create      — an admin creates an account   (policy, no reuse: it has none)
 *  - POST /api/users/update      — own password (policy + reuse)
 *                                  another account's, by an admin (policy, NO reuse — see below)
 *  - POST /api/auth/reset        — the emailed reset link        (policy + reuse)
 *  - scripts/reset-password.mjs  — the shell recovery tool       (policy + reuse, same module)
 *  - scripts/setup.mjs           — first admin from the shell    (policy; reuse when it overwrites)
 *  - the bootstrap admin seed    — EXEMPT (lib/seed-data.ts says why; it warns instead)
 *
 * There is no invite flow in core (no invite route, no "set your password on
 * first login" screen) — accounts are created by an admin with a password,
 * which goes through the policy above. Backup restore copies stored HASHES; it
 * sets no password and is not a policy path.
 *
 * ## Why an admin setting SOMEONE ELSE'S password skips the reuse check
 *
 * "Cannot reuse recent passwords" answers a question about the account's
 * previous passwords. Asked by the account's owner that is fine. Asked by an
 * admin about another person, it is an oracle: try a guess, learn whether that
 * person used it recently — and people reuse passwords across sites. The
 * admin's new password still meets every other rule and still enters the
 * history, so the owner cannot then pick the old one back.
 */
import { LocalDB } from './localdb';
import { hashPassword, verifyPassword } from './auth';
import { isCommonPassword } from './common-passwords';
import { ApiResponseBuilder } from './api-response';
import { sharedRateLimitStore } from './rate-limit';
import { recordAudit, AUDIT } from './audit';
import {
  PASSWORD_POLICY_SETTING,
  checkPasswordAgainstPolicy,
  hashesToCompare,
  isRecentlyUsed,
  nextPasswordHistory,
  normalisePasswordPolicy,
  problemMessage,
  type PasswordPolicy,
  type PasswordProblem,
} from './password-policy';
import type { User } from '../core/models';

/** The stored policy, failing safe to the defaults (see normalisePasswordPolicy). */
export async function loadPasswordPolicy(): Promise<PasswordPolicy> {
  try {
    return normalisePasswordPolicy((await LocalDB.getSetting(PASSWORD_POLICY_SETTING))?.value);
  } catch {
    return normalisePasswordPolicy(null);
  }
}

export interface NewPasswordCheck {
  password: string;
  /** The account the password is for, when it exists already. */
  user?: Pick<User, 'id' | 'email' | 'password_hash' | 'password_salt' | 'password_history'> | null;
  /** For a new account: the email it will have. */
  email?: string;
  /** Compare against the account's recent passwords. */
  checkReuse: boolean;
  policy?: PasswordPolicy;
}

/** Every problem with a candidate password, reuse included when asked. */
export async function checkNewPassword(input: NewPasswordCheck): Promise<{ policy: PasswordPolicy; problems: PasswordProblem[] }> {
  const policy = input.policy ?? (await loadPasswordPolicy());
  const problems = checkPasswordAgainstPolicy(
    input.password,
    policy,
    { email: input.user?.email ?? input.email },
    isCommonPassword,
  );
  // REUSE IS ASKED ONLY OF A PASSWORD THAT PASSES EVERYTHING ELSE.
  //
  // A refused change writes nothing, so if reuse were checked alongside the
  // other rules, every refusal would be a free yes/no on "is this one of the
  // account's recent passwords?" — and most real old passwords are short
  // enough to fail the length rule anyway, so the guess costs the attacker
  // nothing. Checked last, the question is only answered for a password that
  // would otherwise have been SET.
  //
  // And it is budgeted: at most reuseCheckLimit() reuse CHECKS per account per
  // window (a session holder or a reset-link holder could otherwise ask in a
  // loop, and each check costs up to history_count PBKDF2 derivations). The
  // slot is CLAIMED BEFORE the hashes are compared: counting only after the
  // answer let N parallel requests all read the same count, all compare, and
  // all get an answer. Over budget, the answer is "try later" — never "reused"
  // or "not reused" — and the change is refused, since it cannot be checked.
  //
  // Fails OPEN on a store error, like every rate-limit counter here (see
  // lib/rate-limit.ts: a limiter outage must not lock people out). The other
  // policy rules still apply; only the budget is lost while the store is down.
  if (input.checkReuse && input.user && problems.length === 0) {
    const claim = await Promise.resolve(
      sharedRateLimitStore().consume(`pwreuse:${input.user.id}`, REUSE_REFUSAL_WINDOW_MS, reuseCheckLimit()),
    ).catch(() => null);
    if (claim && !claim.allowed) {
      problems.push({ code: 'reuse_throttled', message: problemMessage('reuse_throttled', policy) });
    } else {
      const reused = await isRecentlyUsed(input.password, hashesToCompare(input.user, policy), verifyPassword);
      if (reused) problems.push({ code: 'reused', message: problemMessage('reused', policy) });
    }
  }
  return { policy, problems };
}

/**
 * Reuse checks per account per window, across every path that checks reuse
 * (own change, reset link). A person changing their own password needs one or
 * two; ten leaves room for typos. `PASSWORD_REUSE_CHECK_LIMIT` overrides it
 * (read per call, so a test or an operator can change it without a restart).
 */
export const REUSE_CHECK_LIMIT_DEFAULT = 10;
export const REUSE_REFUSAL_WINDOW_MS = 15 * 60 * 1000;
export function reuseCheckLimit(): number {
  const n = Number(process.env.PASSWORD_REUSE_CHECK_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : REUSE_CHECK_LIMIT_DEFAULT;
}

/**
 * Record a refused password (never the password): which path, whose account,
 * and the problem CODES. A run of `reused` refusals is what a probe of
 * someone's password history looks like, so it has to be visible.
 */
export function auditPasswordRefusal(details: {
  actor: string;
  target?: string;
  ip?: string;
  via: 'create' | 'self' | 'admin' | 'reset' | 'switched';
  problems: readonly PasswordProblem[];
}): void {
  recordAudit(AUDIT.PASSWORD_REFUSED, {
    actor: details.actor,
    target: details.target,
    ip: details.ip,
    metadata: { via: details.via, problems: details.problems.map((p) => p.code) },
  });
}

/**
 * The fields to write for a new password: hash, salt, when, and the history
 * with the outgoing hash pushed on. For a new account pass `null`.
 */
export async function passwordFields(
  previous: Pick<User, 'password_hash' | 'password_salt' | 'password_history' | 'password_changed_at' | 'created_at'> | null,
  password: string,
  policy: PasswordPolicy,
): Promise<Pick<User, 'password_hash' | 'password_salt' | 'password_history' | 'password_changed_at'>> {
  const { hash, salt } = await hashPassword(password);
  return {
    password_hash: hash,
    password_salt: salt,
    password_changed_at: new Date().toISOString(),
    password_history: previous ? nextPasswordHistory(previous, policy) : [],
  };
}

/**
 * The refusal every route sends. 422 (VALIDATION_ERROR, like every other
 * invalid field) with a sentence naming every problem, and
 * the list under `error.details.problems` for a form to render.
 */
export function passwordPolicyRefusal(problems: readonly PasswordProblem[]): Response {
  return ApiResponseBuilder.validationError(
    problems.map((p) => p.message).join(' '),
    { password: problems.map((p) => p.message).join(' '), problems },
  );
}
