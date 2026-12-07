/**
 * `size_bytes` on downloadable files — measured where the core can measure
 * it. No LocalDB import: migration 18 uses this, and migrations.ts is
 * imported by localdb.ts.
 *
 *  - a private file (`private:pf_…`): its stored metadata;
 *  - this site's own media (`/uploads/…`): a stat INSIDE the uploads
 *    directory, never outside it (`/uploads/../db.json` is refused);
 *  - anything else (https): not measured. The core never fetches a remote
 *    file to weigh it; a size supplied by staff is kept as it is.
 *
 * Measured on every product save (commerce-service's saveProduct) and by
 * migration 18 for files saved before the field existed. A file replaced in
 * place under the same `/uploads/` path keeps its old size until the product
 * is saved again — the documented limit of measuring on write.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getUploadsDir } from '../paths';
import { readPrivateFileMeta } from '../media/private-files';
import { privateDownloadId } from '../product-fields';
import type { ProductDownload } from '../../core/models';

/** The size of one download in bytes, or null when the core cannot measure it. */
export async function measureDownloadSize(url: string): Promise<number | null> {
  const pf = privateDownloadId(url);
  if (pf) {
    const meta = await readPrivateFileMeta(pf).catch(() => null);
    return meta && Number.isFinite(meta.size) ? meta.size : null;
  }
  if (url.startsWith('/uploads/') && !url.includes('\0')) {
    let rel: string;
    try { rel = decodeURIComponent(url.slice('/uploads/'.length).split(/[?#]/)[0]); } catch { return null; }
    const root = getUploadsDir();
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    const st = await fs.stat(abs).catch(() => null);
    return st && st.isFile() ? st.size : null;
  }
  return null;
}

/**
 * The files with `size_bytes` filled where it can be measured. A measured
 * size replaces whatever was supplied; an unmeasurable file is returned as it
 * came (with a supplied size, if any).
 */
export async function withDownloadSizes<T extends ProductDownload>(files: readonly T[]): Promise<T[]> {
  const out: T[] = [];
  for (const f of files) {
    const measured = await measureDownloadSize(f.url);
    out.push(measured !== null ? { ...f, size_bytes: measured } : f);
  }
  return out;
}
