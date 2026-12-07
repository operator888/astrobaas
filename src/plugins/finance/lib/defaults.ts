import type { CompanyProfile, FinanceSettings } from './types';
import { DEFAULT_SERIES } from './numbering';

export const DEFAULT_COMPANY: CompanyProfile = {
  name: '', street: '', zip: '', city: '', country: 'DE', email: '', phone: '', contact_person: '',
  small_business: false, vat_basis: 'soll', chart: 'SKR03', fiscal_year_start_month: 1,
  default_payment_days: 14, default_currency: 'EUR', document_language: 'de', accent_color: '#1d4ed8',
};

export const DEFAULT_SETTINGS: FinanceSettings = {
  series: DEFAULT_SERIES,
  texts: {
    invoice_intro: 'Vielen Dank für Ihren Auftrag. Wir berechnen Ihnen folgende Leistungen:',
    invoice_closing: 'Mit freundlichen Grüßen',
    quote_intro: 'Gerne unterbreiten wir Ihnen folgendes Angebot:',
    quote_closing: 'Wir freuen uns auf Ihre Rückmeldung.',
    credit_note_intro: 'Hiermit korrigieren wir die unten genannte Rechnung wie folgt:',
    email_subject: '{type} {number} von {company}',
    email_body: 'Guten Tag,\n\nanbei erhalten Sie {type} {number} über {amount}.\n\nSie können das Dokument auch hier abrufen:\n{link}\n\nMit freundlichen Grüßen\n{company}',
  },
  dunning: {
    level_days: [7, 21, 35],
    fees_cents: [0, 500, 1000],
    titles: ['Zahlungserinnerung', '1. Mahnung', '2. Mahnung'],
    texts: [
      'sicher ist es Ihrer Aufmerksamkeit entgangen: Für die unten aufgeführte Rechnung konnten wir bisher keinen Zahlungseingang feststellen. Bitte überweisen Sie den offenen Betrag bis zum {pay_by}. Sollte sich Ihre Zahlung mit diesem Schreiben überschnitten haben, betrachten Sie es bitte als gegenstandslos.',
      'leider konnten wir trotz unserer Zahlungserinnerung bisher keinen Zahlungseingang feststellen. Wir bitten Sie, den offenen Betrag zuzüglich Mahngebühr bis zum {pay_by} zu überweisen.',
      'trotz wiederholter Aufforderung ist der unten aufgeführte Betrag weiterhin offen. Bitte begleichen Sie ihn bis spätestens {pay_by}. Andernfalls sehen wir uns gezwungen, weitere Schritte einzuleiten.',
    ],
    charge_interest: false,
    // Basiszinssatz §247 BGB — changes every 1 January and 1 July; keep it current.
    base_rate_percent: 1.52,
  },
  auto_invoice_shop_orders: false,
  auto_run_recurring: true,
  account_overrides: {},
  datev_use_personal_accounts: true,
  next_debitor: 10001,
  next_kreditor: 70001,
};

/**
 * The same default texts in English. A text still EQUAL to its German default
 * was never edited, so a company whose documents are in English gets this one
 * instead (see `textsFor`). A text the operator changed is used as written —
 * in whatever language they wrote it.
 */
export const DEFAULT_TEXTS_EN: FinanceSettings['texts'] = {
  invoice_intro: 'Thank you for your order. We invoice the following:',
  invoice_closing: 'Kind regards',
  quote_intro: 'We are pleased to offer you the following:',
  quote_closing: 'We look forward to hearing from you.',
  credit_note_intro: 'We hereby correct the invoice below as follows:',
  email_subject: '{type} {number} from {company}',
  email_body: 'Hello,\n\nplease find attached {type} {number} for {amount}.\n\nYou can also view the document here:\n{link}\n\nKind regards\n{company}',
};

export const DEFAULT_DUNNING_EN: Pick<FinanceSettings['dunning'], 'titles' | 'texts'> = {
  titles: ['Payment reminder', 'First reminder', 'Final reminder'],
  texts: [
    'perhaps this has escaped your attention: we have not yet received payment for the invoice listed below. Please transfer the open amount by {pay_by}. If your payment has crossed with this letter, please disregard it.',
    'despite our payment reminder we have not yet received your payment. Please transfer the open amount plus the reminder fee by {pay_by}.',
    'despite repeated requests the amount listed below is still outstanding. Please settle it by {pay_by} at the latest. Otherwise we will have to take further steps.',
  ],
};

/** The texts for a document language: German defaults that were never edited become English for `en`. */
export function textsFor(lang: 'de' | 'en' | undefined, s: Pick<FinanceSettings, 'texts' | 'dunning'>): {
  texts: FinanceSettings['texts']; titles: [string, string, string]; dunning: [string, string, string];
} {
  const en = lang === 'en';
  const pick = (v: string | undefined, de: string, eng: string) => (en && (v === undefined || v === de) ? eng : v ?? de);
  const t = {} as FinanceSettings['texts'];
  for (const k of Object.keys(DEFAULT_SETTINGS.texts) as (keyof FinanceSettings['texts'])[]) {
    t[k] = pick(s.texts?.[k], DEFAULT_SETTINGS.texts[k], DEFAULT_TEXTS_EN[k]);
  }
  const tri = (vals: readonly string[] | undefined, de: readonly string[], eng: readonly string[]) =>
    [0, 1, 2].map((i) => pick(vals?.[i], de[i], eng[i])) as [string, string, string];
  return {
    texts: t,
    titles: tri(s.dunning?.titles, DEFAULT_SETTINGS.dunning.titles, DEFAULT_DUNNING_EN.titles),
    dunning: tri(s.dunning?.texts, DEFAULT_SETTINGS.dunning.texts, DEFAULT_DUNNING_EN.texts),
  };
}

/** A date as a reader of that language writes it: 27.10.2026 / 27 Oct 2026. */
export function localDate(iso: string | undefined, lang: 'de' | 'en' | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso ?? '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  if (lang === 'en') return `${Number(d)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]} ${y}`;
  return `${d}.${m}.${y}`;
}
