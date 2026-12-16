import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { deleteConvertedOriginal, referenceFiles, remainingOriginalReferences, rewriteBatchReferences, runYearBatch } from "./process_uploads_webp_year.mjs";

test("discovers generated reference files and upload text dependencies without treating binaries as text", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-references-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "docs"), uploads = path.join(dir, "uploads");
  await mkdir(site);
  await mkdir(uploads);
  await writeFile(path.join(site, "index.html"), "<img>");
  await writeFile(path.join(site, "style.css"), "a{}");
  await writeFile(path.join(uploads, "script.js"), "console.log(1)");
  await writeFile(path.join(uploads, "photo.jpg"), "binary");
  assert.deepEqual(await referenceFiles(site, uploads), [
    { scope: "docs", path: "index.html" }, { scope: "docs", path: "style.css" },
    { scope: "archive", path: "script.js" },
  ]);
});

test("rewrites year references and relative CSS while retaining unresolved names", () => {
  const images = [{ path: "2019/01/photo.jpg" }, { path: "2019/02/odd\u202fname.png" }];
  assert.equal(rewriteBatchReferences('a{background:url("../01/photo.jpg?x=1#top")}', images,
    "https://www.gov.ca.gov/wp-content/uploads/2019/02/style.css"),
  'a{background:url("https://www.gov.ca.gov/wp-content/uploads/2019/01/photo.jpg.webp?x=1#top")}');
  const html = '<img src="/wp-content/uploads/2019/01/photo.jpg" srcset="/wp-content/uploads/2019/01/photo.jpg 100w">';
  assert.deepEqual(remainingOriginalReferences(rewriteBatchReferences(html, images), images), []);
  assert.deepEqual(remainingOriginalReferences('const src = "photo.jpg";', images), ["2019/01/photo.jpg"]);
  assert.deepEqual(remainingOriginalReferences('url("odd%20name.png")', images), ["2019/02/odd\u202fname.png"]);
  const collisions = [{ path: "2019/02/EO.jpg" }, { path: "2019/06/Bear.png" }];
  assert.deepEqual(remainingOriginalReferences(`
    <img src="/wp-content/uploads/2025/01/EO.jpg">
    <img src="/wp-content/uploads/2025/01/LA-Wildfire-Housing-EO.jpg">
    <img src="/wp-content/uploads/2019/01/CA4All-Bear.png">
    const unrelated = "CA4All-Bear.png";`, collisions), []);
  assert.deepEqual(remainingOriginalReferences('<img src="/wp-content/uploads/2019/02/EO.jpg">', collisions),
    ["2019/02/EO.jpg"]);
  assert.deepEqual(remainingOriginalReferences('const unresolved = "bear.png";', collisions),
    ["2019/06/Bear.png"]);
});

test("deletes only backed-up originals with intact smaller WebPs", async t => {
  const uploads = await mkdtemp(path.join(os.tmpdir(), "webp-delete-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  await mkdir(path.join(uploads, "2019"));
  const source = Buffer.from("original image bytes");
  const webp = Buffer.from("webp");
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const image = { path: "2019/photo.png", sourceBytes: source.length, webpBytes: webp.length,
    sourceSha256: sha(source), webpSha256: sha(webp),
    backupBlobHash: createHash("sha1").update(`blob ${source.length}\0`).update(source).digest("hex") };
  const originalFile = path.join(uploads, image.path);
  const webpFile = `${originalFile}.webp`;
  await writeFile(originalFile, source);
  await writeFile(webpFile, webp);
  await assert.rejects(deleteConvertedOriginal(uploads, { ...image, path: "2018/photo.png" }, "2019"), /Unsafe/);
  await assert.rejects(deleteConvertedOriginal(uploads, { ...image, webpBytes: source.length }, "2019"), /not smaller/);
  await assert.rejects(deleteConvertedOriginal(uploads, { ...image, backupBlobHash: null }, "2019"), /not backed up/);
  await writeFile(webpFile, "changed");
  await assert.rejects(deleteConvertedOriginal(uploads, image, "2019"), /WebP missing or changed/);
  assert.deepEqual(await readFile(originalFile), source);
  await writeFile(webpFile, webp);
  await writeFile(originalFile, "changed source");
  await assert.rejects(deleteConvertedOriginal(uploads, image, "2019"), /Original differs/);
  await writeFile(originalFile, source);
  await deleteConvertedOriginal(uploads, image, "2019");
  await assert.rejects(readFile(originalFile), { code: "ENOENT" });
  assert.deepEqual(await readFile(webpFile), webp);
  await deleteConvertedOriginal(uploads, image, "2019");
  await assert.rejects(runYearBatch("../2019"), /four-digit/);
});
