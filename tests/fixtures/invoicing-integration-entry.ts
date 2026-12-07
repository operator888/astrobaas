/**
 * ONE bundle for tests/invoicing-integration.test.mjs: the shop, core's
 * invoice records and numbering (#173), the finance plugin as issuer (#172),
 * and core's record PDF route — all on one LocalDB, as the platform runs them.
 */
export { LocalDB } from '../../src/lib/localdb';
export * as inv from '../../src/lib/commerce/invoice-records';
export * as rules from '../../src/lib/commerce/invoice-records-rules';
export * as numbering from '../../src/lib/commerce/invoice-numbering';
export { placeOrder, setOrderStatus } from '../../src/lib/commerce-service';
export { applyVerifiedEvent, refundOrder } from '../../src/lib/payments/service';
export * as registry from '../../src/lib/payments/registry';
export { pluginManager, PLUGIN_HOOKS } from '../../src/lib/plugin-system';
export { createPluginStore } from '../../src/lib/plugin-platform/store';
export { default as financePlugin } from '../../src/plugins/finance/index';
export { Finance } from '../../src/plugins/finance/lib/service';
export * as issuer from '../../src/plugins/finance/lib/issuer';
export { makeReceiptToken } from '../../src/lib/commerce/receipt';
export { GET as recordPdfRoute } from '../../src/pages/api/invoice-records/[id]/pdf';
