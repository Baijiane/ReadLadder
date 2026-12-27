import { AnnotationMode } from "pdfjs-dist";

// Options verified against pdfjs-dist 6.5.438 (types/src/display/api.d.ts).
// No eval-support option is set (not part of this version's API).
// PDF.js core does not execute embedded PDF JavaScript; this app never adds a
// scripting/annotation viewer layer and disables annotations entirely.
export const PDF_SECURITY_OPTIONS = {
  enableXfa: false,
  useWorkerFetch: false,
  disableAutoFetch: true,
  disableRange: true,
  disableStream: true,
  useSystemFonts: false,
  useWasm: false,
  isOffscreenCanvasSupported: false,
  annotationMode: AnnotationMode.DISABLE,
} as const;
