/**
 * ONE bundle for tests/invoicing-complete.test.mjs, so the numbering, the
 * documents, the checkout, the payment and refund paths, the routes, the
 * email transport and the migrations all share one LocalDB.
 */
export { LocalDB } from '../../src/lib/localdb';
export * as inv from '../../src/lib/commerce/invoice-records';
export * as rules from '../../src/lib/commerce/invoice-records-rules';
export * as numbering from '../../src/lib/commerce/invoice-numbering';
export * as docmod from '../../src/lib/commerce/invoice-document';
export * as list from '../../src/lib/commerce/invoice-list';
export { placeOrder, setOrderStatus } from '../../src/lib/commerce-service';
export { applyVerifiedEvent, refundOrder } from '../../src/lib/payments/service';
export * as registry from '../../src/lib/payments/registry';
export { pluginManager, PLUGIN_HOOKS } from '../../src/lib/plugin-system';
export { eraseSubject } from '../../src/lib/gdpr';
export { makeReceiptToken } from '../../src/lib/commerce/receipt';
export { setEmailTransport } from '../../src/lib/email';
export { MIGRATIONS } from '../../src/lib/migrations';
export { GET as getRecords, POST as postRecords } from '../../src/pages/api/orders/[id]/invoice-records';
export { GET as getRecordPdf } from '../../src/pages/api/invoice-records/[id]/pdf';
export { GET as listInvoices } from '../../src/pages/api/admin/invoices/index';
export { GET as getInvoice } from '../../src/pages/api/admin/invoices/[id]';
export { PATCH as patchInvoiceStatus } from '../../src/pages/api/admin/invoices/[id]/status';
export { POST as emailInvoice } from '../../src/pages/api/admin/invoices/[id]/email';
