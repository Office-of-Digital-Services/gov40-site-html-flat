import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { processDisplayCss, processDisplayHtml } from "./display_images.mjs";
import { collectDisplayedImages } from "./process_uploads_webp_year.mjs";

test("preserves SVG data URLs containing escaped quotes", () => {
  const css = String.raw`.icon{background:url("data:image/svg+xml,<svg xmlns=\"http://www.w3.org/2000/svg\"/>")}`;
  assert.equal(processDisplayCss(css, "https://www.gov.ca.gov/style.css").text, css);
});

test("rewrites displayed image URLs without changing icons, metadata, links or scripts", () => {
  const html = `<!doctype html>
<link rel="apple-touch-icon" href="/wp-content/uploads/icon.png">
<link rel="icon" href="/wp-content/uploads/icon.png">
<link rel="manifest" href="/site.webmanifest">
<meta property="og:image" content="/wp-content/uploads/photo.jpg">
<a href="/wp-content/uploads/photo.jpg"><img src="/wp-content/uploads/photo.jpg"></a>
<a href="/wp-content/uploads/photo.jpg">Download the original</a>
<img src="/wp-content/uploads/photo.jpg?x=1&amp;y=2#top"
 srcset="/wp-content/uploads/photo.jpg?resize=1,2 1x, /wp-content/uploads/small.png 2x">
<picture><source srcset="/wp-content/uploads/small.png 2x"></picture>
<div style="background:url('/wp-content/uploads/bg.png')"></div>
<style>div{background:url("/wp-content/uploads/bg.png")}</style>
<script>const url="/wp-content/uploads/photo.jpg";</script>`;
  const paths = new Set(["icon.png", "photo.jpg", "small.png", "bg.png"]);
  const result = processDisplayHtml(html, "https://www.gov.ca.gov/", paths);
  assert.deepEqual([...result.icons], ["icon.png"]);
  assert.deepEqual([...result.paths].sort(), ["bg.png", "photo.jpg", "small.png"]);
  assert.deepEqual(result.manifests, ["https://www.gov.ca.gov/site.webmanifest"]);
  assert.match(result.text, /apple-touch-icon" href="\/wp-content\/uploads\/icon\.png"/);
  assert.match(result.text, /og:image" content="\/wp-content\/uploads\/photo\.jpg"/);
  assert.match(result.text, /<a href="\/wp-content\/uploads\/photo\.jpg\.webp"><img src="\/wp-content\/uploads\/photo\.jpg\.webp"><\/a>/);
  assert.match(result.text, /<a href="\/wp-content\/uploads\/photo\.jpg">Download the original<\/a>/);
  assert.match(result.text, /src="\/wp-content\/uploads\/photo\.jpg\.webp\?x=1&amp;y=2#top"/);
  assert.match(result.text, /photo\.jpg\.webp\?resize=1,2 1x, \/wp-content\/uploads\/small\.png\.webp 2x/);
  assert.match(result.text, /<script>const url="\/wp-content\/uploads\/photo\.jpg";/);
  assert.match(result.text, /background:url\('\/wp-content\/uploads\/bg\.png\.webp'\)/);
});

test("gallery mode selects full-size image links with thumbnails but preserves downloads", () => {
  const html = `<a href="/wp-content/uploads/full.png?x=1#top"><img src="/thumb.webp"></a>
<a href="/wp-content/uploads/download.png" download><img src="/thumb.webp"></a>
<a href="/wp-content/uploads/document.jpg">Download original</a>
<a href="/wp-content/uploads/animated.gif"><img src="/thumb.webp"></a>
<meta property="og:image" content="/wp-content/uploads/full.png">`;
  const paths = new Set(["full.png", "download.png", "document.jpg"]);
  const base = "https://www.gov.ca.gov/";
  assert.equal(processDisplayHtml(html, base, paths).text, html);
  const result = processDisplayHtml(html, base, paths, undefined, { galleryLinks: true });
  assert.deepEqual([...result.paths], ["full.png"]);
  assert.match(result.text, /href="\/wp-content\/uploads\/full\.png\.webp\?x=1#top"/);
  assert.match(result.text, /href="\/wp-content\/uploads\/download\.png" download/);
  assert.match(result.text, /href="\/wp-content\/uploads\/document\.jpg">/);
  assert.match(result.text, /href="\/wp-content\/uploads\/animated\.gif">/);
  assert.match(result.text, /og:image" content="\/wp-content\/uploads\/full\.png"/);
});

test("discovers display images from linked local stylesheets and protects web-manifest icons", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "webp-display-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = path.join(root, "docs"), uploads = path.join(root, "uploads");
  await mkdir(path.join(site, "css"), { recursive: true });
  await mkdir(uploads);
  await writeFile(path.join(site, "index.html"), `<link rel="stylesheet" href="/css/site.css">
<link rel="manifest" href="/site.webmanifest"><img src="/wp-content/uploads/a.jpg">`);
  await writeFile(path.join(site, "css/site.css"), `@import "nested.css"; a{background:url("/wp-content/uploads/bg.png")}`);
  await writeFile(path.join(site, "css/nested.css"), `a{background:url("/wp-content/uploads/nested.jpg")}`);
  await writeFile(path.join(site, "css/unused.css"), `a{background:url("/wp-content/uploads/unused.png")}`);
  await writeFile(path.join(site, "site.webmanifest"), JSON.stringify({
    icons: [{ src: "/wp-content/uploads/launcher.png", sizes: "192x192" }],
  }));
  const selection = await collectDisplayedImages(site, uploads, { stylesheets: [] });
  assert.deepEqual(selection.paths, ["a.jpg", "bg.png", "nested.jpg"]);
  assert.deepEqual(selection.icons, ["launcher.png"]);
  assert.deepEqual(selection.unresolvedStylesheets, []);
  await rm(path.join(site, "site.webmanifest"));
  await assert.rejects(collectDisplayedImages(site, uploads, { stylesheets: [] }), /Cannot inspect linked web manifest icons offline/);
  assert.equal(processDisplayCss('a{background:url("../img/a.jpg?x=1#y")}',
    "https://www.gov.ca.gov/wp-content/uploads/css/main.css", new Set(["img/a.jpg"])).text,
  'a{background:url("../img/a.jpg.webp?x=1#y")}');
});
