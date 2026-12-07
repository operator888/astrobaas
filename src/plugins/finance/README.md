# ECWS Billing — invoicing and bookkeeping for AstroBaaS

A bundled plugin that does what Lexware Office does for a small German
company, and talks to everything else you run: the admin, a REST API, signed
webhooks in and out, and MCP for agents. See
[LEXWARE-COMPARISON.md](LEXWARE-COMPARISON.md) for a feature-by-feature
comparison with Lexware Office.

Activate it under **Admin → Plugins → ECWS Billing**. The app lives at
**Admin → Billing** (`/admin/plugin/finance`). It is limited to the
`admin` and `manager` roles.

## What it does

| Area | Features |
| --- | --- |
| Documents | Quotes, invoices, credit notes. Drafts are editable; finalizing assigns the number, freezes seller/buyer, archives the PDF (and XML) and makes the document immutable (GoBD). Cancel = full credit note offset against the open amount. Quote → invoice. Duplicate. |
| Quotes | Optional and alternative lines (priced, not in the total). The customer accepts or declines online in the portal and picks optional items; an order confirmation (Auftragsbestätigung) PDF is issued from the accepted scope. |
| Projects | Down-payment invoices (Abschlagsrechnung, TypeCode 326) and a final invoice (Schlussrechnung) that deducts them — XML `TotalPrepaidAmount`, VAT return, ZM, P&L and DATEV count the work once. |
| Skonto | Default per company or contact, overridable per invoice; printed, and in XRechnung as the structured `#SKONTO#` line. A bank payment of the Skonto amount in time settles the invoice; the discount reduces revenue and VAT (§ 17 UStG) and books to *Gewährte Skonti* (8736/8731 · 4736/4731). Small rests can be written off ("Differenz ausbuchen"). |
| Numbers | Per type, with `{YYYY} {YY} {MM} {SEQ:n}` patterns, reset yearly / monthly / never. Every issued number is recorded and never reused, and is CLAIMED on the shared database (an atomic counter), so several app processes on one database never issue the same number. Imported numbers on the same pattern are skipped. |
| Tax | Domestic 19 / 7 / 0 %, Kleinunternehmer (§ 19), EU reverse charge (§ 3a / § 13b), intra-Community supply, third-country services, export. Suggested from the customer's country and VAT id; legal notes printed automatically. EN 16931 rounding (VAT per rate group). Net or gross prices. |
| E-invoicing | **Out:** ZUGFeRD / Factur-X EN 16931 as PDF/A-3b with embedded `factur-x.xml`, or XRechnung 3.0 (CII) with the Leitweg-ID. **In:** upload an XRechnung/ZUGFeRD/UBL file and it becomes a complete expense. |
| PDF | DIN 5008 layout with window-envelope address, mandatory footer (§ 14 UStG, § 35a GmbHG), logo, accent colour, Greek-safe font, pagination. |
| Languages | One document language per company (Settings → Dokumentsprache, German or English). It decides the PDF, the default texts (intro, closing, email, dunning letters — a text you edited is used as you wrote it), the email and the customer portal. The admin screens are German only. |
| Sending | Email with the PDF (and XML) attached, plus a link to the customer portal (`/api/plugin/finance/public/<id>/<token>/view`): document at a glance, PDF/XML download, payment details with GiroCode and PayPal.Me, quote acceptance. Script-free, own CSP, no-index. |
| Payments | Manual, from bank import, from integrations; partial payments; status open → partially paid → paid. |
| Dunning | Suggestions by days overdue, three levels with fees and optional § 288 BGB interest, archived PDF, optional email. |
| Recurring | Monthly / quarterly / yearly templates with billing periods, catch-up, auto-finalize and auto-send — run by the scheduler. Idempotent per period; a failed finalize is resumed. Standing expenses (Dauerbelege: rent, servers) are booked by the same run. |
| Expenses | Receipts (PDF/photo/e-invoice) archived; a receipt can be attached later to an expense that has none ("Beleg nachreichen", write-once); categories mapped to SKR03/SKR04; reverse-charge purchases (Google, Meta, AWS…) at the German rate you owe. |
| Bank | Import camt.053, MT940 or CSV from any German bank; re-import is harmless; payments auto-matched when the invoice number is in the purpose; suggestions otherwise; bank fees bookable without a receipt. |
| Reports | UStVA Kennzahlen (Soll or Ist), Zusammenfassende Meldung (with CSV), profit & loss by category, open items with ageing, dashboard. |
| Steuerberater | DATEV EXTF Buchungsstapel (v700/13, 125 columns, CP1252) and a ZIP package with the DATEV file, every archived invoice and receipt, a document list and a list of missing receipts. |
| Import | Lexware Office via its Public API (contacts, articles, invoices and credit notes with their original PDFs); contacts from CSV. |
| Audit | Hash-chained change log with a verify button. |

## Integrations

**REST** — everything the admin does is `/api/plugin/finance/…`. Mint an API key
for an admin or manager with scope `finance:read` / `finance:write`.

**Sales from other systems** (websites, the licence centre, Shopify):

```http
POST /api/plugin/finance/sales
Authorization: Bearer abk_…
Content-Type: application/json

{
  "source": "licence-center",
  "external_id": "lic_42",
  "customer": { "company_name": "Acme GmbH", "email": "billing@acme.de",
                "vat_id": "DE123456789",
                "address": { "street": "…", "zip": "10115", "city": "Berlin", "country": "DE" } },
  "lines": [{ "name": "askTheodor Pro — annual licence", "quantity": 1, "unit": "ANN",
              "unit_price_cents": 119000, "tax_rate": 19 }],
  "price_mode": "gross",
  "paid": { "method": "stripe", "reference": "pi_123" },
  "send_email": true
}
```

Idempotent on `source` + `external_id`: a retried webhook returns the same
invoice (`created: false`). Systems that cannot hold an API key can POST the
same body to `/api/plugin/finance/inbound/sale`, signed:

```
X-Finance-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(FINANCE_INBOUND_SECRET, "<t>.<raw body>")>
```

**Invoices another system issued** (the website's `ON-…` invoices): the other
system stays the issuer, Billing keeps a mirror so the VAT figures, DATEV, the
reports and the dashboard see every sale. Number, totals and PDF are kept as
issued (an imported document, like the Lexware import); a number already used
here is refused.

```http
POST /api/plugin/finance/documents/mirror        (API key, finance:write)
POST /api/plugin/finance/inbound/invoice         (signed, same body)

{
  "source": "ecws-website", "external_id": "<invoice uuid>",
  "kind": "invoice",                       // or "cancellation" + "cancels_external_id"
  "number": "ON-2026-00012", "issue_date": "2026-10-20",
  "service_date": "2026-10-20", "service_date_end": null,
  "tax_treatment": "domestic", "tax_rate": 19,  // reverse_charge_eu / third_country_service at 0
  "net_cents": 10000, "tax_cents": 1900, "gross_cents": 11900,
  "customer": { "company_name": "…", "name": "…", "email": "…", "vat_id": "…", "external_id": "<account id>",
                "address": { "street": "…", "zip": "…", "city": "…", "country": "DE" } },
  "lines": [{ "name": "…", "quantity": 1, "unit_net_cents": 10000 }],
  "paid": { "method": "card", "paid_at": "2026-10-20T10:00:00Z", "reference": "pi_…" },
  "pdf_base64": "JVBERi0…", "pdf_sha256": "…"
}
```

A cancellation becomes a credit note with its own number; the mirrored original
is marked cancelled, and what the customer paid shows as a refund owed until a
later delivery carries `paid` (the refund). Delivering the same document again
only adds what was missing (PDF, payment). The PDF must stay under 1.4 MB.
**Do not also send the same sale to `/sales`** — that would book it twice.

**Requests and orders** (the "Anfragen" inbox): contact and quote forms, the
cost calculator, orders and requests from a customer portal. Not bookkeeping —
a lead to answer. "→ Angebot" makes a contact and a quote draft from it.

```http
POST /api/plugin/finance/requests                (API key, finance:write)
POST /api/plugin/finance/inbound/request         (signed, same body)

{
  "source": "ecws-website", "external_id": "order:<uuid>",
  "kind": "order",           // order | request | inquiry | contact | quote | estimate
  "number": "EC-2026-00012", "status": "submitted", "created_at": "…",
  "subject": "…", "message": "…", "page": "/kontakt", "link": "https://…/admin/orders/…",
  "customer": { "name": "…", "company_name": "…", "email": "…", "phone": "…", "external_id": "…" },
  "items": [{ "name": "…", "quantity": 1, "unit_net_cents": 150000, "billing": "one_off" },
            { "name": "…", "quantity": 1, "unit_net_cents": null }],   // null = on request
  "net_cents": 150000, "tax_cents": 28500, "gross_cents": 178500, "tax_rate": 19,
  "extra": { "Budget": "5–10 k€" }
}
```

Again idempotent: a later delivery refreshes what the other system knows (its
status, items), never the inbox state, the note or the quote made here.
`GET /requests?state=open|new|in_progress|quoted|done|dismissed|all&q=`,
`PUT /requests/:id {state, note}`, `POST /requests/:id/quote`.

**AstroBaaS shop** — Settings → "Shop-Bestellungen automatisch abrechnen". With
it on, the module is core's **invoice issuer** `finance`
(`PLUGIN_HOOKS.INVOICE_ISSUERS`, see `lib/issuer.ts`):

- When core finalises an order's invoice record (on payment by default —
  Admin → Settings → Invoices, `invoice_record_on`), core claims the record and
  calls the module once. The module makes the invoice — finalized, and paid
  when the order is — and answers with its GoBD number, its archived PDF
  (`pdf.private_ref`, relative to the private uploads directory) and its id.
  The record carries that number; there is no second invoice and no second
  number.
- **Until core serves an issuer's PDF** (the core invoicing work that adds
  `pdf` / `number_source` to the issuer answer), core keeps only the number and
  renders its own record PDF with it. Then the archived finance PDF is the
  invoice, and the core record PDF is a second rendering carrying the same
  number. Do not send the core record PDF as the invoice before that change is
  in; send the finance one (Admin → Billing, or its portal link).
- The order's SALE is its first final invoice record (a draft that was
  cancelled never was one). A later final record is a staff correction after
  "credit in full": it is invoiced again with its own number, and paid with
  what the correction's credit note gave back (Verrechnung) — never booked as
  money received twice.
- Idempotent on the order: a retried payment webhook, the background retry,
  "Issue again" — each finds the invoice the first call made
  (`refs`: `shop:<order id>`).
- A refund (a credit-memo record) becomes a credit note against that invoice,
  with the refund booked as its payment.
- An order with no record (records "by hand only") is still invoiced when it is
  completed, under the same ref; a record made for it later is LINKED to that
  invoice, not issued again. Invoices from before this version are linked the
  same way — nothing to migrate.
- An order a record covers is never invoiced by the old path — also not when
  that record was issued elsewhere (the shop's POS) or by another issuer.
- With the switch off, the module is not an issuer at all (core keeps the
  switch as the setting `finance_shop_invoicing`), so it never competes with
  another issuer such as a myDATA pack.
- A refusal is shown on the record; fix the cause and press "Issue again".
  Nothing blocks the sale. The module refuses (it never assumes): an
  incomplete company profile; a record without a per-line VAT breakdown; a line
  marked tax-exempt; a line charged at 0 % with no reason on file (a
  Kleinunternehmer's sales are always § 19); a refund against an invoice
  already cancelled here (Storno).
- An EU business buyer (reverse charge on the record) is invoiced as an
  intra-Community supply of GOODS (Kz 41). A shop that sells services or
  downloads to EU businesses needs § 3a / Kz 21 instead — see the Steuerberater
  list below.

**Webhooks out** (Admin → Webhooks): `invoice.finalized`, `invoice.paid`,
`invoice.cancelled`, `invoice.dunned`, `credit_note.finalized`,
`quote.finalized`, `quote.accepted`, `quote.rejected`, `document.sent`,
`expense.created`.

**MCP** — `npx astrobaas-mcp` exposes `finance_*` tools (summary, documents,
payments, expenses, VAT report, bank matching, recurring, the requests inbox). Destructive tools
(finalize, cancel, send) say so in their descriptions so an agent confirms
first.

## Environment

| Variable | Purpose |
| --- | --- |
| `FINANCE_PUBLIC_URL` | Origin used in customer links (defaults to `SITE_URL`, then the request origin). |
| `FINANCE_INBOUND_SECRET` | Enables the signed `/inbound/sale`, `/inbound/invoice` and `/inbound/request` endpoints. |
| `PRIVATE_UPLOADS_DIR` | Where the GoBD archive lives (`<dir>/finance/`). **Back it up.** |

## Data and retention

**Nothing booked can be deleted.**
- Finalized invoices, credit notes and quotes, booked expenses, contacts (archive only) and bank transactions have no delete — only drafts do.
- A finalized document cannot be edited. It is corrected by credit note or Storno, and a Storno reverses exactly what was declared, including down-payment deductions and Skonto.
- A mistaken payment can be removed, and that removal is logged. The Skonto belonging to a payment goes with it. Storno offsets and their reversals cannot be removed.
- Every change goes into a hash-chained log.

**Files** (archived PDFs, XMLs, receipts) live under `<private uploads>/finance/`. They are content-addressed and write-once, with a SHA-256 check on every read. Invoices and receipts must be kept 8 years (§ 147 AO as amended 2025).

**Backups:**
- The site backup (Admin → Tools → Backup, and the automatic off-site backup) carries the database *and* `finance/`.
- A restore brings back missing archive files and never overwrites an existing one.
- Settings → Datensicherheit offers:
  - **Integrität prüfen:** every issued number has its document, archived files exist and match their checksums, finalized content is unchanged, payments add up, bank assignments are backed by payments, and the log chain is intact.
  - **Komplettexport:** every record as JSON plus every archived file, with checksums. Keep a copy on a disk you own.

The integrity check is also available as `GET /api/plugin/finance/integrity` and the MCP tool `finance_integrity_check`.

## Verified against

Repeatable, in the test suite (`node tests/finance-validators.test.mjs`, part of
`npm run test:unit`; both validators are dev-only, zero-dependency JavaScript):

- XML: `@attestwire/en16931` 0.14.1 (EN 16931 core + XRechnung 3.0 CIUS, BR-DE-*,
  code lists) on documents the module itself made — the XRechnung XML, and the
  XML pulled out of the archived ZUGFeRD PDF: domestic 19 % + 7 %, XRechnung
  with Leitweg-ID, line discount + Skonto, EU reverse charge, intra-Community
  supply, third-country service, gross prices, down-payment (326) and final
  invoice with prepaid amount, a shop sale and a shop refund credit note (the
  issuer path), a Storno credit note, Kleinunternehmer. 0 errors, 0 warnings
  (October 2026). It found one real defect, now fixed: a seller with only a
  Steuernummer made a ZUGFeRD that fails BR-CO-26; such documents are now
  issued as plain PDFs.
- DATEV: `@seamless-engineering/datev-extf` 0.1.0 on the module's own EXTF
  export (route `/export/datev`), SKR03 and SKR04, with revenue, payment,
  expense and reverse-charge bookings — 0 findings.

Not verified here:

- **PDF/A-3b** conformance of the PDF container. It needs veraPDF (Java), which
  does not run in this test suite. Run it once on the production server against
  an archived invoice, and do not claim conformance before it passes:

  ```sh
  # veraPDF CLI (https://verapdf.org/software/, Java 11+)
  verapdf --flavour 3b --format text "$PRIVATE_UPLOADS_DIR"/finance/2026/fa_*.pdf
  ```

  Every file must report `PASS`. (The archived PDFs are the files under
  `<private uploads>/finance/<year>/`; `GET /api/plugin/finance/documents/<id>/pdf`
  serves the same bytes.)
- Earlier, out of band: the `factur-x` Python library (CEN XSD + EN 16931
  schematron) on the same document kinds.

## Known limits

- Intra-Community **acquisitions** of goods (supplier invoices with category
  K) are not declared in the UStVA (Kz 89/93 and 61). An imported e-invoice of
  that kind is flagged on the expense; book it with the Steuerberater.
- One document language per company; contacts have no language of their own.
- Document numbers and customer/supplier numbers are claimed atomically
  across processes; other bookkeeping writes (a payment on one invoice from two
  replicas at the same instant, attaching a receipt twice at once) are
  serialised per process only. One app process is the supported setup for this
  module.
- The admin screens are German only (documents, emails and the portal follow
  the document language).
- No admin screen yet for: manual bank lines (`POST /bank/accounts/:id/transactions`),
  reading the change log (`GET /log`; the verify button checks the current year),
  the Lexware import's options, and a recurring template's title/intro/closing/price
  mode (all available through the API).

## Things to confirm with the Steuerberater

- BU key for reverse-charge purchases (default `94`, override `bu:rc19`).
- Kleinunternehmer revenue account (`rev:small_business`: 8192 / 4184 in 2026 charts).
- Whether personal accounts (Debitoren/Kreditoren) or collective accounts are wanted.
- The UStVA Kennzahlen mapping against the current year's form.
- Down-payment invoices are booked as revenue when issued; under balance-sheet
  accounting the Steuerberater may prefer *erhaltene Anzahlungen* (1718 / 3272).
- Skonto accounts (`rev:discount:19`, `rev:discount:7`, `rev:discount:0`) — and
  whether Skonto on intra-Community / reverse-charge sales should go to the
  dedicated tax-free Skonto accounts instead.
- The BU key for a reverse-charge purchase at **7 %**: the export uses the 19 %
  key (94) and warns on every such line.
- Intra-Community acquisitions of goods (Kz 89/93, 61): accounts and BU keys,
  before the module declares them.
- Voided Lexware invoices: they are imported as cancelled but still counted;
  whether Lexware also hands over a correction voucher for them decides whether
  they should be.
- When the shop's invoice is issued: on payment (core's default) or on shipping
  (`invoice_record_on`).
- Shop sales to EU businesses: intra-Community supply of goods (Kz 41, the
  default) — or, for services and downloads, § 3a (Kz 21).

## Owner decisions

- An English admin UI. The README promised German/English; documents, emails
  and the portal are now English when the document language is, the admin
  screens are not.
- Merge order with core invoicing: until core serves an issuer's PDF, the
  shop's record PDF is a second rendering with the finance number (see above).
