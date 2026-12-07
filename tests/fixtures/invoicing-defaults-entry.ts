/**
 * ONE bundle for tests/invoicing-defaults.test.mjs: boot (LocalDB.init runs
 * the migrations exactly as a server start does), the shop, and core's
 * invoice records — on one LocalDB.
 */
export { LocalDB } from '../../src/lib/localdb';
export * as inv from '../../src/lib/commerce/invoice-records';
export * as rules from '../../src/lib/commerce/invoice-records-rules';
export * as numbering from '../../src/lib/commerce/invoice-numbering';
export { placeOrder } from '../../src/lib/commerce-service';
export { applyVerifiedEvent, refundOrder } from '../../src/lib/payments/service';
export * as registry from '../../src/lib/payments/registry';
export * as list from '../../src/lib/commerce/invoice-list';
export { LATEST_SCHEMA_VERSION } from '../../src/lib/migrations';
