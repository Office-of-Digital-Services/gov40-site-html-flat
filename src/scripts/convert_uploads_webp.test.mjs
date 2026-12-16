import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { convertImage, imageReferences, rewriteWebpUrls } from "./convert_uploads_webp.mjs";

test("rewrites only converted uploads, preserving HTML, srcset, queries and fragments", () => {
  const html = `<meta property="og:image" content="https://www.gov.ca.gov/wp-content/uploads/a.jpg">
<img src="//www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a.jpg"
srcset="/wp-content/uploads/a.jpg?resize=300,200&amp;x=1#top 300w, /wp-content/uploads/b.PNG 600w">
<div style="background:url('/wp-content/uploads/a.jpg')"></div>
<a href="/wp-content/uploads/a.jpg.pdf">PDF</a>
<img src="https://example.com/wp-content/uploads/a.jpg">
<img src="/wp-content/uploads/existing.webp">`;
  const result = rewriteWebpUrls(html, [{ path: "a.jpg" }]);
  assert.equal(result, html.replaceAll('uploads/a.jpg"', 'uploads/a.jpg.webp"')
    .replaceAll("uploads/a.jpg?", "uploads/a.jpg.webp?")
    .replaceAll("uploads/a.jpg')", "uploads/a.jpg.webp')")
    .replace("https://example.com/wp-content/uploads/a.jpg.webp",
      "https://example.com/wp-content/uploads/a.jpg"));
  assert.deepEqual(imageReferences(result), ["/wp-content/uploads/b.PNG"]);
  assert.equal(rewriteWebpUrls("/wp-content/uploads/a%20b.JPG#x", [{ path: "a b.JPG" }]),
    "/wp-content/uploads/a%20b.JPG.webp#x");
  assert.throws(() => rewriteWebpUrls("/wp-content/uploads/a%2fb.jpg", [{ path: "a/b.jpg" }]), /Unsafe/);
});

test("converts alpha PNG and oriented JPEG without altering sources or replacing conflicting targets", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gov-webp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const png = path.join(dir, "alpha.png");
  await sharp({ create: { width: 8, height: 6, channels: 4,
    background: { r: 50, g: 100, b: 150, alpha: 0.5 } } }).png().toFile(png);
  const source = await readFile(png);
  const converted = await convertImage(png, `${png}.webp`);
  assert.equal(converted.hasAlpha, true);
  assert.equal(converted.width, 8);
  assert.equal(converted.height, 6);
  assert.deepEqual(await readFile(png), source);
  assert.deepEqual(await convertImage(png, `${png}.webp`), converted);
  await writeFile(`${png}.webp`, "conflict");
  await assert.rejects(convertImage(png, `${png}.webp`), /Refusing to overwrite/);
  assert.equal(await readFile(`${png}.webp`, "utf8"), "conflict");
  const jpg = path.join(dir, "rotated.jpg");
  await sharp({ create: { width: 8, height: 6, channels: 3, background: "red" } })
    .withMetadata({ orientation: 6 }).jpeg().toFile(jpg);
  const oriented = await convertImage(jpg, `${jpg}.webp`);
  assert.equal(oriented.width, 6);
  assert.equal(oriented.height, 8);
  const opaque = path.join(dir, "opaque.png");
  await sharp({ create: { width: 8, height: 6, channels: 4,
    background: { r: 50, g: 100, b: 150, alpha: 1 } } }).png().toFile(opaque);
  const optimized = await convertImage(opaque, `${opaque}.webp`);
  assert.equal(optimized.sourceHasAlpha, true);
  assert.equal(optimized.opaque, true);
});

test("keeps the original and creates no output when WebP is not smaller", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-size-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "tiny.png");
  await sharp({ create: { width: 1, height: 1, channels: 4,
    background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png({ compressionLevel: 9 }).toFile(source);
  const original = await readFile(source);
  const result = await convertImage(source, `${source}.webp`, { onlySmaller: true });
  assert.ok(result.webpBytes >= result.sourceBytes);
  assert.equal(result.skipped, "not-smaller");
  assert.deepEqual(await readFile(source), original);
  await assert.rejects(access(`${source}.webp`), { code: "ENOENT" });
});

test("checks encoded size before creating a WebP and does not charge an existing identical file", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "image.png");
  await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toFile(source);
  let encodedSize;
  const blocked = await convertImage(source, `${source}.webp`, {
    onlySmaller: true, beforeCreate: details => { encodedSize = details.webpBytes; return false; },
  });
  assert.equal(blocked.skipped, "batch-limit");
  assert.equal(blocked.webpBytes, encodedSize);
  await assert.rejects(access(`${source}.webp`), { code: "ENOENT" });
  let reserved = 0;
  await convertImage(source, `${source}.webp`, {
    onlySmaller: true, beforeCreate: details => { reserved += details.webpBytes; return true; },
  });
  assert.equal(reserved, encodedSize);
  await convertImage(source, `${source}.webp`, {
    onlySmaller: true, beforeCreate: () => { throw new Error("Existing file must not reserve bytes"); },
  });
});
