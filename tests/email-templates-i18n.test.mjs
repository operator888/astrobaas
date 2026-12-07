#!/usr/bin/env node
/**
 * Editable email bodies, per language (lib/email-templates.ts,
 * lib/email-locale.ts, lib/commerce/email-strings.ts) — and the owner's
 * new-order notice, shipped, downloads and needs-refund emails that share
 * the path.
 *
 * The confirmation's own wording is tested in tests/order-confirmation.test.mjs;
 * this file is the template mechanism: grammar, validation on save and at
 * render, the per-language fallback order, the email-language setting, and
 * the safety rules (escaping, header injection, never throwing).
 *
 * Run with:  node tests/email-templates-i18n.test.mjs
 */
import { loadTogether } from './lib/load.mjs';

// One bundle, so the modules that reach LocalDB (download-entitlements,
// late-payment, settings-visibility via staging) share one copy of it.
const [T, L, SN, SH, LP, SV, VIS, STR, D] = await loadTogether([
  'src/lib/email-templates.ts',
  'src/lib/email-locale.ts',
  'src/lib/commerce/sale-notify.ts',
  'src/lib/commerce/shipped-notice.ts',
  'src/lib/payments/late-payment.ts',
  'src/lib/settings-validate.ts',
  'src/lib/settings-visibility.ts',
  'src/lib/commerce/email-strings.ts',
  'src/lib/commerce/download-entitlements.ts',
], 'email-i18n');

let pass = 0;
let fail = 0;
const check = (n, c) => { if (c) pass++; else { fail++; console.error(`✗ ${n}`); } };
const plain = (s) => String(s ?? '').replace(/[  ]/g, ' ');
const quiet = { warn: () => {} };
const envEn = {};
const envEl = { SITE_LOCALES: 'el,en' };

/* ---- every built-in default, in every language, passes its own rules ---- */
for (const def of T.EMAIL_TEMPLATES) {
  for (const locale of ['en', 'el', 'de']) {
    const b = T.builtinTemplate(def, locale);
    const problem = T.templateProblem(def, { subject: b.subject, body: b.body });
    check(`${def.id}/${locale}: the built-in wording is valid by its own rules${problem ? ` — ${problem}` : ''}`, problem === null);
  }
}
check('every commerce template ships Greek and German', ['order_confirmation', 'sale_notify', 'order_shipped', 'downloads_ready', 'stock_back', 'order_recovery']
  .every((id) => ['el', 'de'].every((l) => T.builtinLocales(T.getEmailTemplate(id)).includes(l))));
check('the string tables have the same keys in every language',
  ['el', 'de'].every((l) => JSON.stringify(Object.keys(STR.EMAIL_STRINGS[l]).sort()) === JSON.stringify(Object.keys(STR.EMAIL_STRINGS.en).sort())));

/* ---- REQUIRED placeholders: refused on save ---- */
{
  const conf = T.getEmailTemplate('order_confirmation');
  for (const req of ['order_number', 'order_lines', 'order_totals', 'payment_instructions']) {
    const body = T.builtinTemplate(conf, 'el').body.replace(new RegExp(`\\{\\{${req}\\}\\}`, 'g'), '');
    const problem = T.templateProblem(conf, { subject: 'Θέμα', body });
    check(`a confirmation body without {{${req}}} is refused on save, naming it`, typeof problem === 'string' && problem.includes(`{{${req}}}`));
  }
  const notice = T.getEmailTemplate('sale_notify');
  const noWarning = T.builtinTemplate(notice, 'el').body.replace('{{payment_warning}}', '');
  check('an owner notice without {{payment_warning}} is refused — it is what stops an unpaid order being shipped',
    /payment_warning/.test(T.templateProblem(notice, { subject: 'x', body: noWarning }) ?? ''));
  check('a block in the SUBJECT is refused', /order_lines/.test(T.templateProblem(conf, {
    subject: 'Your {{order_lines}}', body: T.builtinTemplate(conf, 'en').body }) ?? ''));
  check('an unknown placeholder is refused with the list of real ones', /customer_iban/.test(T.templateProblem(conf, {
    subject: 'x', body: `${T.builtinTemplate(conf, 'en').body}\n{{customer_iban}}` }) ?? ''));
  check('a confirmation with an EMPTY body keeps its built-in body (subject-only edits survive the upgrade)',
    T.templateProblem(conf, { subject: 'Only my subject {{order_number}}', body: '' }) === null);
  const r = T.renderEmailTemplate('order_confirmation', { order_number: 'A-1', order_lines: 'LINES' },
    { subject: 'Only my subject {{order_number}}', body: '' }, { locale: 'el' });
  check('...and renders with that subject and the built-in GREEK body', r.subject === 'Only my subject A-1' && r.text.includes('Σας ευχαριστούμε') && r.text.includes('LINES'));
}

/* ---- REQUIRED placeholders: a stored template that fails falls back at render ---- */
{
  const warnings = [];
  const broken = { subject: 'Hi', body: 'Thanks for order {{order_number}}.' };
  const r = T.renderEmailTemplate('order_confirmation', { order_number: 'A-7', order_lines: '  1 × Lamp', order_totals: 'Total: 9' },
    broken, { locale: 'el', warn: (w) => warnings.push(w) });
  check('render-time fallback: the stored body is NOT used', !r.text.includes('Thanks for order'));
  check('...the built-in body for the email language is', r.text.includes('Σας ευχαριστούμε') && r.text.includes('1 × Lamp') && r.text.includes('Total: 9'));
  check('...it is not reported as customised, and says why', r.customised === false && /order_lines/.test(r.fallbackReason ?? ''));
  check('...and a warning is logged', warnings.length === 1 && /order_confirmation/.test(warnings[0]));
}

/* ---- the fallback ORDER: stored(locale) → built-in(locale) → built-in English ---- */
{
  const stored = { subject: 'Δικό μας {{order_number}}', body: '{{order_number}}\n{{order_lines}}\n{{order_totals}}\n{{payment_instructions}}' };
  const p = { order_number: 'N1' };
  check('1. the stored template for the email language wins', T.renderEmailTemplate('order_confirmation', p, stored, { locale: 'el' }).subject === 'Δικό μας N1');
  const builtinEl = T.renderEmailTemplate('order_confirmation', p, undefined, { locale: 'el' });
  check('2. no stored one: the built-in for that language', builtinEl.subject.includes('παραγγελία N1') && builtinEl.locale === 'el');
  const fr = T.renderEmailTemplate('order_confirmation', p, undefined, { locale: 'fr' });
  check('3. no built-in in that language: the built-in English', fr.subject.includes('order N1') && fr.locale === 'en');
  const region = T.renderEmailTemplate('order_confirmation', p, undefined, { locale: 'el-GR' });
  check('a region tag (el-GR) uses the Greek built-in, not English', region.subject.includes('παραγγελία N1') && region.locale === 'el'
    && STR.emailStrings('el-GR').total === 'Σύνολο' && STR.emailStrings('de-AT').total === 'Gesamtsumme');
  const notice = T.renderEmailTemplate('submission_notice', { what: 'contact message' }, undefined, { locale: 'el' });
  check('...per template: the form notice has English only, so Greek falls back to it', notice.subject === 'New contact message on your site');

  const settings = {
    'email_template_order_confirmation.el': { subject: 'EL row', body: '' },
    email_template_order_confirmation: { subject: 'LEGACY row', body: '' },
  };
  check('storage: the per-language row is read for its language',
    T.storedTemplateValue('order_confirmation', 'el', settings, envEn)?.subject === 'EL row');
  check('storage: the pre-language row is read for the DEFAULT email language',
    T.storedTemplateValue('order_confirmation', 'en', settings, envEn)?.subject === 'LEGACY row');
  check('storage: ...and NOT for another language',
    T.storedTemplateValue('order_confirmation', 'de', settings, envEn) === undefined);
  check('storage: with a Greek default site, the pre-language row belongs to Greek',
    T.storedTemplateValue('order_confirmation', 'en', { email_template_order_confirmation: { subject: 'L', body: '' } }, envEl) === undefined
    && T.storedTemplateValue('order_confirmation', 'el', { email_template_order_confirmation: { subject: 'L', body: '' } }, envEl)?.subject === 'L');
  check('storage: a cleared (null) per-language row reads as none', T.storedTemplateValue('order_confirmation', 'el', { 'email_template_order_confirmation.el': null }, envEn) === undefined);
  check('storage keys', T.emailTemplateKey('sale_notify', 'el') === 'email_template_sale_notify.el' && T.emailTemplateKey('sale_notify') === 'email_template_sale_notify');

  const viaMap = T.renderTemplateFromSettings('password_reset', { reset_link: 'https://x/r' },
    { email_locale: 'el', 'email_template_password_reset.el': { subject: 'Νέος κωδικός', body: 'Εδώ: {{reset_link}}' } }, { env: envEn });
  check('renderTemplateFromSettings resolves the language and its row', viaMap.subject === 'Νέος κωδικός' && viaMap.text === 'Εδώ: https://x/r');

  const rows = { email_locale: 'de', 'email_template_magic_link.de': { subject: 'Ihr Link', body: 'Hier: {{sign_in_link}}' } };
  const viaStore = await T.renderStoredTemplate('magic_link', { sign_in_link: 'https://x/m' }, async (k) => (k in rows ? { value: rows[k] } : null), envEn);
  check('renderStoredTemplate (the request-path helper) reads email_locale and the per-language row', viaStore.subject === 'Ihr Link');
  const failing = await T.renderStoredTemplate('magic_link', { sign_in_link: 'https://x/m' }, async () => { throw new Error('db down'); }, envEn);
  check('...and a settings read that throws still yields the built-in email', failing && failing.text.includes('https://x/m'));
}

/* ---- the email language ---- */
{
  check('unset: the site default language', L.resolveEmailLocale({}, envEl) === 'el');
  check('unset, single-language site: English', L.resolveEmailLocale({}, envEn) === 'en');
  check('set: it wins over the site default', L.resolveEmailLocale({ email_locale: 'de' }, envEl) === 'de');
  check('a stored value that is not a language reads as unset', L.resolveEmailLocale({ email_locale: 'xx-evil' }, envEn) === 'en'
    && L.resolveEmailLocale({ email_locale: 'el\r\nBcc: x' }, envEn) === 'en' && L.resolveEmailLocale({ email_locale: 42 }, envEn) === 'en');
  check('the choices: the bundled three plus the site locales', JSON.stringify(L.emailLocaleChoices({ SITE_LOCALES: 'fr,en' })) === JSON.stringify(['en', 'el', 'de', 'fr']));
  check('formatting: el → 25,00 €', plain(L.emailMoney(2500, 'EUR', 'el')) === '25,00 €');
  check('formatting: en stays €25.00', L.emailMoney(2500, 'EUR', 'en') === '€25.00');
  check('dates: el-GR in the shop timezone', L.emailDate('2026-11-27T23:30:00.000Z', 'el', { timeZone: 'Europe/Athens' }) === '28 Νοεμβρίου 2026');
  check('dates: junk comes back as itself, not "Invalid Date"', L.emailDate('not a date', 'el') === 'not a date' && L.emailDate(undefined, 'el') === '');
}

/* ---- settings: staff-only, validated, out of the public read ---- */
{
  check('email_locale is NOT a public setting', VIS.isPublicSetting('email_locale') === false);
  check('a template row is NOT a public setting', VIS.isPublicSetting('email_template_order_confirmation.el') === false
    && VIS.isPublicSetting('email_template_sale_notify') === false);
  check('email_locale: a known language is accepted', SV.validateSetting('email_locale', 'el') === null && SV.validateSetting('email_locale', '') === null);
  check('email_locale: anything else is refused, with the choices', /en, el, de/.test(SV.validateSetting('email_locale', 'klingon') ?? ''));
  check('a template written through the raw settings API is held to the same rules',
    /order_lines/.test(SV.validateSetting('email_template_order_confirmation.el', { subject: 'x', body: '{{order_number}}' }) ?? ''));
  check('...a line break in its subject is refused there too',
    /line break/.test(SV.validateSetting('email_template_password_reset.el', { subject: 'a\nBcc: b', body: '{{reset_link}}' }) ?? ''));
  check('...a language suffix that is not a language is refused',
    /language/.test(SV.validateSetting('email_template_password_reset.zz', { subject: 'a', body: '{{reset_link}}' }) ?? ''));
  check('...a valid one passes', SV.validateSetting('email_template_password_reset.el', { subject: 'a', body: '{{reset_link}}' }) === null);
}

/* ---- the template grammar: one body, two parts ---- */
{
  const def = T.getEmailTemplate('order_confirmation');
  const body = 'Intro {{customer_name}}\nsecond line\n\n{{order_lines}}\n\nBefore {{order_totals}} after\n\n{{downloads}}\n\n{{payment_instructions}}\n\n{{order_number}}';
  const r = T.renderEmailTemplate('order_confirmation', {
    customer_name: 'Ann & <Bob>', order_lines: 'L', order_totals: 'T', downloads: '', payment_instructions: '', order_number: 'N',
  }, { subject: 'S', body }, { locale: 'en', htmlBlocks: { order_lines: '<table id="lines"></table>', order_totals: '<table id="totals"></table>', downloads: '', payment_instructions: '' } });
  check('text: a line break inside a paragraph is kept', r.text.startsWith('Intro Ann & <Bob>\nsecond line'));
  check('text: an empty block leaves no double blank line', !/\n\n\n/.test(r.text));
  check('html: a paragraph is a <p>, its line break a <br>, its values escaped', r.html.includes('Intro Ann &amp; &lt;Bob&gt;<br>second line</p>'));
  check('html: a block replaces its placeholder with the code-rendered markup', r.html.includes('<table id="lines"></table>'));
  check('html: a block mid-paragraph splits it, never nests inside a <p>',
    /<p[^>]*>Before<\/p>\n<table id="totals"><\/table>\n<p[^>]*>after<\/p>/.test(r.html));
  check('html: an empty block leaves no empty paragraph', !/<p[^>]*>\s*<\/p>/.test(r.html));
  check('a text-only template has no HTML part', T.renderEmailTemplate('password_reset', { reset_link: 'x' }, undefined, { htmlBlocks: {} }).html === undefined);
  check('placeholders are case- and space-insensitive', T.renderEmailTemplate('password_reset', { reset_link: 'L' }, { subject: 's', body: 'Go {{ RESET_LINK }}' }).text === 'Go L');
}

/* ---- the owner's new-order notice, in Greek ---- */
{
  const order = (o = {}) => ({
    id: 'o1', number: '1042', total_cents: 8900, currency: 'EUR', email: 'buyer@example.com', name: 'Μαρία',
    payment_method: 'bank-transfer', payment_status: 'unpaid', created_at: '2026-11-27T09:00:00.000Z',
    items: [{ name: 'Σκελετός Α', qty: 1, total_cents: 6900 }, { name: 'Φακοί', qty: 2, total_cents: 2000 }], ...o,
  });
  const m = SN.buildSaleNotification(order(), { siteTitle: 'Example Shop', locale: 'el', adminUrl: 'https://shop.example.com/admin/orders?order=o1', ...quiet });
  check('owner (el): the subject leads with amount and state', plain(m.subject) === 'Example Shop: νέα παραγγελία 1042 — 89,00 € (ΑΝΕΞΟΦΛΗΤΗ)');
  check('owner (el): the not-paid warning, in text and HTML', m.text.includes('Επιβεβαιώστε την πληρωμή πριν την αποστείλετε.') && m.html.includes('Επιβεβαιώστε την πληρωμή'));
  check('owner (el): the items with el-GR amounts', plain(m.text).includes('2 × Φακοί — 20,00 €'));
  check('owner (el): the summary labels', m.text.includes('Σύνολο:') && m.text.includes('Πληρωμή:') && m.text.includes('Πελάτης:'));
  check('owner (el): the admin link', m.text.includes('https://shop.example.com/admin/orders?order=o1') && m.html.includes('Ανοίξτε την παραγγελία στη διαχείριση'));
  const paid = SN.buildSaleNotification(order({ payment_status: 'paid' }), { locale: 'el', ...quiet });
  check('owner (el): a paid order says ΕΞΟΦΛΗΜΕΝΗ and carries no warning', paid.subject.includes('ΕΞΟΦΛΗΜΕΝΗ') && !paid.text.includes('Επιβεβαιώστε'));
  check('owner: no "reply to this email" — it is staff mail', !m.text.includes('απαντήστε'));

  const edited = SN.buildSaleNotification(order(), {
    locale: 'el', ...quiet,
    template: { subject: 'Πώληση {{order_number}} ({{payment_state}})', body: '{{payment_warning}}\n\nΠαραγγελία {{order_number}}\n\n{{order_lines}}\n\n{{order_summary}}' },
  });
  check('owner: an edited notice — warning first, their wording', edited.subject === 'Πώληση 1042 (ΑΝΕΞΟΦΛΗΤΗ)' && edited.text.startsWith('Η παραγγελία δεν έχει σημειωθεί ως εξοφλημένη.'));
  const brokenEdit = SN.buildSaleNotification(order(), {
    locale: 'el', ...quiet, template: { subject: 'Πώληση', body: 'Παραγγελία {{order_number}}\n\n{{order_lines}}\n\n{{order_summary}}' },
  });
  check('owner: an edit that DROPPED the warning falls back — the warning still arrives', brokenEdit.text.includes('Επιβεβαιώστε την πληρωμή'));

  const nasty = SN.buildSaleNotification(order({ number: '10\r\nBcc: evil@example.com', name: '<script>x</script>', items: [{ name: '<img src=x onerror=1>', qty: 1 }] }), {
    siteTitle: 'Shop\nX-Header: bad', locale: 'el', ...quiet,
    template: { subject: '{{site_title}} {{customer_name}} {{order_number}}', body: '<b>{{order_number}}</b>\n\n{{order_summary}}\n\n{{order_lines}}\n\n{{payment_warning}}' },
  });
  check('owner: CRLF cannot reach the edited subject', !/[\r\n]/.test(nasty.subject));
  check('owner: the operator body and the order values are escaped in the HTML', !nasty.html.includes('<b>') && !nasty.html.includes('<script>') && !nasty.html.includes('<img src=x'));

  const sent = [];
  const r = await SN.notifyNewSale(order(), {
    readSettings: async () => ({ sale_notify_enabled: true, sale_notify_recipients: 'owner@example.com', email_locale: 'el', site_title: 'Example Shop' }),
    send: async (msg) => { sent.push(msg); },
  });
  check('notifyNewSale sends in the email language', r.sent === 1 && sent[0].subject.includes('νέα παραγγελία'));
  const r2 = await SN.notifyNewSale(order(), {
    readSettings: async () => ({ sale_notify_enabled: true, sale_notify_recipients: 'owner@example.com', email_locale: 'el', 'email_template_sale_notify.el': '{"subject":' }),
    send: async (msg) => { sent.push(msg); },
  });
  check('notifyNewSale with a corrupt stored template still sends the built-in one', r2.sent === 1);
}

/* ---- shipped, downloads, needs-refund ---- */
{
  const order = { id: 'o', number: 'N7', email: 'b@example.com', name: 'Μαρία', currency: 'EUR', tracking_number: 'TRK1', tracking_carrier: 'ΕΛΤΑ',
    tracking_url: 'https://tracking.example.com/TRK1', items: [{ qty: 1, name: 'Βιβλίο', total_cents: 1500 }] };
  const s = SH.buildShippedNotice(order, { siteTitle: 'Example Shop', locale: 'el', receiptLink: 'https://shop.example.com/receipt?token=t', ...quiet });
  check('shipped (el): Greek subject and lead', s.subject === 'Example Shop — η παραγγελία N7 έχει αποσταλεί' && s.text.includes('Η παραγγελία σας N7 έχει αποσταλεί.'));
  check('shipped (el): tracking details and button', s.text.includes('Αριθμός αποστολής: TRK1') && s.html.includes('Παρακολουθήστε το δέμα σας'));
  check('shipped: a javascript: tracking URL never becomes a link',
    !SH.buildShippedNotice({ ...order, tracking_url: 'javascript:alert(1)' }, { ...quiet }).html.includes('javascript:'));
  const noTracking = SH.buildShippedNotice(order, { locale: 'el', ...quiet, template: { subject: 'x {{order_number}}', body: '{{order_number}}' } });
  check('shipped: an edit without {{tracking}} falls back to the built-in', noTracking.text.includes('TRK1'));

  const ent = { id: 'ent_x', line: 0, product_id: 'p', name: 'Οδηγός', files: [{ name: 'odigos.pdf', url: 'x' }], download_limit: 3, download_count: 0, expires_at: null, granted_at: 't' };
  const d = D.buildDownloadsReadyEmail(order, [ent], { receiptLink: 'https://shop.example.com/receipt?token=t', locale: 'el', resend: true, ...quiet });
  check('downloads (el): Greek, with the resend note', d.text.includes('Όπως ζητήσατε, σας στέλνουμε ξανά τα αρχεία σας.') && d.text.includes('3 λήψεις ανά αρχείο'));
  check('downloads: the receipt section link, never a counted one', d.text.includes('#downloads') && !d.text.includes('/api/downloads/'));

  const n = LP.buildNeedsRefundNotice({ id: 'o', number: 'N8', total_cents: 2500, currency: 'EUR', payment_provider: 'stripe' }, { siteTitle: 'Example Shop', locale: 'el' });
  check('needs-refund (el): built in, in Greek', n.subject.includes('απαιτείται ενέργεια') && plain(n.text).includes('ΠΛΗΡΩΘΗΚΕ (25,00 € μέσω stripe)'));
  const nEn = LP.buildNeedsRefundNotice({ id: 'o', number: 'N8', total_cents: 2500, currency: 'EUR' }, { siteTitle: 'Example Shop' });
  check('needs-refund (en): unchanged wording', nEn.subject === 'Example Shop — action needed: order N8 was paid after it was cancelled' && nEn.text.startsWith('Order N8 was PAID (€25.00) after it had been cancelled,'));
  check('needs-refund: not an editable template (a staff alarm whose instruction must not be deletable)', !T.getEmailTemplate('needs_refund'));
}

/* ---- header injection: every subject is one line ---- */
{
  for (const def of T.EMAIL_TEMPLATES) {
    const params = Object.fromEntries(def.placeholders.map((p) => [p, `v\r\nBcc: evil@example.com`]));
    const r = T.renderEmailTemplate(def.id, params, undefined, { locale: 'el' });
    check(`${def.id}: a CRLF in any value cannot reach the subject`, !/[\r\n]/.test(r.subject));
  }
  check('a stored subject with a CRLF is refused at render, not flattened into use',
    T.renderEmailTemplate('password_reset', { reset_link: 'x' }, { subject: 'Hi\r\nBcc: evil@example.com', body: '{{reset_link}}' }).customised === false);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
