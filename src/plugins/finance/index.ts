/**
 * Finance — invoicing and bookkeeping for AstroBaaS ("your own Lexware").
 *
 * Quotes, invoices and credit notes with GoBD-safe numbering and archiving;
 * XRechnung and ZUGFeRD e-invoices out, e-invoices and receipts in; bank
 * statement import with automatic payment matching; dunning; recurring
 * invoices; the VAT return figures; DATEV export for the Steuerberater; and a
 * Lexware Office importer. Everything is reachable from the admin, the REST
 * API, webhooks and MCP.
 *
 * See src/plugins/finance/README.md.
 */
import { definePlugin, PLUGIN_HOOKS, sendEmail, emailChannelActive, emailChannelLabel, createPluginStore, LocalDB } from 'astrobaas/core';
import type { Order } from 'astrobaas/core';
import type { PluginRouteContext } from '../../lib/plugin-platform/routes';
import { receiptFontBytes } from '../../lib/commerce/receipt-font';
import { escapeHtml } from '../../lib/escape-html';
import { makeRoutes } from './routes';
import { Finance, type Deps } from './lib/service';
import { orderToSale } from './lib/shop';
import { firstSaleRecordId, makeFinanceIssuer, issuerSwitchOn, orderWasPaid, saleRefFor, SHOP_BILLING_SETTING } from './lib/issuer';
import type { FinanceSettings } from './lib/types';
import { emitFinanceEvent } from './lib/events';
import appScript from './admin/app-script';

export const FINANCE_PLUGIN_ID = 'finance';

/** Where customer links point: the backend that serves them, not the storefront. */
function publicOrigin(requestUrl?: URL): string {
  const env = process.env.FINANCE_PUBLIC_URL || process.env.SITE_URL;
  if (env) return env.replace(/\/+$/, '');
  return requestUrl ? requestUrl.origin : '';
}

let lastRecurringTick = 0;
const RECURRING_TICK_MS = 30 * 60_000;

/**
 * Mirror the module's shop-billing switch into CORE settings, where the
 * synchronous INVOICE_ISSUERS filter can read it (see lib/issuer.ts).
 */
async function mirrorShopBilling(s: Pick<FinanceSettings, 'auto_invoice_shop_orders'>): Promise<void> {
  await LocalDB.updateSetting(SHOP_BILLING_SETTING, s.auto_invoice_shop_orders === true);
}

function deps(requestUrl?: URL): Deps {
  return {
    fontBytes: () => receiptFontBytes(),
    fire: (event, data) => { void emitFinanceEvent(event, data).catch(() => undefined); },
    sendEmail: (msg) => sendEmail({ ...msg, category: 'transactional' }),
    siteUrl: async () => publicOrigin(requestUrl),
    emailStatus: () => ({ active: emailChannelActive(), label: emailChannelLabel() }),
    // An atomic counter on the shared database: 1 for the first claim of a
    // number, ever, from any process (see Deps.claimNumber).
    claimNumber: async (key) => (await LocalDB.nextSequence(key)) === 1,
    settingsSaved: mirrorShopBilling,
  };
}

const financeFor = () => new Finance(createPluginStore(FINANCE_PLUGIN_ID, LocalDB), deps());
/** The issuer, one object for the plugin's life (core binds `issue` per call). */
const financeIssuer = makeFinanceIssuer(financeFor);

/** Does a core invoice record already cover this order? Then the record's issuer — not this hook — invoices it. */
function coveredByRecord(order: Order): boolean {
  const recs = Array.isArray((order as { invoice_records?: unknown }).invoice_records) ? order.invoice_records! : [];
  return recs.some((r) => r && r.kind === 'invoice' && r.status !== 'cancelled');
}


export default definePlugin({
  id: FINANCE_PLUGIN_ID,
  name: 'ECWS Billing',
  version: '1.0.0',
  description: 'Invoices, quotes, credit notes, expenses, bank matching, dunning, VAT return figures, DATEV export and e-invoicing (XRechnung / ZUGFeRD) — your own Lexware.',
  author: 'Theodor Dimitriou',

  routes: makeRoutes((ctx: PluginRouteContext) => deps(ctx.url)),

  /**
   * On every activation — each start included — the core mirror of the shop-
   * billing switch is written again from the module's settings, so a mirror
   * that failed to save (or a database restored from a backup) never leaves
   * the switch on and the issuer off, with orders silently not invoiced.
   */
  activate() {
    void financeFor().settings()
      .then((s) => mirrorShopBilling(s))
      .catch((e) => console.error('[ecws-billing] could not mirror the shop-billing switch into core settings:', (e as Error).message));
  },

  filters: {
    /**
     * The module as core's invoice issuer `finance` — only while "Shop-
     * Bestellungen automatisch abrechnen" is on (mirrored into core settings,
     * so this synchronous filter needs no cache). Off, it stays off the list,
     * and another issuer (a myDATA pack) is not made to share the shop.
     */
    [PLUGIN_HOOKS.INVOICE_ISSUERS]: (list: unknown[], ctx?: { settings?: Record<string, unknown> }) =>
      (issuerSwitchOn(ctx?.settings) ? [...list, financeIssuer] : list),
  },

  adminPages: [
    {
      path: '',
      title: 'ECWS Billing',
      nav: { label: 'Billing', order: 5 },
      roles: ['admin', 'manager'],
      // data-role only decides which controls the screen OFFERS; every
      // admin-only route checks the role again on the server.
      render: ({ csrf, user }) => `<div id="fin-app" data-csrf="${escapeHtml(csrf)}" data-role="${escapeHtml(user?.role ?? '')}"><p class="text-sm text-gray-500">Lädt…</p></div>`
        + '<noscript><p class="text-sm text-red-700">Das Finanzmodul braucht JavaScript.</p></noscript>',
      script: appScript,
    },
  ],

  actions: {
    /**
     * Recurring invoices that fall due are created without anyone opening the
     * page. Each template still decides how far it goes on its own — a draft
     * for review, or finalized and e-mailed (`auto_finalize` / `auto_send`) —
     * so the unattended default is the safe one. Throttled: the sweep ticks
     * about once a minute and a date only changes once a day.
     */
    [PLUGIN_HOOKS.SCHEDULER_TICK]: async () => {
      const now = Date.now();
      if (now - lastRecurringTick < RECURRING_TICK_MS) return;
      lastRecurringTick = now;
      const fin = new Finance(createPluginStore(FINANCE_PLUGIN_ID, LocalDB), deps());
      const settings = await fin.settings();
      if (!settings.auto_run_recurring) return;
      const r = await fin.runRecurring('scheduler');
      if (r.created.length) console.log(`[ecws-billing] created ${r.created.length} recurring invoice(s)`);
      if (r.expenses.length) console.log(`[ecws-billing] booked ${r.expenses.length} standing expense(s)`);
      for (const e of r.errors) console.error(`[ecws-billing] recurring: ${e}`);
    },

    /**
     * Shop orders, when the operator switched shop billing on.
     *
     *  - An order a core invoice RECORD covers is invoiced by the issuer
     *    (lib/issuer.ts), never here: one order, one number. This hook only
     *    books the payment of a record's invoice that was issued before the
     *    money arrived (records made on shipping, a bank transfer).
     *  - An order with no record (records "by hand only") is invoiced here
     *    once it is completed, finalized and marked paid. Filed under the
     *    same ref the issuer uses, so a record made later links to this
     *    invoice instead of issuing a second one.
     */
    [PLUGIN_HOOKS.AFTER_ORDER_STATUS_CHANGE]: async (order: Order) => {
      const fin = financeFor();
      const settings = await fin.settings();
      if (!settings.auto_invoice_shop_orders) return;
      if (coveredByRecord(order)) {
        const saleId = firstSaleRecordId(order);
        const first = (order.invoice_records ?? []).find((r) => r.id === saleId);
        if (!first || first.kind !== 'invoice' || first.issuer?.id !== 'finance' || first.issuer.status !== 'issued' || !orderWasPaid(order)) return;
        try {
          await fin.settleInbound(saleRefFor(first.id, order.id, true).ref, {
            amount_cents: first.total_cents,
            method: order.payment_provider === 'stripe' ? 'stripe' : order.payment_provider === 'paypal' ? 'paypal' : 'other',
            reference: order.payment_reference ?? order.number,
          }, 'shop');
        } catch (e) {
          console.error(`[ecws-billing] could not book the payment of order ${order.number}:`, (e as Error).message);
        }
        return;
      }
      if (order.status !== 'completed') return;
      const sale = orderToSale(order);
      if (!sale) return;
      try {
        await fin.inboundSale(sale, 'shop');
      } catch (e) {
        console.error(`[ecws-billing] could not invoice order ${order.number}:`, (e as Error).message);
        await fin.log('shop', 'shop.invoice_failed', 'order', order.id, (e as Error).message);
      }
    },
  },

  migrations: [
    // v1: nothing to transform — the version is stamped so later migrations
    // know where this install started.
    { version: 1, name: 'initial', up: async () => undefined },
    // v2: the shop-billing switch becomes the issuer switch. Mirror what the
    // module's settings say into core settings, so an install that had it on
    // keeps billing its shop — now through core's invoice records. Existing
    // finance invoices of shop orders are LINKED lazily by the issuer (same
    // ref, `shop:<order id>`), never re-issued; nothing is rewritten here.
    {
      version: 2,
      name: 'shop billing becomes the finance invoice issuer',
      up: async (store) => {
        const s = await store.get<Partial<FinanceSettings>>('config', 'settings');
        await mirrorShopBilling({ auto_invoice_shop_orders: s?.auto_invoice_shop_orders === true });
      },
    },
  ],
});
