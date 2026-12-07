#!/usr/bin/env node
/**
 * The customer's order confirmation (src/lib/commerce/order-confirmation.ts).
 *
 * This exists because it did not, while the scoreboard said it did. The buyer
 * received nothing — and on a bank-transfer order that means the order is
 * unpayable, because they have no account number and no reference.
 *
 * Run with:  node tests/order-confirmation.test.mjs
 */
import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const cacheDir = path.join(root, 'node_modules', '.cache');
await fs.mkdir(cacheDir, { recursive: true });
const out = path.join(cacheDir, `astrobaas-orderconf-${process.pid}.mjs`);
await build({
  entryPoints: [path.join(root, 'src/lib/commerce/order-confirmation.ts')],
  bundle: true, format: 'esm', platform: 'node', packages: 'external',
  outfile: out, logLevel: 'silent',
});
const C = await import(pathToFileURL(out).href);
await fs.rm(out, { force: true });

let pass = 0;
let fail = 0;
const check = (n, c) => { if (c) pass++; else { fail++; console.error(`✗ ${n}`); } };

const order = (o = {}) => ({
  id: 'ord_1', number: 'A-1001', status: 'pending', currency: 'EUR',
  total_cents: 8500, email: 'buyer@example.com',
  items: [
    { qty: 2, name: 'Σκελετός μεταλλικός', total_cents: 6000 },
    { qty: 1, name: 'Θήκη', total_cents: 2500 },
  ],
  payment_method: 'bank-transfer', payment_status: 'unpaid',
  ...o,
});

const IBAN = 'Bank: Alpha\nIBAN: GR16 0110 1250 0000 0001 2300 695\nHolder: Example Shop';

/* ---- the message a buyer actually needs ---- */
{
  const m = C.buildOrderConfirmation(order(), { siteTitle: 'Example Shop' });
  check('it goes to the buyer', m.to === 'buyer@example.com');
  check('the subject carries the order number', m.subject.includes('A-1001'));
  check('...and the shop name', m.subject.includes('Example Shop'));
  check('every line item is listed', m.text.includes('Σκελετός μεταλλικός') && m.text.includes('Θήκη'));
  check('quantities are shown', m.text.includes('2 ×'));
  check('the total is shown', m.text.includes('85'));
  check('there is an HTML part too', m.html.includes('<table'));
}

/* ---- the bank-transfer case, which is why this is urgent ---- */
{
  const withIban = C.buildOrderConfirmation(order(), { instructions: IBAN });
  check('bank details are included when the shop has configured them',
    withIban.text.includes('GR16 0110 1250 0000 0001 2300 695'));
  // Without a reference the shop cannot match the money to the order.
  check('...with the order number as the payment reference',
    withIban.text.includes('Reference: A-1001'));
  check('...and the buyer is told to quote it',
    /quoting the order number/i.test(withIban.text));

  // The honest wording when the shop has NOT configured them. Promising details
  // that are not in the email would be worse than admitting a human follows up.
  const without = C.buildOrderConfirmation(order(), {});
  check('with no configured details, it does NOT promise details below',
    !/details below/i.test(without.text));
  check('...it says a human will be in touch',
    /contact you with payment details/i.test(without.text));
}

/* ---- what happens next depends on how they are paying ---- */
{
  const cod = C.buildOrderConfirmation(order({ payment_method: 'cod' }), {});
  check('cash on delivery says pay on delivery', /pay when the order is delivered/i.test(cod.text));

  const paid = C.buildOrderConfirmation(order({ payment_status: 'paid' }), {});
  check('an already-paid order says we have your payment',
    /have your payment/i.test(paid.text));
  check('...and does NOT ask for a transfer', !/Transfer the total/i.test(paid.text));

  // A paid order must not carry an IBAN — that invites a second payment.
  const paidWithIban = C.buildOrderConfirmation(
    order({ payment_status: 'paid' }), { instructions: IBAN });
  check('a paid order still shows no "transfer the total" instruction',
    !/Transfer the total/i.test(paidWithIban.text));
}

/* ---- injection: order and settings values reach a header and HTML ---- */
{
  // The classic mail-header injection. The order number is generated but the
  // shop title is operator-authored, and both land in the subject.
  const evil = C.buildOrderConfirmation(
    order({ number: 'A-1\nBcc: attacker@evil.test' }),
    { siteTitle: 'Shop\r\nX-Injected: yes' },
  );
  check('a newline in the order number cannot add a header',
    !evil.subject.includes('\n') && !evil.subject.includes('\r'));
  check('...nor can one in the shop title',
    !/X-Injected/.test(evil.subject.split('\n')[0]) || !evil.subject.includes('\n'));

  const markup = C.buildOrderConfirmation(
    order({ items: [{ qty: 1, name: '<img src=x onerror=alert(1)>', total_cents: 100 }] }), {});
  check('a product name cannot inject markup into the HTML part',
    !markup.html.includes('<img src=x') && markup.html.includes('&lt;img'));

  const evilInstructions = C.buildOrderConfirmation(
    order(), { instructions: '</pre><script>alert(1)</script>' });
  check('operator-authored instructions cannot break out of their block',
    !evilInstructions.html.includes('<script>'));
}

/* ---- no address, no email ---- */
{
  // An operator taking an order on the phone may capture no address. That is
  // not an error worth failing a checkout over.
  check('an order with no email produces nothing',
    C.buildOrderConfirmation(order({ email: '' }), {}) === null);
  check('...and neither does a malformed one',
    C.buildOrderConfirmation(order({ email: 'not-an-address' }), {}) === null);
  check('whitespace is not an address',
    C.buildOrderConfirmation(order({ email: '   ' }), {}) === null);
}

/* ---- degenerate orders do not throw ---- */
{
  check('an order with no items still confirms',
    C.buildOrderConfirmation(order({ items: [] }), {}).text.includes('A-1001'));
  check('a missing items array is survived',
    C.buildOrderConfirmation(order({ items: undefined }), {}) !== null);
  check('a missing number falls back to the id',
    C.buildOrderConfirmation(order({ number: undefined }), {}).subject.includes('ord_1'));
  check('a line with no total falls back to price × qty',
    C.buildOrderConfirmation(
      order({ items: [{ qty: 3, name: 'x', price_cents: 500 }] }), {}).text.includes('15'));
}

/* ---- the switch ---- */
{
  let sent = 0;
  const deps = (settings) => ({
    readSettings: async () => settings,
    send: async () => { sent += 1; },
    instructionsFor: () => undefined,
  });

  sent = 0;
  await C.sendOrderConfirmation(order(), deps({}));
  // A shop that takes an order and does not confirm it is broken, so the safe
  // default is to send.
  check('it sends by default, with no setting present', sent === 1);

  sent = 0;
  await C.sendOrderConfirmation(order(), deps({ order_confirmation_enabled: false }));
  check('an explicit false turns it off', sent === 0);

  sent = 0;
  await C.sendOrderConfirmation(order(), deps({ order_confirmation_enabled: true }));
  check('an explicit true keeps it on', sent === 1);
}

/* ---- a broken mail transport must never fail a checkout ---- */
{
  // The order is already committed and the customer has already committed to
  // pay. Losing the confirmation is bad; losing the order is worse.
  let threw = false;
  try {
    await C.sendOrderConfirmation(order(), {
      readSettings: async () => ({}),
      send: async () => { throw new Error('SMTP is down'); },
      instructionsFor: () => undefined,
    });
  } catch { threw = true; }
  check('a send failure is swallowed, not propagated', !threw);

  let threw2 = false;
  try {
    await C.sendOrderConfirmation(order(), {
      readSettings: async () => { throw new Error('db down'); },
      send: async () => {},
      instructionsFor: () => undefined,
    });
  } catch { threw2 = true; }
  check('a settings failure is swallowed too', !threw2);
}

/* ---- the instructions have a real source now ---- */
{
  // THE BLOCKER: ManualMethodDef.instructions was reachable only by a PLUGIN,
  // so on a core install the built-in bank-transfer method could never carry an
  // IBAN — and this email promised details with nowhere to come from. Both live
  // shops take bank transfers with no such plugin.
  let captured = null;
  await C.sendOrderConfirmation(order(), {
    readSettings: async () => ({ payment_instructions_bank_transfer: IBAN }),
    send: async (m) => { captured = m; },
    // What the wiring now does: settings first.
    instructionsFor: (id) => (id === 'bank-transfer' ? IBAN : undefined),
  });
  check('an IBAN configured in settings reaches the customer',
    captured && captured.text.includes('GR16 0110 1250 0000 0001 2300 695'));
  check('...with the order number as the reference',
    captured && captured.text.includes('Reference: A-1001'));

  let none = null;
  await C.sendOrderConfirmation(order(), {
    readSettings: async () => ({}),
    send: async (m) => { none = m; },
    instructionsFor: () => undefined,
  });
  check('with nothing configured it promises no details',
    none && !/details below/i.test(none.text));
}

/* ---- the receipt link points at the CMS, not the storefront ---- */
{
  // On a headless shop Site URL is the storefront (payment providers return
  // buyers there), but /receipt is served by the CMS. The link used to be built
  // from Site URL, so it was a 404 in every confirmation such a shop sent.
  process.env.AUTH_SECRET ||= 'test-secret-for-receipt-links-0123456789abcdef';
  const sendWith = async (extra) => {
    let m = null;
    await C.sendOrderConfirmation(order(), {
      readSettings: async () => ({}),
      send: async (msg) => { m = msg; },
      instructionsFor: () => undefined,
      ...extra,
    });
    return m?.text ?? '';
  };
  const headless = await sendWith({ siteUrl: 'https://shop.example', receiptBaseUrl: 'https://cms.example' });
  check('a headless shop\'s receipt link is on the CMS', /https:\/\/cms\.example\/receipt\?token=/.test(headless));
  check('...and not on the storefront', !/https:\/\/shop\.example\/receipt/.test(headless));
  const classic = await sendWith({ siteUrl: 'https://shop.example' });
  check('a shop whose storefront IS the CMS keeps its receipt link on Site URL', /https:\/\/shop\.example\/receipt\?token=/.test(classic));
  const { readFileSync } = await import('node:fs');
  const wiring = readFileSync(new URL('../src/lib/commerce-service.ts', import.meta.url), 'utf8');
  check('checkout wires the CMS address ("Address of this CMS") in as the receipt base',
    /receiptBaseUrl: typeof settings\.public_site_url === 'string'/.test(wiring));
  const ship = readFileSync(new URL('../src/pages/api/orders/[id]/ship.ts', import.meta.url), 'utf8');
  check('the "shipped" email builds its receipt link from the CMS address too',
    /receiptBase = typeof settings\.public_site_url === 'string'/.test(ship) && /receiptUrl\(receiptBase, id\)/.test(ship));
}

/* ================================================================== *
 * Per-language wording and the editable body (email-templates-i18n)
 * ================================================================== */

// Intl writes a no-break space before the euro sign; a reader sees a space.
const plain = (s) => String(s ?? '').replace(/[  ]/g, ' ');
const quiet = { warn: () => {} };

/* ---- Greek: every next-step branch, in the polite plural ---- */
{
  const el = (o, opts = {}) => C.buildOrderConfirmation(order(o), { locale: 'el', ...quiet, ...opts });
  const paid = el({ payment_status: 'paid' });
  check('el: paid → "Έχουμε λάβει την πληρωμή σας…"', paid.text.includes('Έχουμε λάβει την πληρωμή σας και ετοιμάζουμε την παραγγελία σας.'));
  const cod = el({ payment_method: 'cod' });
  check('el: cash on delivery → "Θα πληρώσετε κατά την παράδοση…"', cod.text.includes('Θα πληρώσετε κατά την παράδοση της παραγγελίας σας.'));
  const bankWith = el({}, { instructions: IBAN });
  check('el: bank transfer WITH details → asks for the transfer with the order number as reference',
    bankWith.text.includes('καταθέστε το συνολικό ποσό') && bankWith.text.includes('αιτιολογία'));
  check('el: ...and prints "Στοιχεία πληρωμής" and "Αιτιολογία: A-1001"',
    bankWith.text.includes('Στοιχεία πληρωμής') && bankWith.text.includes('Αιτιολογία: A-1001'));
  const bankWithout = el({});
  check('el: bank transfer WITHOUT details → promises contact, not details below',
    bankWithout.text.includes('Θα επικοινωνήσουμε σύντομα μαζί σας με τα στοιχεία πληρωμής.') && !bankWithout.text.includes('παρακάτω'));
  const other = el({ payment_method: 'card' });
  check('el: any other method → "Θα σας ενημερώσουμε μόλις ολοκληρωθεί η πληρωμή."',
    other.text.includes('Θα σας ενημερώσουμε μόλις ολοκληρωθεί η πληρωμή.'));
  check('el: the built-in greeting and thanks are Greek', paid.text.includes('Σας ευχαριστούμε για την παραγγελία σας.'));
  check('el: the subject is Greek', paid.subject === 'Η παραγγελία σας — παραγγελία A-1001' || paid.subject.includes('παραγγελία A-1001'));
  check('el: the HTML part says lang="el"', /<html lang="el"/.test(paid.html));
  check('el: the footer invites a reply, in Greek', paid.text.includes('απαντήστε απλώς σε αυτό το email'));
  // Every one of the five has to be different: a branch falling through to
  // another one's sentence is the bug this guards.
  const steps = [paid, cod, bankWith, bankWithout, other].map((m) => C.nextStep(
    { payment_status: m === paid ? 'paid' : 'unpaid', payment_method: m === cod ? 'cod' : m === other ? 'card' : 'bank-transfer' },
    m === bankWith, 'el'));
  check('el: the five next steps are five different sentences', new Set(steps).size === 5);
}

/* ---- el-GR money and dates ---- */
{
  const m = C.buildOrderConfirmation(order({ total_cents: 2500, items: [{ qty: 1, name: 'Θήκη', total_cents: 2500 }], created_at: '2026-11-27T10:00:00.000Z' }),
    { locale: 'el', ...quiet });
  check('el-GR money: "25,00 €", not "€25.00"', plain(m.text).includes('25,00 €') && !m.text.includes('€25'));
  check('el-GR money in the HTML part too', plain(m.html).includes('25,00 €'));
  check('el-GR date: "27 Νοεμβρίου 2026"', m.text.includes('27 Νοεμβρίου 2026'));
  const en = C.buildOrderConfirmation(order({ total_cents: 2500, items: [{ qty: 1, name: 'x', total_cents: 2500 }] }), quiet);
  check('an unchanged (English) install keeps "€25.00"', en.text.includes('€25.00'));
  const de = C.buildOrderConfirmation(order({ total_cents: 2500, items: [{ qty: 1, name: 'x', total_cents: 2500 }] }), { locale: 'de', ...quiet });
  check('de-DE money: "25,00 €"', plain(de.text).includes('25,00 €') && de.text.includes('Vielen Dank') === false && de.text.includes('vielen Dank für Ihre Bestellung'));
}

/* ---- totals: subtotal, discount, shipping, VAT included, total ---- */
{
  const full = order({
    subtotal_cents: 8500, discount_cents: 500, coupon_code: 'WELCOME', shipping_cents: 450, shipping_method_name: 'Courier',
    tax_cents: 1636, prices_include_tax: true, total_cents: 8450,
  });
  const m = C.buildOrderConfirmation(full, { locale: 'el', ...quiet });
  const t = plain(m.text);
  check('totals: subtotal', t.includes('Υποσύνολο: 85,00 €'));
  check('totals: discount, shown as a deduction', t.includes('Έκπτωση (WELCOME): −5,00 €'));
  check('totals: shipping with its method', t.includes('Μεταφορικά (Courier): 4,50 €'));
  check('totals: total', t.includes('Σύνολο: 84,50 €'));
  check('totals: VAT INCLUDED, after the total', t.indexOf('Συμπεριλαμβάνεται ΦΠΑ: 16,36 €') > t.indexOf('Σύνολο: 84,50 €'));
  check('totals: the total is bold in the HTML', /font-weight:700[^>]*>Σύνολο<\/td><td[^>]*>84,50/.test(plain(m.html)));
  const excl = C.buildOrderConfirmation(order({ subtotal_cents: 8000, tax_cents: 500, prices_include_tax: false, total_cents: 8500 }), quiet);
  check('tax-exclusive VAT is a line BEFORE the total', excl.text.indexOf('VAT: €5.00') > -1 && excl.text.indexOf('VAT: €5.00') < excl.text.indexOf('Total: €85.00'));
  const simple = C.buildOrderConfirmation(order(), quiet);
  check('no "Discount 0" or "Shipping 0" rows when there is none', !/Discount|Shipping/.test(simple.text));
}

/* ---- an operator's own body: reordered prose, code-rendered blocks ---- */
{
  const body = [
    'Αγαπητέ πελάτη, να τι παραγγείλατε:',
    '{{order_totals}}',
    '',
    'Και αναλυτικά:',
    '{{order_lines}}',
    '',
    '{{payment_instructions}}',
    '',
    'Παραγγελία {{order_number}}. Ευχαριστούμε!',
  ].join('\n');
  const m = C.buildOrderConfirmation(order(), { locale: 'el', instructions: IBAN, template: { subject: 'Νέα παραγγελία {{order_number}}', body }, ...quiet });
  const t = plain(m.text);
  check('operator body: their subject is used', m.subject === 'Νέα παραγγελία A-1001');
  check('operator body: their prose is used', t.includes('Αγαπητέ πελάτη, να τι παραγγείλατε:') && t.includes('Παραγγελία A-1001. Ευχαριστούμε!'));
  check('operator body: the code-rendered lines are still there', t.includes('2 × Σκελετός μεταλλικός — 60,00 €') && t.includes('1 × Θήκη — 25,00 €'));
  check('operator body: and the code-rendered total', t.includes('Σύνολο: 85,00 €'));
  check('operator body: in THEIR order — totals before lines', t.indexOf('Σύνολο: 85,00 €') < t.indexOf('2 × Σκελετός'));
  check('operator body: the bank details still reach the customer', t.includes('GR16 0110 1250 0000 0001 2300 695'));
  check('operator body: the HTML part has the table and the totals', m.html.includes('Σκελετός μεταλλικός') && plain(m.html).includes('85,00 €'));
  check('operator body: a block never ends up inside a <p>', !/<p[^>]*>[^<]*<table/.test(m.html));
}

/* ---- the text and HTML parts agree on items and totals ---- */
{
  for (const locale of ['en', 'el', 'de']) {
    const o = order({ subtotal_cents: 8500, shipping_cents: 450, tax_cents: 1732, prices_include_tax: true, total_cents: 8950,
      items: [{ qty: 2, name: 'Alpha', total_cents: 6000, addons: [{ label: 'Gift wrap', unit_price_cents: 100 }] }, { qty: 1, name: 'Beta', total_cents: 2500 }] });
    const m = C.buildOrderConfirmation(o, { locale, ...quiet });
    const amounts = (s) => (plain(s).match(/\d{1,3}(?:[.,]\d{3})*[.,]\d{2}/g) ?? []).sort();
    const textAmounts = amounts(m.text);
    const htmlAmounts = amounts(m.html.replace(/<[^>]+>/g, ' '));
    check(`${locale}: the text and HTML parts carry the same amounts (${textAmounts.join(' ')})`,
      textAmounts.length >= 6 && JSON.stringify(textAmounts) === JSON.stringify(htmlAmounts));
    check(`${locale}: ...and the same item names`, ['Alpha', 'Beta', 'Gift wrap'].every((n) => m.text.includes(n) && m.html.includes(n)));
  }
}

/* ---- a broken stored template falls back, and never throws ---- */
{
  const warnings = [];
  const missing = C.buildOrderConfirmation(order(), {
    locale: 'el', warn: (w) => warnings.push(w),
    template: { subject: 'Ευχαριστούμε', body: 'Ευχαριστούμε για την παραγγελία σας {{order_number}}.' },
  });
  check('a stored body without {{order_lines}} is NOT sent: the built-in Greek goes out instead',
    missing.text.includes('Σας ευχαριστούμε για την παραγγελία σας.') && missing.text.includes('Σκελετός μεταλλικός'));
  check('...the built-in subject too', missing.subject.includes('παραγγελία A-1001'));
  check('...and the reason is logged as a warning', warnings.length === 1 && /order_lines/.test(warnings[0]));

  const hostile = { get subject() { throw new Error('boom'); }, body: 'x' };
  let threw = false;
  let m = null;
  try { m = C.buildOrderConfirmation(order(), { locale: 'el', template: hostile, ...quiet }); } catch { threw = true; }
  check('a stored value that THROWS when read still builds the built-in email', !threw && m?.text.includes('Σκελετός μεταλλικός'));

  let sent = null;
  let threw2 = false;
  try {
    await C.sendOrderConfirmation(order(), {
      readSettings: async () => ({ email_locale: 'el', 'email_template_order_confirmation.el': '{"subject":', site_title: 'Example Shop' }),
      send: async (msg) => { sent = msg; },
      instructionsFor: () => undefined,
    });
  } catch { threw2 = true; }
  check('checkout with a corrupt stored template: no throw, and a Greek confirmation is sent', !threw2 && sent?.subject === 'Example Shop — παραγγελία A-1001');
}

/* ---- escaping: the operator's body, the customer's name ---- */
{
  const m = C.buildOrderConfirmation(order({ name: '<img src=x onerror=alert(1)>' }), {
    locale: 'en', ...quiet,
    template: { subject: 'Order {{order_number}}', body: '<script>alert(1)</script> Hi {{customer_name}}, order {{order_number}}\n\n{{order_lines}}\n\n{{order_totals}}\n\n{{payment_instructions}}\n\n<a href="javascript:alert(1)">click</a>' },
  });
  check('an operator body cannot inject a <script> into the HTML part', !m.html.includes('<script>') && m.html.includes('&lt;script&gt;'));
  check('...nor a link of its own', !m.html.includes('href="javascript:'));
  check('a customer name cannot inject markup', !m.html.includes('<img src=x') && m.html.includes('&lt;img'));
  check('the plain-text part keeps the operator text as typed', m.text.includes('<script>alert(1)</script> Hi'));
  check('...and the operator body really was used (not the fallback)', m.subject === 'Order A-1001');
}

/* ---- header injection through an edited subject ---- */
{
  const m = C.buildOrderConfirmation(order({ name: 'Eve\r\nBcc: victim@example.com', number: 'A-9\nX-Injected: 1' }), {
    locale: 'en', ...quiet,
    template: { subject: '{{customer_name}} — {{order_number}}', body: '{{order_number}}\n\n{{order_lines}}\n\n{{order_totals}}\n\n{{payment_instructions}}' },
  });
  check('an edited subject filled with a CRLF name cannot add a header', !/[\r\n]/.test(m.subject) && m.subject.includes('Eve Bcc: victim@example.com'));
  const refused = C.buildOrderConfirmation(order(), {
    ...quiet, template: { subject: 'Order\r\nBcc: x@example.com', body: '{{order_number}}{{order_lines}}{{order_totals}}{{payment_instructions}}' },
  });
  check('a stored subject WITH a line break is not used at all', refused.subject === 'Your order — order A-1001');
}

/* ---- no name: no dangling space before the comma ---- */
{
  const m = C.buildOrderConfirmation(order({ name: undefined }), { locale: 'el', ...quiet });
  check('"Γεια σας," when the order has no name, not "Γεια σας ,"', m.text.startsWith('Γεια σας,'));
  const named = C.buildOrderConfirmation(order({ name: 'Μαρία' }), { locale: 'el', ...quiet });
  check('"Γεια σας Μαρία," when it has one', named.text.startsWith('Γεια σας Μαρία,'));
}

/* ---- the email language reaches the payment instructions ---- */
{
  let askedFor = null;
  await C.sendOrderConfirmation(order(), {
    readSettings: async () => ({ email_locale: 'de' }),
    send: async () => {},
    instructionsFor: (_id, locale) => { askedFor = locale; return undefined; },
  });
  check('the payment instructions are asked for in the email language', askedFor === 'de');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
