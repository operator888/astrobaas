/**
 * Every built-in word the transactional emails use, in every bundled language.
 *
 * ## One module, on purpose
 *
 * The English used to be scattered through six builders, which is why a Greek
 * shop could not get a Greek confirmation: there was no one place to put the
 * Greek. Now the builders hold no prose at all — they ask this module for it,
 * by the email's language (lib/email-locale.ts), and the type below makes a
 * missing translation a compile error rather than a silently English line in
 * an otherwise Greek email.
 *
 * Two kinds of text live here:
 *
 * - `TEMPLATE_DEFAULTS` — the built-in subject and body of each editable
 *   template, per language. This is what "reset to default" goes back to, and
 *   what an install that never edits anything sends.
 * - `EMAIL_STRINGS` — the words INSIDE the code-rendered blocks
 *   (`{{order_totals}}`, `{{next_step}}`, …) and in the emails that are not
 *   editable. An operator rewords the prose around a block; the block itself
 *   is rendered by code, so a total cannot be retyped wrong.
 *
 * ## Tone
 *
 * Greek uses the polite plural (σας) throughout, and German the formal Sie.
 * English keeps the exact sentences it has always had, so an install that
 * changes nothing reads as before.
 */
import type { BundledEmailLocale } from '../email-locale';

export interface TemplateText {
  subject: string;
  body: string;
}

export interface EmailStrings {
  /** Shown where the shop has no title configured: the customer's emails. */
  fallbackShop: string;
  /** The same, in an email to the shop's own staff. */
  fallbackOwnerShop: string;
  /** A line item with no name. */
  item: string;
  /** Footer line of every customer email. */
  replyNote: string;
  /** Prefix for an admin "send test" subject. */
  testPrefix: string;

  /* ---- {{next_step}} ---- */
  nextPaid: string;
  nextCod: string;
  nextBankWithDetails: string;
  nextBankNoDetails: string;
  nextOther: string;

  /* ---- {{payment_instructions}} ---- */
  paymentDetails: string;
  reference: string;

  /* ---- {{order_totals}} ---- */
  subtotal: string;
  discount: string;
  shipping: string;
  vat: string;
  vatIncluded: string;
  total: string;

  /* ---- {{receipt_link}} / {{downloads}} ---- */
  receiptText: string;
  receiptButton: string;
  downloadsLine: string;
  downloadsText: string;
  downloadsButton: string;

  /* ---- owner's new-order notice ---- */
  ownerPayment: string;
  ownerCustomer: string;
  ownerPlaced: string;
  ownerNoItems: string;
  ownerOpenText: string;
  ownerOpenButton: string;
  ownerNotPaidLead: string;
  ownerNotPaidRest: string;
  paymentState: Record<'paid' | 'pending' | 'unpaid' | 'failed' | 'refunded', string>;

  /* ---- shipped ---- */
  carrier: string;
  trackingNumber: string;
  trackText: string;
  trackButton: string;

  /* ---- downloads ready ---- */
  downloadsResend: string;
  downloadsFromReceipt: string;
  downloadsButtonFiles: string;
  downloadsPerFile: (n: number) => string;
  downloadsUntil: (date: string) => string;

  /* ---- unpaid-order reminder (built-in body) ---- */
  recoveryLead: (number: string) => string;
  recoveryCancelTomorrow: string;
  recoveryCancelInDays: (days: number) => string;

  /* ---- back in stock (built-in body) ---- */
  stockBack: (product: string) => string;
  stockBackButton: string;

  /* ---- needs refund (owner alarm, built-in) ---- */
  refundSubject: (shop: string, number: string) => string;
  refundLead: (number: string, amount: string, provider: string) => string;
  refundWhy: string;
  refundAction: string;

  /* ---- {{expires_in}} for the sign-in emails ---- */
  oneHour: string;
  fifteenMinutes: string;
}

const en: EmailStrings = {
  fallbackShop: 'Your order',
  fallbackOwnerShop: 'Your shop',
  item: 'item',
  replyNote: 'If you have any questions, simply reply to this email.',
  testPrefix: '[Test]',

  nextPaid: 'We have your payment and are preparing your order.',
  nextCod: 'You will pay when the order is delivered.',
  nextBankWithDetails: 'Your order is reserved. Transfer the total using the details below, quoting the order number, and we will ship as soon as it arrives.',
  // The honest line when the shop has not configured its bank details:
  // promising details that are not in the email would be worse than admitting
  // a person has to follow up.
  nextBankNoDetails: 'Your order is reserved. We will contact you with payment details shortly.',
  nextOther: 'Your order is reserved. We will confirm as soon as the payment is settled.',

  paymentDetails: 'Payment details',
  reference: 'Reference',

  subtotal: 'Subtotal',
  discount: 'Discount',
  shipping: 'Shipping',
  vat: 'VAT',
  vatIncluded: 'Includes VAT',
  total: 'Total',

  receiptText: 'Your receipt',
  receiptButton: 'View your receipt',
  downloadsLine: 'Your downloads will be on your receipt page as soon as your payment is confirmed.',
  downloadsText: 'Downloads',
  downloadsButton: 'Your downloads',

  ownerPayment: 'Payment',
  ownerCustomer: 'Customer',
  ownerPlaced: 'Placed',
  ownerNoItems: '(none recorded)',
  ownerOpenText: 'Open it',
  ownerOpenButton: 'Open this order in the admin',
  ownerNotPaidLead: 'This order is not marked paid.',
  ownerNotPaidRest: 'Confirm the payment before you ship it.',
  paymentState: {
    paid: 'PAID',
    pending: 'awaiting confirmation',
    unpaid: 'NOT YET PAID',
    failed: 'payment failed',
    refunded: 'refunded',
  },

  carrier: 'Carrier',
  trackingNumber: 'Tracking number',
  trackText: 'Track it',
  trackButton: 'Track your parcel',

  downloadsResend: 'As you asked, we are sending your downloads again.',
  downloadsFromReceipt: 'Download them from your receipt',
  downloadsButtonFiles: 'Download your files',
  downloadsPerFile: (n) => `${n} download${n === 1 ? '' : 's'} per file`,
  downloadsUntil: (date) => `until ${date}`,

  recoveryLead: (n) => `Your order ${n} is still waiting for payment.`,
  recoveryCancelTomorrow: 'If it is not paid, the order will be cancelled tomorrow and the items released.',
  recoveryCancelInDays: (d) => `If it is not paid, the order will be cancelled in ${d} days and the items released.`,

  stockBack: (p) => `${p} is back in stock.`,
  stockBackButton: 'View it',

  refundSubject: (shop, n) => `${shop} — action needed: order ${n} was paid after it was cancelled`,
  refundLead: (n, amount, provider) => `Order ${n} was PAID (${amount}${provider ? ` via ${provider}` : ''}) after it had been cancelled,`,
  refundWhy: 'and its items have since been sold, so it could not be reopened.',
  refundAction: 'Nothing will be shipped for it. Refund the payment, or restock the items and reopen the order.',

  oneHour: 'one hour',
  fifteenMinutes: '15 minutes',
};

const el: EmailStrings = {
  fallbackShop: 'Η παραγγελία σας',
  fallbackOwnerShop: 'Το κατάστημά σας',
  item: 'προϊόν',
  replyNote: 'Για οποιαδήποτε απορία, απαντήστε απλώς σε αυτό το email.',
  testPrefix: '[Δοκιμή]',

  nextPaid: 'Έχουμε λάβει την πληρωμή σας και ετοιμάζουμε την παραγγελία σας.',
  nextCod: 'Θα πληρώσετε κατά την παράδοση της παραγγελίας σας.',
  nextBankWithDetails: 'Η παραγγελία σας έχει καταχωριστεί. Παρακαλούμε καταθέστε το συνολικό ποσό στον λογαριασμό που θα βρείτε παρακάτω, αναγράφοντας τον αριθμό της παραγγελίας ως αιτιολογία. Θα σας την αποστείλουμε μόλις λάβουμε την πληρωμή.',
  nextBankNoDetails: 'Η παραγγελία σας έχει καταχωριστεί. Θα επικοινωνήσουμε σύντομα μαζί σας με τα στοιχεία πληρωμής.',
  nextOther: 'Η παραγγελία σας έχει καταχωριστεί. Θα σας ενημερώσουμε μόλις ολοκληρωθεί η πληρωμή.',

  paymentDetails: 'Στοιχεία πληρωμής',
  reference: 'Αιτιολογία',

  subtotal: 'Υποσύνολο',
  discount: 'Έκπτωση',
  shipping: 'Μεταφορικά',
  vat: 'ΦΠΑ',
  vatIncluded: 'Συμπεριλαμβάνεται ΦΠΑ',
  total: 'Σύνολο',

  receiptText: 'Η απόδειξή σας',
  receiptButton: 'Δείτε την απόδειξή σας',
  downloadsLine: 'Τα αρχεία σας θα είναι διαθέσιμα στη σελίδα της απόδειξής σας μόλις επιβεβαιωθεί η πληρωμή σας.',
  downloadsText: 'Αρχεία',
  downloadsButton: 'Τα αρχεία σας',

  ownerPayment: 'Πληρωμή',
  ownerCustomer: 'Πελάτης',
  ownerPlaced: 'Ημερομηνία',
  ownerNoItems: '(δεν καταγράφηκαν προϊόντα)',
  ownerOpenText: 'Προβολή παραγγελίας',
  ownerOpenButton: 'Ανοίξτε την παραγγελία στη διαχείριση',
  ownerNotPaidLead: 'Η παραγγελία δεν έχει σημειωθεί ως εξοφλημένη.',
  ownerNotPaidRest: 'Επιβεβαιώστε την πληρωμή πριν την αποστείλετε.',
  // Greek capitals drop the accent: ΕΞΟΦΛΗΜΕΝΗ, not ΕΞΟΦΛΗΜΈΝΗ.
  paymentState: {
    paid: 'ΕΞΟΦΛΗΜΕΝΗ',
    pending: 'αναμένει επιβεβαίωση',
    unpaid: 'ΑΝΕΞΟΦΛΗΤΗ',
    failed: 'η πληρωμή απέτυχε',
    refunded: 'έγινε επιστροφή χρημάτων',
  },

  carrier: 'Μεταφορική εταιρεία',
  trackingNumber: 'Αριθμός αποστολής',
  trackText: 'Παρακολούθηση',
  trackButton: 'Παρακολουθήστε το δέμα σας',

  downloadsResend: 'Όπως ζητήσατε, σας στέλνουμε ξανά τα αρχεία σας.',
  downloadsFromReceipt: 'Κατεβάστε τα από την απόδειξή σας',
  downloadsButtonFiles: 'Κατεβάστε τα αρχεία σας',
  downloadsPerFile: (n) => `${n} ${n === 1 ? 'λήψη' : 'λήψεις'} ανά αρχείο`,
  downloadsUntil: (date) => `έως ${date}`,

  recoveryLead: (n) => `Η παραγγελία σας ${n} αναμένει ακόμη την πληρωμή σας.`,
  recoveryCancelTomorrow: 'Αν δεν πληρωθεί, η παραγγελία θα ακυρωθεί αύριο και τα προϊόντα θα διατεθούν ξανά.',
  recoveryCancelInDays: (d) => `Αν δεν πληρωθεί, η παραγγελία θα ακυρωθεί σε ${d} ημέρες και τα προϊόντα θα διατεθούν ξανά.`,

  stockBack: (p) => `Ξανά διαθέσιμο: ${p}.`,
  stockBackButton: 'Δείτε το προϊόν',

  refundSubject: (shop, n) => `${shop} — απαιτείται ενέργεια: η παραγγελία ${n} πληρώθηκε μετά την ακύρωσή της`,
  refundLead: (n, amount, provider) => `Η παραγγελία ${n} ΠΛΗΡΩΘΗΚΕ (${amount}${provider ? ` μέσω ${provider}` : ''}) αφού είχε ακυρωθεί,`,
  refundWhy: 'και τα προϊόντα της έχουν στο μεταξύ πωληθεί, οπότε δεν ήταν δυνατό να ανοίξει ξανά.',
  refundAction: 'Δεν θα αποσταλεί τίποτα για αυτήν. Επιστρέψτε την πληρωμή ή αναπληρώστε το απόθεμα και ανοίξτε ξανά την παραγγελία.',

  oneHour: 'μία ώρα',
  fifteenMinutes: '15 λεπτά',
};

const de: EmailStrings = {
  fallbackShop: 'Ihre Bestellung',
  fallbackOwnerShop: 'Ihr Shop',
  item: 'Artikel',
  replyNote: 'Bei Fragen antworten Sie einfach auf diese E-Mail.',
  testPrefix: '[Test]',

  nextPaid: 'Wir haben Ihre Zahlung erhalten und bereiten Ihre Bestellung vor.',
  nextCod: 'Sie bezahlen bei Lieferung der Bestellung.',
  nextBankWithDetails: 'Ihre Bestellung ist reserviert. Bitte überweisen Sie den Gesamtbetrag mit den unten stehenden Angaben und geben Sie die Bestellnummer als Verwendungszweck an. Wir versenden, sobald die Zahlung eingegangen ist.',
  nextBankNoDetails: 'Ihre Bestellung ist reserviert. Wir melden uns in Kürze mit den Zahlungsdaten bei Ihnen.',
  nextOther: 'Ihre Bestellung ist reserviert. Wir melden uns, sobald die Zahlung eingegangen ist.',

  paymentDetails: 'Zahlungsdaten',
  reference: 'Verwendungszweck',

  subtotal: 'Zwischensumme',
  discount: 'Rabatt',
  shipping: 'Versand',
  vat: 'MwSt.',
  vatIncluded: 'Enthaltene MwSt.',
  total: 'Gesamtsumme',

  receiptText: 'Ihr Beleg',
  receiptButton: 'Beleg ansehen',
  downloadsLine: 'Ihre Downloads stehen auf Ihrer Belegseite bereit, sobald Ihre Zahlung bestätigt ist.',
  downloadsText: 'Downloads',
  downloadsButton: 'Ihre Downloads',

  ownerPayment: 'Zahlung',
  ownerCustomer: 'Kunde',
  ownerPlaced: 'Eingegangen',
  ownerNoItems: '(keine erfasst)',
  ownerOpenText: 'Öffnen',
  ownerOpenButton: 'Bestellung in der Verwaltung öffnen',
  ownerNotPaidLead: 'Diese Bestellung ist nicht als bezahlt markiert.',
  ownerNotPaidRest: 'Prüfen Sie den Zahlungseingang, bevor Sie sie versenden.',
  paymentState: {
    paid: 'BEZAHLT',
    pending: 'wartet auf Bestätigung',
    unpaid: 'NOCH NICHT BEZAHLT',
    failed: 'Zahlung fehlgeschlagen',
    refunded: 'erstattet',
  },

  carrier: 'Versanddienstleister',
  trackingNumber: 'Sendungsnummer',
  trackText: 'Sendung verfolgen',
  trackButton: 'Paket verfolgen',

  downloadsResend: 'Wie gewünscht senden wir Ihnen Ihre Downloads noch einmal.',
  downloadsFromReceipt: 'Laden Sie sie über Ihren Beleg herunter',
  downloadsButtonFiles: 'Dateien herunterladen',
  downloadsPerFile: (n) => `${n} ${n === 1 ? 'Download' : 'Downloads'} pro Datei`,
  downloadsUntil: (date) => `bis ${date}`,

  recoveryLead: (n) => `Ihre Bestellung ${n} wartet noch auf Ihre Zahlung.`,
  recoveryCancelTomorrow: 'Wenn sie nicht bezahlt wird, wird die Bestellung morgen storniert und die Artikel werden freigegeben.',
  recoveryCancelInDays: (d) => `Wenn sie nicht bezahlt wird, wird die Bestellung in ${d} Tagen storniert und die Artikel werden freigegeben.`,

  stockBack: (p) => `Wieder auf Lager: ${p}.`,
  stockBackButton: 'Zum Produkt',

  refundSubject: (shop, n) => `${shop} — Handlungsbedarf: Bestellung ${n} wurde nach der Stornierung bezahlt`,
  refundLead: (n, amount, provider) => `Bestellung ${n} wurde BEZAHLT (${amount}${provider ? ` über ${provider}` : ''}), nachdem sie storniert worden war,`,
  refundWhy: 'und ihre Artikel sind inzwischen verkauft, daher konnte sie nicht wieder geöffnet werden.',
  refundAction: 'Für diese Bestellung wird nichts versendet. Erstatten Sie die Zahlung oder füllen Sie den Bestand auf und öffnen Sie die Bestellung erneut.',

  oneHour: 'eine Stunde',
  fifteenMinutes: '15 Minuten',
};

export const EMAIL_STRINGS: Readonly<Record<BundledEmailLocale, EmailStrings>> = { en, el, de };

/**
 * The bundled language a tag is written in: the tag itself, else its base
 * language (`el-GR` → `el`), else `undefined`. A site configured with a
 * region tag must not get English when Greek ships.
 */
export function bundledLanguage(locale: string | null | undefined, has: (l: string) => boolean): string | undefined {
  const tag = String(locale ?? '');
  if (has(tag)) return tag;
  const base = tag.split('-')[0];
  return base && has(base) ? base : undefined;
}

/** The strings for a language; English for one with no built-in wording. */
export function emailStrings(locale: string | null | undefined): EmailStrings {
  const all = EMAIL_STRINGS as Record<string, EmailStrings>;
  const l = bundledLanguage(locale, (x) => x in all);
  return l ? all[l] : en;
}

/* ------------------------------------------------------------------ *
 * Built-in template wording
 * ------------------------------------------------------------------ */

/**
 * Built-in subject and body of every editable template, per language.
 *
 * English is required for every template (it is the last fallback); a
 * language missing here falls back to English for that template.
 *
 * `submission_notice` has English only: its `{{what}}` value ("contact
 * message") is produced in English by the forms code, and a Greek sentence
 * wrapped around an English noun reads worse than an English one. A shop can
 * still store its own Greek version.
 */
export const TEMPLATE_DEFAULTS: Readonly<Record<string, Partial<Record<BundledEmailLocale, TemplateText>> & { en: TemplateText }>> = {
  order_confirmation: {
    en: {
      subject: '{{site_title}} — order {{order_number}}',
      body: [
        'Hello {{customer_name}},',
        '',
        'Thank you for your order.',
        '',
        'Order number: {{order_number}}',
        'Date: {{order_date}}',
        '',
        '{{order_lines}}',
        '',
        '{{order_totals}}',
        '',
        '{{next_step}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{downloads}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
    el: {
      subject: '{{site_title}} — παραγγελία {{order_number}}',
      body: [
        'Γεια σας {{customer_name}},',
        '',
        'Σας ευχαριστούμε για την παραγγελία σας.',
        '',
        'Αριθμός παραγγελίας: {{order_number}}',
        'Ημερομηνία: {{order_date}}',
        '',
        '{{order_lines}}',
        '',
        '{{order_totals}}',
        '',
        '{{next_step}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{downloads}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
    de: {
      subject: '{{site_title}} — Bestellung {{order_number}}',
      body: [
        'Guten Tag {{customer_name}},',
        '',
        'vielen Dank für Ihre Bestellung.',
        '',
        'Bestellnummer: {{order_number}}',
        'Datum: {{order_date}}',
        '',
        '{{order_lines}}',
        '',
        '{{order_totals}}',
        '',
        '{{next_step}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{downloads}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
  },

  sale_notify: {
    en: {
      subject: '{{site_title}}: new order {{order_number}} — {{order_total}} ({{payment_state}})',
      body: [
        'New order {{order_number}}',
        '',
        '{{order_summary}}',
        '',
        'Items:',
        '{{order_lines}}',
        '',
        '{{admin_link}}',
        '',
        '{{payment_warning}}',
      ].join('\n'),
    },
    el: {
      subject: '{{site_title}}: νέα παραγγελία {{order_number}} — {{order_total}} ({{payment_state}})',
      body: [
        'Νέα παραγγελία {{order_number}}',
        '',
        '{{order_summary}}',
        '',
        'Προϊόντα:',
        '{{order_lines}}',
        '',
        '{{admin_link}}',
        '',
        '{{payment_warning}}',
      ].join('\n'),
    },
    de: {
      subject: '{{site_title}}: neue Bestellung {{order_number}} — {{order_total}} ({{payment_state}})',
      body: [
        'Neue Bestellung {{order_number}}',
        '',
        '{{order_summary}}',
        '',
        'Artikel:',
        '{{order_lines}}',
        '',
        '{{admin_link}}',
        '',
        '{{payment_warning}}',
      ].join('\n'),
    },
  },

  order_shipped: {
    en: {
      subject: '{{site_title}} — order {{order_number}} is on its way',
      body: [
        'Hello {{customer_name}},',
        '',
        'Your order {{order_number}} is on its way.',
        '',
        '{{tracking}}',
        '',
        '{{order_lines}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
    el: {
      subject: '{{site_title}} — η παραγγελία {{order_number}} έχει αποσταλεί',
      body: [
        'Γεια σας {{customer_name}},',
        '',
        'Η παραγγελία σας {{order_number}} έχει αποσταλεί.',
        '',
        '{{tracking}}',
        '',
        '{{order_lines}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
    de: {
      subject: '{{site_title}} — Bestellung {{order_number}} ist unterwegs',
      body: [
        'Guten Tag {{customer_name}},',
        '',
        'Ihre Bestellung {{order_number}} ist unterwegs.',
        '',
        '{{tracking}}',
        '',
        '{{order_lines}}',
        '',
        '{{receipt_link}}',
      ].join('\n'),
    },
  },

  downloads_ready: {
    en: {
      subject: '{{site_title}} — your downloads for order {{order_number}}',
      body: [
        '{{resend_note}}',
        '',
        'Your downloads for order {{order_number}} are ready.',
        '',
        '{{downloads_list}}',
        '',
        '{{download_link}}',
        '',
        'Each link there is valid for a limited time; open the receipt again for fresh ones.',
      ].join('\n'),
    },
    el: {
      subject: '{{site_title}} — τα αρχεία σας για την παραγγελία {{order_number}}',
      body: [
        '{{resend_note}}',
        '',
        'Τα αρχεία σας για την παραγγελία {{order_number}} είναι έτοιμα.',
        '',
        '{{downloads_list}}',
        '',
        '{{download_link}}',
        '',
        'Κάθε σύνδεσμος εκεί ισχύει για περιορισμένο χρόνο· ανοίξτε ξανά την απόδειξη για να λάβετε νέους.',
      ].join('\n'),
    },
    de: {
      subject: '{{site_title}} — Ihre Downloads zur Bestellung {{order_number}}',
      body: [
        '{{resend_note}}',
        '',
        'Ihre Downloads zur Bestellung {{order_number}} sind bereit.',
        '',
        '{{downloads_list}}',
        '',
        '{{download_link}}',
        '',
        'Jeder Link dort ist nur begrenzt gültig; öffnen Sie den Beleg erneut, um neue zu erhalten.',
      ].join('\n'),
    },
  },

  stock_back: {
    en: {
      subject: '{{site_title}} — {{product_name}} is back in stock',
      body: ['{{product_name}} is back in stock.', '', '{{product_url}}', '', '{{site_title}}'].join('\n'),
    },
    el: {
      subject: '{{site_title}} — ξανά διαθέσιμο: {{product_name}}',
      body: ['Ξανά διαθέσιμο: {{product_name}}.', '', '{{product_url}}', '', '{{site_title}}'].join('\n'),
    },
    de: {
      subject: '{{site_title}} — wieder auf Lager: {{product_name}}',
      body: ['Wieder auf Lager: {{product_name}}.', '', '{{product_url}}', '', '{{site_title}}'].join('\n'),
    },
  },

  order_recovery: {
    en: {
      subject: '{{site_title}} — your order {{order_number}} is waiting',
      body: [
        'Your order {{order_number}} is still waiting for payment.',
        '',
        'Total: {{order_total}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{site_title}}',
      ].join('\n'),
    },
    el: {
      subject: '{{site_title}} — η παραγγελία σας {{order_number}} αναμένει πληρωμή',
      body: [
        'Η παραγγελία σας {{order_number}} αναμένει ακόμη την πληρωμή σας.',
        '',
        'Σύνολο: {{order_total}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{site_title}}',
      ].join('\n'),
    },
    de: {
      subject: '{{site_title}} — Ihre Bestellung {{order_number}} wartet auf Zahlung',
      body: [
        'Ihre Bestellung {{order_number}} wartet noch auf Ihre Zahlung.',
        '',
        'Gesamtsumme: {{order_total}}',
        '',
        '{{payment_instructions}}',
        '',
        '{{site_title}}',
      ].join('\n'),
    },
  },

  password_reset: {
    en: {
      subject: 'Reset your {{site_title}} password',
      body: [
        'Somebody asked to reset the password for this account.',
        '',
        '{{reset_link}}',
        '',
        'The link works for {{expires_in}}. If it was not you, ignore this email — nothing has changed.',
      ].join('\n'),
    },
    el: {
      subject: 'Επαναφορά κωδικού πρόσβασης για {{site_title}}',
      body: [
        'Λάβαμε αίτημα επαναφοράς του κωδικού πρόσβασης για αυτόν τον λογαριασμό.',
        '',
        '{{reset_link}}',
        '',
        'Ο σύνδεσμος ισχύει για {{expires_in}}. Αν δεν κάνατε εσείς το αίτημα, αγνοήστε αυτό το email — δεν έχει αλλάξει τίποτα.',
      ].join('\n'),
    },
    de: {
      subject: 'Passwort für {{site_title}} zurücksetzen',
      body: [
        'Jemand hat angefordert, das Passwort für dieses Konto zurückzusetzen.',
        '',
        '{{reset_link}}',
        '',
        'Der Link ist {{expires_in}} gültig. Wenn Sie das nicht waren, ignorieren Sie diese E-Mail — es wurde nichts geändert.',
      ].join('\n'),
    },
  },

  magic_link: {
    en: {
      subject: 'Your sign-in link',
      body: [
        'Here is your link to sign in to {{site_title}}:',
        '',
        '{{sign_in_link}}',
        '',
        'It works once, for {{expires_in}}. If you did not ask for it, ignore this email.',
      ].join('\n'),
    },
    el: {
      subject: 'Ο σύνδεσμος εισόδου σας',
      body: [
        'Ορίστε ο σύνδεσμος για να συνδεθείτε στο {{site_title}}:',
        '',
        '{{sign_in_link}}',
        '',
        'Ισχύει μία φορά, για {{expires_in}}. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το email.',
      ].join('\n'),
    },
    de: {
      subject: 'Ihr Anmeldelink',
      body: [
        'Hier ist Ihr Link zur Anmeldung bei {{site_title}}:',
        '',
        '{{sign_in_link}}',
        '',
        'Er funktioniert einmal und ist {{expires_in}} gültig. Wenn Sie ihn nicht angefordert haben, ignorieren Sie diese E-Mail.',
      ].join('\n'),
    },
  },

  newsletter_confirm: {
    en: {
      subject: 'Confirm your subscription to {{site_title}}',
      body: [
        'Please confirm you want to receive emails from {{site_title}}:',
        '',
        '{{confirm_link}}',
        '',
        'If you did not ask for this, ignore this email and you will not hear from us again.',
      ].join('\n'),
    },
    el: {
      subject: 'Επιβεβαιώστε την εγγραφή σας στο {{site_title}}',
      body: [
        'Παρακαλούμε επιβεβαιώστε ότι θέλετε να λαμβάνετε email από το {{site_title}}:',
        '',
        '{{confirm_link}}',
        '',
        'Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το email· δεν θα λάβετε άλλα μηνύματα από εμάς.',
      ].join('\n'),
    },
    de: {
      subject: 'Bestätigen Sie Ihr Abonnement bei {{site_title}}',
      body: [
        'Bitte bestätigen Sie, dass Sie E-Mails von {{site_title}} erhalten möchten:',
        '',
        '{{confirm_link}}',
        '',
        'Wenn Sie das nicht angefordert haben, ignorieren Sie diese E-Mail — Sie hören dann nicht wieder von uns.',
      ].join('\n'),
    },
  },

  submission_notice: {
    en: {
      subject: 'New {{what}} on your site',
      body: [
        'Somebody sent a {{what}} through {{site_title}}.',
        '',
        '{{admin_link}}',
        '',
        'The message itself is not included here on purpose — it is in the admin, where access is controlled.',
      ].join('\n'),
    },
  },
};
