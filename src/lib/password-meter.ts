/**
 * The password strength meter — browser side, shared by the profile form, the
 * Users screen, the policy screen's test box and the reset-password page.
 *
 * It renders whatever a `check` function returns, so each form chooses where
 * the answer comes from: the staff forms ask POST /api/users/password-check
 * (which knows the common-password list and the account's email); the reset
 * page, which has no session, runs the policy's pure rules locally from the
 * policy the server rendered into the page. Either way the SERVER is the
 * enforcement — the meter is guidance, and the save is checked again.
 *
 * Markup it expects inside `root` (see PasswordMeter.astro):
 *   [data-pw-bar] [data-pw-label] [data-pw-problems]
 *
 * Tailwind reads class names from source TEXT, so every colour is written out
 * in full below — a composed `bg-${c}-500` would not be in the stylesheet.
 * Width is set through the CSSOM, which the hash-based CSP allows (an inline
 * style attribute it would not).
 */
export interface MeterResult {
  problems: { code: string; message: string }[];
  strength: { score: number; label: string };
  /** The policy minimum, for the translated "too short" sentence. */
  min_length?: number;
}

/**
 * Translate through the admin catalogue (`window.t`, served by
 * /admin-i18n.js) when the page has it; otherwise — the public reset page —
 * keep the server's English sentence. Keys: admin.users.pw.* in src/locales.
 */
function tr(key: string, fallback: string, params?: Record<string, string | number>): string {
  const t = (globalThis as { t?: (k: string, p?: Record<string, string | number>) => string }).t;
  if (typeof t !== 'function') return fallback;
  const out = t(key, params);
  return out && out !== key ? out : fallback;
}

const BAR_CLASSES = ['bg-red-500', 'bg-orange-500', 'bg-yellow-500', 'bg-lime-500', 'bg-green-600'];
const LABEL_CLASSES = ['text-red-700', 'text-orange-700', 'text-yellow-700', 'text-lime-700', 'text-green-700'];

export function renderMeter(root: HTMLElement, result: MeterResult | null): void {
  const bar = root.querySelector<HTMLElement>('[data-pw-bar]');
  const label = root.querySelector<HTMLElement>('[data-pw-label]');
  const list = root.querySelector<HTMLElement>('[data-pw-problems]');
  if (!bar || !label || !list) return;
  bar.classList.remove(...BAR_CLASSES);
  label.classList.remove(...LABEL_CLASSES);
  list.replaceChildren();
  if (!result) {
    bar.style.width = '0%';
    label.textContent = '';
    return;
  }
  const score = Math.max(0, Math.min(4, result.strength.score));
  bar.style.width = `${Math.max(8, score * 25)}%`;
  bar.classList.add(BAR_CLASSES[score]);
  label.classList.add(LABEL_CLASSES[score]);
  label.textContent = result.problems.length
    ? tr('admin.users.pw.refused', 'Does not meet the password policy')
    : tr('admin.users.pw.strength', `Strength: ${result.strength.label}`, {
      label: tr(`admin.users.pw.score${score}`, result.strength.label),
    });
  for (const p of result.problems) {
    const li = document.createElement('li');
    li.textContent = tr(`admin.users.pw.problem.${p.code}`, p.message, { min: result.min_length ?? '' });
    list.append(li);
  }
}

/**
 * Wire an input to a meter. Debounced, and a slow answer for an older value
 * never overwrites the answer for the current one.
 */
export function attachPasswordMeter(
  input: HTMLInputElement,
  root: HTMLElement,
  check: (password: string) => Promise<MeterResult | null>,
  delayMs = 250,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const value = input.value;
    if (!value) {
      seq += 1;
      renderMeter(root, null);
      return;
    }
    timer = setTimeout(async () => {
      const mine = ++seq;
      const result = await check(value).catch(() => null);
      if (mine === seq) renderMeter(root, result);
    }, delayMs);
  });
}
