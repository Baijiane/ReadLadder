// P1-03 evidence helper: run the shared block extractor on fixture PDFs.
// It imports the same src/pdfBlocks.ts used by the WebView (Node 24 type
// stripping), so the fixture evidence exercises the real algorithm.
//
// Usage (from app/):
//   node scripts/p1-03-blocks.mjs --fixtures fixtures --out ../docs/evidence/phase1/extraction-fixtures.json

import { createHash } from "node:crypto";
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPdfBlocks } from "../src/pdfBlocks.ts";

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const fixturesDir = path.resolve(argValue("--fixtures", "fixtures"));
const outPath = path.resolve(
  argValue("--out", "../docs/evidence/phase1/extraction-fixtures.json"),
);
const files = (await readdir(fixturesDir))
  .filter((name) => name.toLowerCase().endsWith(".pdf"))
  .sort();
const fixtures = [];
for (const file of files) {
  const bytes = new Uint8Array(await readFile(path.join(fixturesDir, file)));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const entry = { file, sha256, parseOk: false, blocks: [], stats: null };
  let task;
  try {
    task = getDocument({ data: bytes.slice(), enableXfa: false, useWorkerFetch: false });
    const pdf = await task.promise;
    const result = await extractPdfBlocks(pdf);
    entry.parseOk = true;
    entry.blocks = result.blocks;
    entry.stats = result.stats;
    entry.extractorVersion = result.extractorVersion;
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
  schema_version: "p1-03-extraction-fixtures.v1",
  generated_at: new Date().toISOString(),
  pdfjs_version: "6.5.438",
  extractor: "src/pdfBlocks.ts via Node 24 type stripping; same module used by WebView",
  fixtures_dir: fixturesDir,
  fixtures,
};
await writeFile(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
console.log(
  `P1-03 blocks: ${fixtures.map((f) => `${f.file}=${f.parseOk ? f.blocks.length : "invalid"}`).join(", ")} -> ${outPath}`,
);
