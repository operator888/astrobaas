/**
 * The password policy, for the offline account scripts.
 *
 * `setup.mjs` and `reset-password.mjs` set passwords too, so they must apply
 * the SAME policy the server does — a shell path that accepted `admin123`
 * would be the weaker sibling every audit of this codebase has found
 * (recurring-bug-patterns #3 and #10). They do it by compiling the real module,
 * src/lib/password-policy-node.ts, rather than restating the rules.
 *
 * The project is looked for in the CURRENT directory first (an installed
 * `astrobaas setup` runs from the package, inside somebody's project), then in
 * the checkout this script lives in. esbuild is resolved from that project's
 * own node_modules (it arrives with astro).
 *
 * If the policy cannot be loaded the scripts REFUSE: there is no hand-written
 * fallback, because a fallback is exactly the weaker second copy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ENTRY = path.join('src', 'lib', 'password-policy-node.ts');
const here = path.dirname(fileURLToPath(import.meta.url));

function findProject() {
  for (const dir of [process.cwd(), path.join(here, '..', '..')]) {
    if (fs.existsSync(path.join(dir, ENTRY)) && fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

/**
 * Load the policy rules plus the stored policy from a db.json document.
 * Throws with a sentence an operator can act on when it cannot.
 */
export async function loadCliPasswordPolicy(db) {
  const project = findProject();
  if (!project) {
    throw new Error(
      `cannot find ${ENTRY} — run this from inside an AstroBaaS project, so the password policy can be applied.`,
    );
  }
  let build;
  try {
    ({ build } = createRequire(path.join(project, 'package.json'))('esbuild'));
  } catch {
    throw new Error(`cannot load esbuild from ${project}/node_modules — run \`npm install\` first.`);
  }
  const out = path.join(os.tmpdir(), `astrobaas-pwpolicy-${process.pid}-${Date.now()}.mjs`);
  await build({
    entryPoints: [path.join(project, ENTRY)],
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
  });
  let M;
  try {
    M = await import(pathToFileURL(out).href);
  } finally {
    fs.rmSync(out, { force: true });
  }
  const stored = (Array.isArray(db?.settings) ? db.settings : [])
    .find((s) => s && s.key === M.PASSWORD_POLICY_SETTING)?.value;
  const policy = M.normalisePasswordPolicy(stored);
  return {
    M,
    policy,
    /** Every rule except reuse, exactly as the server runs them. */
    check: (password, context) => M.checkPasswordAgainstPolicy(password, policy, context, M.isCommonPassword),
  };
}
