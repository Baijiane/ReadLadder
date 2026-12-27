// v0.8 diagnostic: run the real PDF.js block extractor on a PDF and report
// blocks that the Rust validator would reject (normalized rect overflow).
// Usage (from app/): node scripts/v08-block-diag.mjs <pdf> [--json out.json]
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPdfBlocks } from "../src/pdfBlocks.ts";

const file = process.argv[2];
const outIdx = process.argv.indexOf("--json");
const out = outIdx >= 0 ? process.argv[outIdx + 1] : null;
const bytes = new Uint8Array(await readFile(file));
const task = getDocument({ data: bytes.slice(), enableXfa: false, useWorkerFetch: false });
const pdf = await task.promise;
const result = await extractPdfBlocks(pdf);
const bad = [];
for (const block of result.blocks) {
  const problems = [];
  if (!result.blocks || !block.kind) problems.push("kind");
  if (!Number.isFinite(block.confidence) || block.confidence < 0 || block.confidence > 1) problems.push("confidence");
  if (!block.text.trim()) problems.push("empty");
  block.rects.forEach((r, i) => {
    const vals = [r.x, r.y, r.w, r.h];
    if (!vals.every(Number.isFinite) || r.w <= 0 || r.h <= 0 || r.x < 0 || r.y < 0 || r.x + r.w > 1.001 || r.y + r.h > 1.001) {
      problems.push(`rect[${i}]=${JSON.stringify(r)}`);
    }
  });
  if (problems.length) bad.push({ pageIndex: block.pageIndex, kind: block.kind, text: block.text.slice(0, 80), problems });
}
const byPage = {};
for (const b of result.blocks) byPage[b.pageIndex] = (byPage[b.pageIndex] || 0) + 1;
console.log(JSON.stringify({ file: path.basename(file), pages: pdf.numPages, stats: result.stats, blocks: result.blocks.length, pagesWithBlocks: Object.keys(byPage).length, badCount: bad.length, bad: bad.slice(0, 20) }, null, 2));
if (out) {
  await writeFile(out, JSON.stringify({ file: path.basename(file), stats: result.stats, blocks: result.blocks.length, bad, all: bad.length ? undefined : result.blocks }, null, 2));
}
await task.destroy();
