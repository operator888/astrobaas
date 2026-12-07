/**
 * The password policy for the offline scripts (`npm run setup`,
 * `npm run reset-password`): the same rules and the same common-password list
 * the server enforces, in one entry point the scripts compile and import. No
 * storage here — the scripts read db.json themselves.
 */
export * from './password-policy';
export { isCommonPassword } from './common-passwords';
