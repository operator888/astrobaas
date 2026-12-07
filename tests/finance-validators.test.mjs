#!/usr/bin/env node
/**
 * The finance module's output, checked by third-party validators (dev-only
 * dependencies, both zero-dependency JavaScript — no Java):
 *
 *  - `@attestwire/en16931` — EN 16931 core + XRechnung 3.0 CIUS rules (BR-*,
 *    BR-DE-*, code lists), on the XRechnung XML AND on the XML pulled out of
 *    the ZUGFeRD / Factur-X PDF exactly as the module archives it;
 *  - `@seamless-engineering/datev-extf` — the DATEV EXTF Buchungsstapel.
 *
 * Every document is made by the module itself (createDocument → finalize, a
 * shop sale through inboundSale, a Storno through cancelInvoice), never
 * written by hand, so what is validated is what a customer or the
 * Steuerberater receives. A finding of severity "error" fails the suite;
 * warnings are printed.
 *
 * NOT covered here: PDF/A-3b conformance of the PDF container. That needs
 * veraPDF (Java); see src/plugins/finance/README.md for the command.
 *
 * Run with:  node tests/finance-validators.test.mjs
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validate } from '@attestwire/en16931';
import { decodeBytes, validateExtf, formatFinding } from '@seamless-engineering/datev-extf';
import { ROOT, loadTs } from './lib/load.mjs';

process.env.PRIVATE_UPLOADS_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'finance-validators-'));
const S = await loadTs('src/plugins/finance/lib/service.ts', 'fv-service');
const RT = await loadTs('src/plugins/finance/routes.ts', 'fv-routes');
const font = new Uint8Array(await fs.readFile(path.join(ROOT, 'public/fonts/DejaVuSans.ttf')));

let pass = 0;
let fail = 0;
const check = (name, cond) => { if (cond) pass++; else { fail++; console.error(`✗ ${name}`); } };
const warnings = [];

function memoryStore() {
  const data = new Map();
  const ns = (c) => { if (!data.has(c)) data.set(c, new Map()); return data.get(c); };
  return {
    async list(c) { return [...ns(c)].map(([id, d]) => ({ id, data: JSON.parse(JSON.stringify(d)) })); },
    async get(c, id) { const v = ns(c).get(id); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
    async put(c, id, d) { ns(c).set(id, JSON.parse(JSON.stringify(d))); return d; },
    async delete(c, id) { return ns(c).delete(id); },
    async clear(c) { ns(c).clear(); },
  };
}
let clock = new Date('2026-10-13T09:00:00Z');
const deps = () => ({ fontBytes: async () => font, sendEmail: async () => {}, emailStatus: () => ({ active: true, label: 'smtp' }), siteUrl: async () => 'https://cms.example.com', now: () => clock });
const store = memoryStore();
const fin = new S.Finance(store, deps());
const A = 'validator@example.com';
await fin.saveCompany({
  name: 'Muster Agentur', legal_form: 'UG (haftungsbeschränkt)', street: 'Steinerne Furt 1', zip: '86167', city: 'Augsburg', country: 'DE',
  vat_id: 'DE123456789', tax_number: '103/123/45678', email: 'info@example.de', phone: '+49 821 1234567', contact_person: 'Max Muster',
  iban: 'DE02120300000000202051', bic: 'BYLADEM1001', default_payment_days: 14, document_language: 'de',
  register_court: 'Amtsgericht Augsburg', register_number: 'HRB 1', managing_directors: 'Max Muster',
  datev_consultant_number: '1001', datev_client_number: '1',
}, A);

// Leitweg-IDs with valid check digits (ISO 7064 Mod 97-10), found with the module's own check.
const TX = await loadTs('src/plugins/finance/lib/tax.ts', 'fv-tax');
const leitweg = (base) => { for (let i = 0; i < 100; i++) { const id = `${base}-${String(i).padStart(2, '0')}`; if (TX.leitwegIdValid(id) === true) return id; } throw new Error(`no check digits for ${base}`); };
const contact = (extra) => fin.createContact({ email: 'ap@kunde.example', billing_address: { street: 'Weg 1', zip: '80331', city: 'München', country: 'DE' }, ...extra }, A);
const de = await contact({ company_name: 'Kunde GmbH', buyer_reference: leitweg('04011000-12345') });
const authority = await contact({ company_name: 'Stadt Augsburg', buyer_reference: leitweg('09761000-ABC'), einvoice_format: 'xrechnung', billing_address: { street: 'Rathausplatz 1', zip: '86150', city: 'Augsburg', country: 'DE' } });
const eu = await contact({ company_name: 'Client SAS', vat_id: 'FR12345678901', billing_address: { street: '1 Rue', zip: '75001', city: 'Paris', country: 'FR' } });
const us = await contact({ company_name: 'Client Inc', billing_address: { street: '1 Main St', zip: '10001', city: 'New York', country: 'US' } });
const L = (name, qty, cents, rate = 19, extra = {}) => ({ name, quantity: qty, unit: 'HUR', unit_price_cents: cents, tax_rate: rate, ...extra });

async function make(input) {
  const d = await fin.createDocument({ type: 'invoice', ...input }, A);
  return fin.finalize(d.id, A);
}

/** Validate the archived artefacts of one finalized document. */
async function validateDoc(label, d, f = fin) {
  const results = [];
  if (d.einvoice_format === 'xrechnung') {
    const { xml } = await f.documentXml(d.id);
    results.push(['XRechnung XML', validate(xml)]);
  }
  if (d.einvoice_format === 'zugferd') {
    const { bytes } = await f.documentPdf(d.id);
    results.push(['ZUGFeRD PDF', validate(bytes)]);
  }
  for (const [what, r] of results) {
    const errs = r.errors ?? [];
    for (const w of r.warnings ?? []) warnings.push(`${label} (${what}): ${w.id ?? w.rule ?? ''} ${w.message ?? ''}`.slice(0, 220));
    check(`${label} — ${what} [${r.syntax}/${r.profile}] has no EN 16931 / XRechnung errors${errs.length ? `: ${errs.map((e) => `${e.id ?? e.rule} ${String(e.message ?? '').slice(0, 120)}`).join(' | ')}` : ''}${r.error ? ` (${r.error})` : ''}`,
      !r.error && errs.length === 0);
  }
  check(`${label}: something was validated`, results.length > 0);
}

const domestic = await make({ contact_id: de.id, lines: [L('Entwicklung <Shop> & "Checkout"', 10, 9500), L('Fachbuch', 1, 3990, 7, { unit: 'C62' })] });
await validateDoc('domestic net, 19 % + 7 %', domestic);
const xr = await make({ contact_id: authority.id, lines: [L('Beratung', 2, 12000)] });
await validateDoc('XRechnung with Leitweg-ID', xr);
const discounted = await make({ contact_id: de.id, lines: [L('Lizenz', 3, 19900, 19, { unit: 'C62', discount_percent: 15 })], skonto: { percent: 2, days: 7 } });
await validateDoc('line discount + Skonto', discounted);
const rc = await make({ contact_id: eu.id, lines: [L('Consulting', 5, 15000)] });
await validateDoc('EU reverse charge (§ 3a)', rc);
const igs = await make({ contact_id: eu.id, supply_kind: 'goods', lines: [L('Hardware', 2, 50000, 19, { unit: 'C62' })] });
await validateDoc('intra-Community supply', igs);
const third = await make({ contact_id: us.id, lines: [L('Support', 3, 10000)] });
await validateDoc('third-country service', third);
const gross = await make({ contact_id: de.id, price_mode: 'gross', lines: [L('Tasse', 3, 1190, 19, { unit: 'C62' }), L('Versand', 1, 495, 19, { unit: 'LS' })] });
await validateDoc('gross prices', gross);
const partial = await make({ contact_id: de.id, invoice_kind: 'partial', lines: [L('Abschlag 1 Projekt', 1, 100000, 19, { unit: 'LS' })] });
await validateDoc('down-payment invoice (326)', partial);
const finalInv = await make({ contact_id: de.id, invoice_kind: 'final', deducts: [partial.id], lines: [L('Projekt gesamt', 1, 300000, 19, { unit: 'LS' })] });
await validateDoc('final invoice with prepaid amount', finalInv);
const sale = await fin.inboundSale({
  source: 'shop', external_id: 'ord_v1', price_mode: 'gross',
  customer: { first_name: 'Erika', last_name: 'Mustermann', email: 'erika@example.com', address: { street: 'Hauptstr. 1', zip: '10115', city: 'Berlin', country: 'DE' } },
  lines: [{ name: '2 × Widget', quantity: 1, unit: 'C62', unit_price_cents: 23800, tax_rate: 19 }, { name: 'Versand', quantity: 1, unit: 'LS', unit_price_cents: 495, tax_rate: 19 }],
  paid: { amount_cents: 24295, method: 'stripe', reference: 'pi_1' },
}, 'shop');
await validateDoc('shop sale (the issuer path)', sale.document);
const credit = await fin.inboundCredit({ source: 'shop-credit', external_id: 'ord_v1.cm-1', invoice_ref: 'shop:ord_v1', price_mode: 'gross', lines: [{ name: 'Widget (Erstattung)', quantity: 1, unit: 'C62', unit_price_cents: 11900, tax_rate: 19 }], refunded: { amount_cents: 11900, method: 'stripe', reference: 're_1' } }, 'shop');
await validateDoc('shop refund credit note (the issuer path)', credit.document);
const { credit_note: storno } = await fin.cancelInvoice(xr.id, A, 'Doppelt berechnet');
await validateDoc('Storno credit note (XRechnung)', storno);

// Kleinunternehmer: its own company. With a Steuernummer only, the seller
// cannot be identified in an e-invoice (BR-CO-26), so it is issued as a plain
// PDF — never as a ZUGFeRD the validator rejects. With a register number it is
// a valid ZUGFeRD.
for (const reg of [undefined, 'HRB 4711']) {
  const ks = new S.Finance(memoryStore(), deps());
  await ks.saveCompany({ name: 'Klein', street: 'Gasse 2', zip: '86150', city: 'Augsburg', country: 'DE', tax_number: '103/999/00000', email: 'k@example.de', phone: '+49 821 1', contact_person: 'K', small_business: true, iban: 'DE02120300000000202051', ...(reg ? { register_number: reg } : {}) }, A);
  const kc = await ks.createContact({ company_name: 'Kunde GmbH', email: 'a@b.example', billing_address: { street: 'Weg 1', zip: '80331', city: 'München', country: 'DE' } }, A);
  const kd = await ks.finalize((await ks.createDocument({ type: 'invoice', contact_id: kc.id, lines: [L('Gestaltung', 4, 6000, 0)] }, A)).id, A);
  if (!reg) {
    check(`Kleinunternehmer with only a Steuernummer: issued as a plain PDF (${kd.einvoice_format})`, kd.einvoice_format === 'pdf');
  } else {
    await validateDoc('Kleinunternehmer (§ 19) with a register number', kd, ks);
  }
}

// DATEV: the export a Steuerberater imports, through the module's own route.
{
  await fin.recordPayment(domestic.id, { amount_cents: domestic.totals.gross_cents, date: '2026-10-20', method: 'bank' }, A);
  await fin.saveExpense(null, { supplier_name: 'Hetzner Online GmbH', invoice_number: 'R0001', date: '2026-10-05', gross_cents: 4580, tax_rate: 19, category: 'software', status: 'open' }, A);
  await fin.saveExpense(null, { supplier_name: 'Google Ireland', supplier_country: 'IE', invoice_number: 'G-77', date: '2026-10-06', reverse_charge: true, lines: [{ category: 'advertising', net_cents: 20000, tax_rate: 19, tax_cents: 0 }], status: 'open' }, A);
  for (const chart of ['SKR03', 'SKR04']) {
    await fin.saveCompany({ chart }, A);
    const routes = RT.makeRoutes(() => deps());
    const datev = routes.find((r) => r.method === 'GET' && r.path === '/api/plugin/finance/export/datev');
    const url = new URL('http://localhost/api/plugin/finance/export/datev?from=2026-10-01&to=2026-10-31');
    const res = await datev.handler({ request: new Request(url), url, params: {}, user: { id: 'u', role: 'admin' }, locals: {}, store });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const report = validateExtf(decodeBytes(bytes));
    const errs = report.findings.filter((f) => f.severity === 'error');
    for (const w of report.findings.filter((f) => f.severity !== 'error')) warnings.push(`DATEV ${chart} line ${w.line}: ${formatFinding(w, 'en')}`);
    check(`DATEV ${chart}: the EXTF Buchungsstapel has no validator errors (${res.status})${errs.length ? `: ${errs.map((e) => `line ${e.line} ${formatFinding(e, 'en')}`).join(' | ').slice(0, 600)}` : ''}`, res.status === 200 && errs.length === 0);
  }
}

for (const w of warnings) console.log(`  warning: ${w}`);
console.log(`\n${pass} passed, ${fail} failed (${warnings.length} validator warnings)`);
process.exit(fail ? 1 : 0);
