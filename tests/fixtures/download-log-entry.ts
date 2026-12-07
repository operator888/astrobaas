/**
 * ONE bundle for the download-log test, so the log module, the routes, the
 * status service, the erasure path, the migration and the email transport all
 * share one LocalDB and one transport override (see checkout-entry.ts).
 */
export { LocalDB } from '../../src/lib/localdb';
export * as dl from '../../src/lib/commerce/download-entitlements';
export * as log from '../../src/lib/commerce/download-log';
export { setOrderStatus, saveProduct } from '../../src/lib/commerce-service';
export { eraseSubject, collectSubjectData } from '../../src/lib/gdpr';
export { storePrivateFile, readPrivateFileMeta } from '../../src/lib/media/private-files';
export { resolveRequestClient } from '../../src/lib/client-address';
export { setEmailTransport } from '../../src/lib/email';
export { MIGRATIONS } from '../../src/lib/migrations';
export { GET as downloadFile, HEAD as headFile } from '../../src/pages/api/downloads/[token]';
export { GET as listBuyerDownloads } from '../../src/pages/api/downloads/index';
export { GET as getOrderDownloads, POST as postOrderDownloads } from '../../src/pages/api/orders/[id]/downloads';
export { GET as downloadReport } from '../../src/pages/api/orders/downloads';
export { GET as listProductsRoute } from '../../src/pages/api/products/index';
