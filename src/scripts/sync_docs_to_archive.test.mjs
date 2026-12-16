import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncDocs } from "./sync_docs_to_archive.mjs";

test("copies generated pages and assets without pruning archive uploads or destination-only pages", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sync-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "docs"), destination = path.join(dir, "gov40");
  await mkdir(source);
  await mkdir(path.join(destination, "wp-content/uploads"), { recursive: true });
  const html = '<img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/photo.jpg.webp">';
  await writeFile(path.join(source, "index.html"), html);
  await writeFile(path.join(source, "script.js"), "console.log('local search')");
  await writeFile(path.join(destination, "index.html"), "old page");
  await writeFile(path.join(destination, "uncaptured.html"), "archive-only page");
  const upload = Buffer.from([0, 1, 2, 255]);
  await writeFile(path.join(destination, "wp-content/uploads/photo.jpg.webp"), upload);
  const result = await syncDocs({ source, destination });
  assert.equal(result.verifiedFiles, 2);
  assert.equal(await readFile(path.join(destination, "index.html"), "utf8"), html);
  assert.equal(await readFile(path.join(destination, "script.js"), "utf8"), "console.log('local search')");
  assert.equal(await readFile(path.join(destination, "uncaptured.html"), "utf8"), "archive-only page");
  assert.deepEqual(await readFile(path.join(destination, "wp-content/uploads/photo.jpg.webp")), upload);
  assert.equal((await syncDocs({ source, destination })).updatedFiles, 0);
});
