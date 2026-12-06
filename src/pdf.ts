import { type ExtractedDocument, PdfRunner, type RenderedPage } from "@jmajerus/pdf-text";
import type { PdfTask } from "./worker.js";

/**
 * Two runners, so a render an agent waits for never queues behind a long extraction. Under tsx (development,
 * tests) the worker is the .ts source; built, it is dist/worker.js beside this file.
 */
const source = import.meta.url.endsWith(".ts");
const module = { url: new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), ...(source ? { execArgv: ["--import", "tsx"] } : {}) };

let runners: { extract: PdfRunner<PdfTask>; render: PdfRunner<PdfTask> } | null = null;

function get() {
  runners ??= { extract: new PdfRunner<PdfTask>(module, 180_000), render: new PdfRunner<PdfTask>(module, 60_000) };
  return runners;
}

export const extractPdf = (data: Uint8Array) => get().extract.run<ExtractedDocument>({ kind: "extract", data });
export const renderPdfPage = (data: Uint8Array, page: number, scale: number) => get().render.run<RenderedPage>({ kind: "render", data, page, scale });

export function stopPdfWorkers(): void {
  runners?.extract.close();
  runners?.render.close();
  runners = null;
}
