import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { cssReferences, extractDocumentReferences, run, uploadPath } from "./verify_uploads.mjs";

test("maps upload URLs without losing filename encoding or allowing separators", () => {
  assert.deepEqual(uploadPath("/wp-content/uploads/a%20b.jpg?resize=1,2#x", "https://www.gov.ca.gov/"),
    { path: "a b.jpg", url: "https://www.gov.ca.gov/wp-content/uploads/a%20b.jpg?resize=1,2#x" });
  assert.deepEqual(uploadPath("https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%20b.jpg?resize=1,2#x", "https://www.gov.ca.gov/"),
    { path: "a b.jpg", url: "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%20b.jpg?resize=1,2#x" });
  assert.equal(uploadPath("https://www.archive.gov.ca.gov/wp-content/uploads/a.jpg", "https://www.gov.ca.gov/"), null);
  assert.equal(uploadPath("https://example.com/wp-content/uploads/a.jpg", "https://www.gov.ca.gov/"), null);
  assert.throws(() => uploadPath("/wp-content/uploads/a%2fb.jpg", "https://www.gov.ca.gov/"), /Unsafe/);
  assert.throws(() => uploadPath("https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%2fb.jpg", "https://www.gov.ca.gov/"), /Unsafe/);
});

test("finds responsive, lazy, document and inline CSS references", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const result = await page.evaluate(extractDocumentReferences, {
    sourceUrl: "https://www.gov.ca.gov/example/",
    html: `<meta property="og:image" content="/wp-content/uploads/social.jpg">
      <img src="/wp-content/uploads/a.jpg" srcset="/wp-content/uploads/a-150x150.jpg 150w, /wp-content/uploads/a.jpg?resize=300,200 300w" data-lazy-src="/wp-content/uploads/lazy.png">
      <a href="/wp-content/uploads/document.pdf">Document</a>
      <div style="background:url('/wp-content/uploads/bg.jpg')"></div>`,
  });
  assert.deepEqual(result.refs, [
    "https://www.gov.ca.gov/wp-content/uploads/a.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/lazy.png",
    "https://www.gov.ca.gov/wp-content/uploads/a-150x150.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/a.jpg?resize=300,200",
    "https://www.gov.ca.gov/wp-content/uploads/document.pdf",
    "https://www.gov.ca.gov/wp-content/uploads/bg.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/social.jpg",
  ]);
});

test("resolves stylesheet references against the stylesheet URL", () => {
  assert.deepEqual(cssReferences(`@import "../other.css"; a{background:url("../img/a.png?x=1#y")}`, "https://www.gov.ca.gov/wp-content/uploads/css/main.css"), [
    { url: "https://www.gov.ca.gov/wp-content/uploads/other.css", imported: true },
    { url: "https://www.gov.ca.gov/wp-content/uploads/img/a.png?x=1#y", imported: false },
  ]);
});

test("ignores data URLs with escaped quotes while finding other CSS references", () => {
  const css = String.raw`.icon{background:url("data:image/svg+xml,<svg xmlns=\"http://www.w3.org/2000/svg\"/>")} .image{background:url("/wp-content/uploads/a.jpg")}`;
  assert.deepEqual(cssReferences(css, "https://www.gov.ca.gov/style.css"), [
    { url: "https://www.gov.ca.gov/wp-content/uploads/a.jpg", imported: false },
  ]);
});

test("verifies archive binaries without copying them or creating staging folders", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "verify-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "docs");
  const uploads = path.join(dir, "archive-gov-ca-gov-site/archive/gov40/wp-content/uploads");
  await mkdir(site);
  await mkdir(uploads, { recursive: true });
  await writeFile(path.join(site, "index.html"), `<link rel="stylesheet" href="/wp-content/uploads/style.css">
    <img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/photo.jpg.webp">
    <img src="/wp-content/uploads/missing.png">`);
  const image = Buffer.from("local archive image");
  await writeFile(path.join(uploads, "photo.jpg.webp"), image);
  await writeFile(path.join(uploads, "style.css"), 'a{background:url("background.png")}');
  await writeFile(path.join(uploads, "background.png"), "background");
  const inventoryFile = path.join(dir, "inventory.txt");
  await writeFile(inventoryFile, "");
  const output = path.join(dir, "results.json");
  await run({ site, uploads, output, inventoryFile });
  const report = JSON.parse(await readFile(output, "utf8"));
  assert.equal(report.uploadsRoot, uploads);
  assert.deepEqual(report.matched.map(item => item.path), ["background.png", "photo.jpg.webp", "style.css"]);
  assert.equal(report.matched.find(item => item.path === "photo.jpg.webp").sha256,
    createHash("sha256").update(image).digest("hex"));
  assert.deepEqual(report.missing.map(item => item.path), ["missing.png"]);
  assert.deepEqual(await readdir(uploads), ["background.png", "photo.jpg.webp", "style.css"]);
  assert.deepEqual(await readFile(path.join(uploads, "photo.jpg.webp")), image);
  assert.ok(!(await readdir(dir)).includes("imagework"));
  await assert.rejects(run({ site, uploads: path.join(dir, "absent"), output, inventoryFile }), { code: "ENOENT" });
});
