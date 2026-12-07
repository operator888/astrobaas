/**
 * Password policy — the rules, as pure functions.
 *
 * ## Who this governs
 *
 * STAFF accounts only (the `users` table: admin, editor, author, manager,
 * viewer). Shop customers have no storefront accounts in core, so there is no
 * customer password to govern; if they ever get one, it should ask this module.
 *
 * ## Where it is enforced
 *
 * At the moment a password is SET, on every path that sets one — see
 * `lib/password-change.ts` for the server glue and the list of callers. An
 * existing password keeps working when the policy is tightened: nobody is
 * forced to change at next sign-in (a deliberate boundary of the plan).
 *
 * ## The defaults, and why composition rules are off
 *
 * NIST SP 800-63B §5.1.1.2 asks verifiers for a minimum length, a blocklist of
 * known-bad passwords, and NOT to impose composition rules ("one uppercase,
 * one digit…") or periodic expiry: both push people toward `Password1!` and
 * `Summer2025!`, which every guessing tool tries first. So the defaults are
 * length 12 + the common-password list + no email in the password + no reuse
 * of the last five. The composition switches exist because some shops are
 * audited against checklists that ask for them; they default OFF.
 *
 * Expiry (min/max password age in the plan) is NOT built. The plan itself rules
 * out a forced change at next login, NIST advises against periodic change, and
 * an expiry that changes nothing is a setting that lies.
 *
 * ## Why this file is pure
 *
 * The admin forms' strength meter runs in the browser and imports this module,
 * so it must not import storage, `node:crypto`, or the common-password list
 * (only the server needs it; ≈8 KB today, ~1 MB for a 100k list). The list is
 * passed in as `isCommon`.
 */

/** The settings key the policy is stored under. Written only by its own route. */
export const PASSWORD_POLICY_SETTING = 'password_policy';

export interface PasswordPolicy {
  /** Characters (code points), not bytes. 8..128. */
  min_length: number;
  require_uppercase: boolean;
  require_lowercase: boolean;
  require_numbers: boolean;
  require_special: boolean;
  /** Refuse passwords on the bundled common-password list. */
  common_passwords_check: boolean;
  /** Refuse passwords that contain the account's email or its name part. */
  no_email_in_password: boolean;
  /**
   * How many of the account's most recent passwords — the CURRENT one included —
   * may not be chosen again. 0 turns reuse checking off. 0..24.
   */
  history_count: number;
}

export const DEFAULT_PASSWORD_POLICY: Readonly<PasswordPolicy> = Object.freeze({
  min_length: 12,
  require_uppercase: false,
  require_lowercase: false,
  require_numbers: false,
  require_special: false,
  common_passwords_check: true,
  no_email_in_password: true,
  history_count: 5,
});

export const PASSWORD_POLICY_LIMITS = Object.freeze({
  /** NIST's floor for a user-chosen secret. Below this the setting is refused. */
  min_length: { min: 8, max: 128 },
  history_count: { min: 0, max: 24 },
  /** What every route accepts as the longest password, whatever the policy. */
  max_password_length: 200,
});

const BOOLEAN_FIELDS = [
  'require_uppercase',
  'require_lowercase',
  'require_numbers',
  'require_special',
  'common_passwords_check',
  'no_email_in_password',
] as const;

const INTEGER_FIELDS = ['min_length', 'history_count'] as const;

/** Every field of the policy, derived from the two lists the validator reads. */
export const PASSWORD_POLICY_FIELDS: readonly (keyof PasswordPolicy)[] = [...INTEGER_FIELDS, ...BOOLEAN_FIELDS];

/**
 * Validate a PARTIAL policy update (PATCH semantics). Unknown keys are refused
 * rather than dropped: an operator who typo'd `min_lenght` must hear about it,
 * not see "saved" while the old value stays.
 */
export function validatePasswordPolicyPatch(
  input: unknown,
): { ok: true; value: Partial<PasswordPolicy> } | { ok: false; errors: string[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['must be an object'] };
  }
  const errors: string[] = [];
  const value: Partial<PasswordPolicy> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if ((INTEGER_FIELDS as readonly string[]).includes(key)) {
      const k = key as (typeof INTEGER_FIELDS)[number];
      const lim = PASSWORD_POLICY_LIMITS[k];
      if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        errors.push(`${key} must be a whole number`);
      } else if (raw < lim.min || raw > lim.max) {
        errors.push(`${key} must be between ${lim.min} and ${lim.max}`);
      } else {
        value[k] = raw;
      }
    } else if ((BOOLEAN_FIELDS as readonly string[]).includes(key)) {
      if (typeof raw !== 'boolean') errors.push(`${key} must be true or false`);
      else value[key as (typeof BOOLEAN_FIELDS)[number]] = raw;
    } else {
      errors.push(`unknown policy field "${key}"`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

/**
 * Read a stored policy, failing SAFE: a missing, partial or corrupted value
 * reads as the defaults for whatever is missing or wrong. A broken setting
 * must never turn enforcement off, and must never lock a shop out of setting
 * any password at all (every value is clamped to its limits).
 */
export function normalisePasswordPolicy(stored: unknown): PasswordPolicy {
  const out: PasswordPolicy = { ...DEFAULT_PASSWORD_POLICY };
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return out;
  const s = stored as Record<string, unknown>;
  for (const k of INTEGER_FIELDS) {
    const v = s[k];
    const lim = PASSWORD_POLICY_LIMITS[k];
    if (typeof v === 'number' && Number.isInteger(v) && v >= lim.min && v <= lim.max) out[k] = v;
  }
  for (const k of BOOLEAN_FIELDS) {
    if (typeof s[k] === 'boolean') out[k] = s[k] as boolean;
  }
  return out;
}

/* ------------------------------------------------------------ the check --- */

export type PasswordProblemCode =
  | 'too_short'
  | 'too_long'
  | 'missing_uppercase'
  | 'missing_lowercase'
  | 'missing_number'
  | 'missing_special'
  | 'too_common'
  | 'contains_email'
  | 'reused'
  | 'reuse_throttled';

export interface PasswordProblem {
  code: PasswordProblemCode;
  message: string;
}

/**
 * Who the password is for — what "contains the email" is checked against.
 * The plan's "username" rule maps to the email: staff have no separate
 * username, and the display name is free text (two staff called "Maria" would
 * refuse each other's passphrases), so the name is deliberately NOT checked.
 */
export interface PasswordContext {
  email?: string | null;
}

/** Code points, so an emoji or a Greek letter counts as one character. */
export const passwordLength = (pw: string): number => [...pw].length;

export function problemMessage(code: PasswordProblemCode, policy: PasswordPolicy): string {
  switch (code) {
    case 'too_short':
      return `Password too short: use at least ${policy.min_length} characters.`;
    case 'too_long':
      return `Password too long: use at most ${PASSWORD_POLICY_LIMITS.max_password_length} characters.`;
    case 'missing_uppercase':
      return 'Password needs at least one uppercase letter.';
    case 'missing_lowercase':
      return 'Password needs at least one lowercase letter.';
    case 'missing_number':
      return 'Password needs at least one number.';
    case 'missing_special':
      return 'Password needs at least one symbol (for example ! ? # or a space).';
    case 'too_common':
      return 'Too common: this password is on the list of passwords attackers try first.';
    case 'contains_email':
      return 'Password cannot contain email address or the name part of it.';
    case 'reused':
      return `Cannot reuse recent passwords: choose one you have not used for your last ${policy.history_count}.`;
    case 'reuse_throttled':
      return 'Too many attempts to reuse a recent password: wait 15 minutes, then choose a new password.';
    default: {
      // Fail closed on a code this switch does not know (recurring-bug #6).
      const never: never = code;
      return `Password refused (${String(never)}).`;
    }
  }
}

/**
 * The part of a password that is left after peeling digits and symbols off
 * both ends, lower-cased: `Summer2025!` → `summer`, `!!Dragon123` → `dragon`.
 * Appending a year or a `!` to a listed password is the first mutation every
 * cracking rule-set applies, so the stem is checked as well as the whole.
 */
export function passwordStem(pw: string): string {
  return pw.toLowerCase().replace(/^[^\p{L}]+/u, '').replace(/[^\p{L}]+$/u, '');
}

/**
 * Check a candidate password against the policy. Reuse is NOT checked here —
 * that needs the account's stored hashes, see `lib/password-change.ts`.
 *
 * Every rule runs on every call, with no early return, so the response time
 * does not say which rule failed first, and the operator sees every problem at
 * once rather than one per attempt.
 */
export function checkPasswordAgainstPolicy(
  password: string,
  policy: PasswordPolicy,
  context: PasswordContext = {},
  isCommon: (lowered: string) => boolean = () => false,
): PasswordProblem[] {
  const codes: PasswordProblemCode[] = [];
  const pw = typeof password === 'string' ? password : '';
  const len = passwordLength(pw);
  if (len < policy.min_length) codes.push('too_short');
  if (len > PASSWORD_POLICY_LIMITS.max_password_length) codes.push('too_long');
  if (policy.require_uppercase && !/\p{Lu}/u.test(pw)) codes.push('missing_uppercase');
  if (policy.require_lowercase && !/\p{Ll}/u.test(pw)) codes.push('missing_lowercase');
  if (policy.require_numbers && !/\p{Nd}/u.test(pw)) codes.push('missing_number');
  if (policy.require_special && !/[^\p{L}\p{Nd}]/u.test(pw)) codes.push('missing_special');

  const lowered = pw.toLowerCase();
  if (policy.common_passwords_check) {
    const stem = passwordStem(pw);
    // Only a SHORT decoration counts: `monkey` followed by twenty random digits
    // carries its strength in the digits, and refusing it would be wrong.
    const decoration = len - passwordLength(stem);
    const common = isCommon(lowered) || (stem.length >= 4 && decoration <= 6 && isCommon(stem));
    if (common) codes.push('too_common');
  }

  if (policy.no_email_in_password && containsEmail(lowered, context)) codes.push('contains_email');

  return codes.map((code) => ({ code, message: problemMessage(code, policy) }));
}

function containsEmail(lowered: string, context: PasswordContext): boolean {
  const email = (context.email ?? '').trim().toLowerCase();
  if (!email) return false;
  if (lowered.includes(email)) return true;
  const local = email.split('@')[0] ?? '';
  // A two-letter local part ("jo@…") would refuse every password containing
  // "jo"; four is where a match stops being a coincidence.
  return local.length >= 4 && lowered.includes(local);
}

/* ------------------------------------------------------------ the meter --- */

export interface PasswordStrength {
  /** 0 (refused) .. 4 (strong). */
  score: 0 | 1 | 2 | 3 | 4;
  label: 'Refused' | 'Weak' | 'Fair' | 'Good' | 'Strong';
}

/**
 * A rough strength estimate for the meter — guidance, never enforcement. Any
 * policy problem scores 0, so the meter can never say "strong" about a
 * password the server will refuse. Beyond that it is length plus variety:
 * length dominates, as it does in reality.
 */
export function estimatePasswordStrength(password: string, problems: readonly PasswordProblem[]): PasswordStrength {
  const labels = ['Refused', 'Weak', 'Fair', 'Good', 'Strong'] as const;
  if (problems.length > 0 || !password) return { score: 0, label: labels[0] };
  const len = passwordLength(password);
  const classes = [/\p{Lu}/u, /\p{Ll}/u, /\p{Nd}/u, /[^\p{L}\p{Nd}]/u].filter((rx) => rx.test(password)).length;
  const distinct = new Set(password).size;
  let score = len >= 20 ? 3 : len >= 16 ? 2 : 1;
  if (classes >= 3 || len >= 24) score += 1;
  // `aaaaaaaaaaaaaaaa` is long and not strong.
  if (distinct < Math.min(6, Math.ceil(len / 3))) score = 1;
  const s = Math.max(1, Math.min(4, score)) as 1 | 2 | 3 | 4;
  return { score: s, label: labels[s] };
}

/* -------------------------------------------------------------- history --- */

/** One remembered password. A hash and its salt, never the password. */
export interface PasswordHistoryEntry {
  hash: string;
  salt: string;
  set_at: string;
}

/**
 * The history to store once the account's password changes.
 *
 * `history_count` counts the CURRENT password, so the previous ones kept are
 * `history_count - 1`: with 5, after setting P6 the account remembers P6 (its
 * live hash) plus P5..P2, and P1 may be chosen again — "after five changes, an
 * old password can be reused".
 *
 * Builds a NEW array: on the lowdb driver the user object a read returns is
 * the live in-memory document, and pushing onto its array would change the
 * database without writing it (and before the change was allowed).
 */
export function nextPasswordHistory(
  previous: { password_hash?: string; password_salt?: string; password_changed_at?: string; created_at?: string; password_history?: unknown },
  policy: PasswordPolicy,
): PasswordHistoryEntry[] {
  const keep = Math.max(0, policy.history_count - 1);
  if (keep === 0) return [];
  const old = readPasswordHistory(previous.password_history);
  const entries: PasswordHistoryEntry[] = [];
  if (previous.password_hash && previous.password_salt) {
    entries.push({
      hash: previous.password_hash,
      salt: previous.password_salt,
      set_at: previous.password_changed_at ?? previous.created_at ?? new Date(0).toISOString(),
    });
  }
  return [...entries, ...old].slice(0, keep);
}

/** Read a stored history defensively — newest first, only well-formed entries. */
export function readPasswordHistory(raw: unknown): PasswordHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is PasswordHistoryEntry =>
      !!e && typeof e === 'object'
      && typeof (e as PasswordHistoryEntry).hash === 'string'
      && typeof (e as PasswordHistoryEntry).salt === 'string')
    .map((e) => ({ hash: e.hash, salt: e.salt, set_at: typeof e.set_at === 'string' ? e.set_at : '' }));
}

/**
 * Which stored hashes a new password must not match: the live one plus the
 * `history_count - 1` most recent previous ones.
 */
export function hashesToCompare(
  user: { password_hash?: string; password_salt?: string; password_history?: unknown },
  policy: PasswordPolicy,
): { hash: string; salt: string }[] {
  if (policy.history_count <= 0) return [];
  const out: { hash: string; salt: string }[] = [];
  if (user.password_hash && user.password_salt) out.push({ hash: user.password_hash, salt: user.password_salt });
  for (const e of readPasswordHistory(user.password_history).slice(0, policy.history_count - 1)) out.push(e);
  return out;
}

/**
 * Is `password` one of the remembered ones? EVERY entry is verified — no early
 * return on a match — so the time taken does not reveal which of the recent
 * passwords it was.
 */
export async function isRecentlyUsed(
  password: string,
  entries: readonly { hash: string; salt: string }[],
  verify: (password: string, hash: string, salt: string) => Promise<boolean>,
): Promise<boolean> {
  const results = await Promise.all(entries.map((e) => verify(password, e.hash, e.salt).catch(() => false)));
  return results.some(Boolean);
}
