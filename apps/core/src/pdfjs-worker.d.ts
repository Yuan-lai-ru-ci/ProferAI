/** pdfjs 的 fake worker 入口没有随包提供类型；Core 只把它挂到 globalThis.pdfjsWorker。 */
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown
}