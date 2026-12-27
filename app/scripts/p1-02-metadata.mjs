// P1-02 evidence helper: extract PDF.js page metadata for fixtures using the
// same pinned pdfjs-dist version as the app.  This is a test-only Node script;
// it does not touch the app database or network.
//
// Usage (from app/):
//   node scripts/p1-02-metadata.mjs --fixtures fixtures --out ../docs/evidence/phase1/import-fixtures.json

import { createHash } from "node:crypto";
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const fixturesDir = path.resolve(argValue("--fixtures", "fixtures"));
const outPath = path.resolve(
  argValue("--out", "../docs/evidence/phase1/import-fixtures.json"),
);

const files = (await readdir(fixturesDir))
  .filter((name) => name.toLowerCase().endsWith(".pdf"))
  .sort();

const fixtures = [];
for (const file of files) {
  const bytes = new Uint8Array(await readFile(path.join(fixturesDir, file)));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const entry = {
    file,
    bytes: bytes.byteLength,
    sha256,
    parseOk: false,
    pages: [],
    textLayerStatus: "none",
    standardFontWarning: false,
  };
  let task;
  try {
    task = getDocument({
      data: bytes.slice(),
      enableXfa: false,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableRange: true,
      disableStream: true,
      useSystemFonts: false,
      useWasm: false,
    });
    const pdf = await task.promise;
    if (!Number.isInteger(pdf.numPages) || pdf.numPages <= 0) {
      throw new Error("PDF has zero readable pages");
    }
    const pages = [];
    for (let pageIndex = 1; pageIndex <= pdf.numPages; pageIndex += 1) {
      const page = await pdf.getPage(pageIndex);
      const viewport = page.getViewport({ scale: 1 });
      let hasTextLayer = false;
      let extractionStatus = "no_text";
      try {
        const content = await page.getTextContent({ disableNormalization: true });
        hasTextLayer = content.items.some(
          (item) => "str" in item && item.str.trim().length > 0,
        );
        extractionStatus = hasTextLayer ? "extracted" : "no_text";
      } catch {
        hasTextLayer = false;
        extractionStatus = "error";
      }
      pages.push({
        pageIndex,
        widthPt: viewport.width,
        heightPt: viewport.height,
        rotation: Math.trunc(viewport.rotation),
        hasTextLayer,
        extractionStatus,
      });
    }
    entry.parseOk = true;
    entry.pages = pages;
    const extracted = pages.filter((p) => p.extractionStatus === "extracted").length;
    entry.textLayerStatus =
      extracted === 0 ? "none" : extracted === pages.length ? "ok" : "partial";
  } catch (error) {
    entry.parseError = String(error?.message ?? error);
  } finally {
    if (task) {
      try {
        await task.destroy();
      } catch {
        // best-effort cleanup
      }
    }
  }
  fixtures.push(entry);
}

const output = {
  schema_version: "p1-02-fixtures.v1",
  generated_at: new Date().toISOString(),
  pdfjs_version: "6.5.438",
  extractor: "pdfjs-dist legacy build in Node (same pdfjs-dist 6.5.438 as app)",
  fixtures_dir: fixturesDir,
  fixtures,
};
await writeFile(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
console.log(`P1-02 metadata: ${fixtures.length} fixtures -> ${outPath}`);
