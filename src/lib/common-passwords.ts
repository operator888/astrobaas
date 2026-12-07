/**
 * The common-password lookup — server only.
 *
 * The list is one string in `data/common-passwords.ts`. It is split into a Set
 * the FIRST time a password is checked, never at import, so a process that
 * never sets a password never pays for it. The Set is then kept for the life
 * of the process: a lookup is O(1) and takes the same time for a listed and an
 * unlisted password, give or take hashing the string, so the check adds no
 * useful timing signal.
 *
 * Memory: roughly 100 bytes per entry in V8 (string + Set slot), so ~0.1 MB for
 * the interim 785-entry list (≈8 KB of source; see THIRD-PARTY-NOTICES.md for
 * where it comes from) and ~10 MB for a 100k list. That is why it is lazy and why
 * the generator caps at 100k by default — the plan's risk "plaintext list in
 * memory causes memory exhaustion" is a sizing decision, made here.
 */
import { COMMON_PASSWORDS_TEXT, COMMON_PASSWORDS_SOURCE } from './data/common-passwords';

let commonSet: Set<string> | null = null;

function load(): Set<string> {
  if (!commonSet) commonSet = new Set(COMMON_PASSWORDS_TEXT.split('\n').filter(Boolean));
  return commonSet;
}

/** Is this (already lower-cased) password on the list? */
export function isCommonPassword(lowered: string): boolean {
  return load().has(lowered);
}

export function commonPasswordListInfo(): { entries: number; source: string; loaded: boolean } {
  const loaded = commonSet !== null;
  return { entries: load().size, source: COMMON_PASSWORDS_SOURCE, loaded };
}

/** For tests: has the list been materialised yet? (It must not be at import.) */
export function commonPasswordsLoaded(): boolean {
  return commonSet !== null;
}
