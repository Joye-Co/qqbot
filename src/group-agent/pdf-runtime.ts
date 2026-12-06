/**
 * pdf.js runtime loader for group document reads (#880). Loaded lazily on the first PDF read so
 * ordinary turns never evaluate pdf.js or its CMaps. Reads predefined CMaps directly from
 * `pdfjs-dist/cmaps` on disk via `node:fs`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { extractPdfPages, type PdfJs } from "./pdf-text.js";

let loaded: Promise<(bytes: Uint8Array) => Promise<string[]>> | undefined;

export function workerPdfParser(): Promise<(bytes: Uint8Array) => Promise<string[]>> {
  loaded ??= (async () => {
    const pdfWorkerSpec: string = "pdfjs-dist/legacy/build/pdf.worker.mjs";
    const [worker, pdfjs] = await Promise.all([
      import(pdfWorkerSpec) as Promise<unknown>,
      import("pdfjs-dist/legacy/build/pdf.mjs"),
    ]);
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
    const req = createRequire(import.meta.url);
    const cmapDir = path.join(path.dirname(req.resolve("pdfjs-dist/package.json")), "cmaps");
    if (!existsSync(cmapDir)) throw new Error(`pdfjs-dist cmaps directory missing: ${cmapDir}`);
    const cmap = (name: string): Uint8Array | undefined => {
      const safe = path.basename(name);
      if (!safe || safe !== name) return undefined;
      try {
        return new Uint8Array(readFileSync(path.join(cmapDir, safe)));
      } catch {
        return undefined;
      }
    };
    return (bytes: Uint8Array) => extractPdfPages(bytes, pdfjs as unknown as PdfJs, cmap);
  })();
  loaded.catch(() => { loaded = undefined; });
  return loaded;
}
