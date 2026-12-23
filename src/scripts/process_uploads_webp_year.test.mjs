import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import sharp from "sharp";
import { webpOptions } from "./convert_uploads_webp.mjs";
import { createOriginalReferenceScanner, deleteConvertedOriginal, filterAssetsRewrittenToWebp, inspectGov39, referenceFiles, remainingOriginalReferences, rewriteBatchReferences, runYearBatch } from "./process_uploads_webp_year.mjs";

const metadataFile = (dir, name) => path.join(dir, "gov-ca-gov-data", name);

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
    "https://www.gov.ca.gov/wp-content/uploads/2019/02/style.css", true),
  'a{background:url("../01/photo.jpg.webp?x=1#top")}');
  const html = '<img src="/wp-content/uploads/2019/01/photo.jpg" srcset="/wp-content/uploads/2019/01/photo.jpg 100w">';
  assert.deepEqual(remainingOriginalReferences(rewriteBatchReferences(html, images, "https://www.gov.ca.gov/"), images), []);
  assert.deepEqual(remainingOriginalReferences('const src = "photo.jpg";', images), ["2019/01/photo.jpg"]);
  assert.deepEqual(remainingOriginalReferences('url("odd%20name.png")', images), ["2019/02/odd\u202fname.png"]);
  assert.deepEqual(remainingOriginalReferences('unrelated=%FF; const image = "%FF%70%68%6F%74%6F.jpg";', images),
    ["2019/01/photo.jpg", "2019/02/odd\u202fname.png"]);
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
  const scan = createOriginalReferenceScanner(images);
  assert.deepEqual(scan("photo.jpg"), ["2019/01/photo.jpg"]);
  assert.deepEqual(scan("photo.jpg.webp"), []);
  assert.deepEqual(scan("photo.jpg"), ["2019/01/photo.jpg"]);
});

test("does not re-inventory rewritten originals unless the output still references them", () => {
  const images = [{ path: "2019/01/photo.jpg", displayOnly: true }];
  const original = "https://www.gov.ca.gov/wp-content/uploads/2019/01/photo.jpg?size=2";
  const other = "https://www.gov.ca.gov/wp-content/uploads/2019/01/document.pdf";
  const webp = '<img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/2019/01/photo.jpg.webp?size=2">';
  assert.deepEqual(filterAssetsRewrittenToWebp([original, other], webp, images), [other]);
  assert.deepEqual(filterAssetsRewrittenToWebp([original], `${webp}<meta content="${original}">`, images), [original]);
  assert.deepEqual(filterAssetsRewrittenToWebp([original], "<img>", images), [original]);
  assert.deepEqual(filterAssetsRewrittenToWebp([original], '<img src="/wp-content/uploads/2019/02/keeper.webp">',
    [{ ...images[0], webpPath: "2019/02/keeper.webp" }]), []);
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

test("Gov39 batch rewrites local display references and retains protected originals", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-gov39-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "archive/gov39");
  const uploads = path.join(site, "wp-content/uploads");
  await mkdir(path.join(uploads, "2017/01"), { recursive: true });
  await mkdir(path.join(site, "nested"));
  await mkdir(path.join(site, "css"));
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toBuffer();
  const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
  const backups = new Map();
  for (const name of ["display.png", "metadata.png", "favicon.png", "uncommitted.png", "only.png"]) {
    const relative = `2017/01/${name}`;
    await writeFile(path.join(uploads, relative), png);
    if (name !== "uncommitted.png") backups.set(relative, blob);
  }
  await writeFile(path.join(site, "nested/index.html"), [
    '<link rel="stylesheet" href="../css/site.css">',
    '<link rel="icon" href="../wp-content/uploads/2017/01/favicon.png">',
    '<img src="../wp-content/uploads/2017/01/display.png?x=1#top">',
    '<img src="../wp-content/uploads/2017/01/metadata.png">',
    '<img src="../wp-content/uploads/2017/01/uncommitted.png">',
    '<img src="../wp-content/uploads/2017/01/only.png">',
    '<img src="../wp-content/uploads/2017/01/missing.png">',
    '<img src="../wp-content/themes/theme/image.jpg">',
    '<meta property="og:image" content="../wp-content/uploads/2017/01/metadata.png">',
    '<img src="https://www.gov.ca.gov/wp-content/uploads/2017/01/display.png">',
    '<img src="https://external.example/photo.jpg">',
  ].join("\n"));
  await writeFile(path.join(site, "css/site.css"),
    'a{background:url("../wp-content/uploads/2017/01/display.png")}');
  const inspection = await inspectGov39(site, uploads, "2017");
  assert.deepEqual(inspection.missingImages, ["2017/01/missing.png"]);
  assert.ok(inspection.otherLocalImages.includes("https://www.archive.gov.ca.gov/archive/gov39/wp-content/themes/theme/image.jpg"));
  assert.ok(inspection.externalImages.includes("https://external.example/photo.jpg"));
  await assert.rejects(readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-2017.json")), { code: "ENOENT" });
  const converted = await sharp(png).webp(webpOptions).toBuffer();
  const options = { profile: "gov39", root: dir, uploads, backups, maxBatchBytes: converted.length * 2 };
  await runYearBatch("2017", options);
  const first = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-2017.json")));
  assert.equal(first.status, "paused-at-limit");
  await runYearBatch("2017", { ...options, nextBatch: true });
  const html = await readFile(path.join(site, "nested/index.html"), "utf8");
  assert.match(html, /display\.png\.webp\?x=1#top/);
  assert.match(html, /metadata\.png\.webp/);
  assert.match(html, /og:image" content="\.\.\/wp-content\/uploads\/2017\/01\/metadata\.png"/);
  assert.match(html, /https:\/\/www\.gov\.ca\.gov\/wp-content\/uploads\/2017\/01\/display\.png"/);
  assert.match(await readFile(path.join(site, "css/site.css"), "utf8"), /display\.png\.webp/);
  assert.deepEqual(await readFile(path.join(uploads, "2017/01/metadata.png")), png);
  assert.deepEqual(await readFile(path.join(uploads, "2017/01/favicon.png")), png);
  assert.deepEqual(await readFile(path.join(uploads, "2017/01/uncommitted.png")), png);
  await assert.rejects(readFile(path.join(uploads, "2017/01/only.png")), { code: "ENOENT" });
  const report = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-2017-batch-0002.json")));
  assert.equal(report.profile, "gov39");
  assert.equal(report.images.find(image => image.path.endsWith("uncommitted.png")).status, "not-backed-up");
  assert.equal(first.images.find(image => image.path.endsWith("favicon.png")).status, "protected-icon");
  assert.ok(report.displaySelection.externalImages.includes("https://external.example/photo.jpg"));
  assert.ok(report.displaySelection.externalImages.includes("https://www.gov.ca.gov/wp-content/uploads/2017/01/display.png"));
});

for (const mismatch of [false, true]) {
  test(`Gov39 batch ${mismatch ? "rejects a changed" : "reuses the"} duplicate WebP keeper`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "webp-gov39-keeper-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const site = path.join(dir, "archive/gov39");
    const uploads = path.join(site, "wp-content/uploads");
    await mkdir(path.join(uploads, "2017/01"), { recursive: true });
    await mkdir(path.join(dir, "gov-ca-gov-data"));
    const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toBuffer();
    const webp = await sharp(png).webp(webpOptions).toBuffer();
    const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
    await writeFile(path.join(uploads, "2017/01/photo.png"), png);
    await writeFile(path.join(uploads, "2017/01/keeper.webp"), mismatch ? "changed" : webp);
    await writeFile(path.join(site, "index.html"), '<img src="wp-content/uploads/2017/01/photo.png">');
    await writeFile(metadataFile(dir, "gov-ca-gov-duplicate-binaries.json"), JSON.stringify({
      version: 1, archives: { gov39: [{
        from: "wp-content/uploads/2017/01/photo.png.webp",
        to: "wp-content/uploads/2017/01/keeper.webp",
        sha256: createHash("sha256").update(webp).digest("hex"),
      }] },
    }));
    const previousExitCode = process.exitCode;
    await runYearBatch("2017", { profile: "gov39", root: dir, uploads,
      backups: new Map([["2017/01/photo.png", blob]]) });
    if (mismatch) {
      assert.equal(process.exitCode, 1);
      process.exitCode = previousExitCode;
    }
    await assert.rejects(readFile(path.join(uploads, "2017/01/photo.png.webp")), { code: "ENOENT" });
    const report = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-2017.json")));
    const image = report.images.find(item => item.path === "2017/01/photo.png");
    if (mismatch) {
      assert.equal(image.status, "failed");
      assert.match(image.error, /Refusing to overwrite a different WebP/);
      assert.deepEqual(await readFile(path.join(uploads, "2017/01/photo.png")), png);
    } else {
      assert.equal(image.status, "deleted");
      assert.match(await readFile(path.join(site, "index.html"), "utf8"), /2017\/01\/keeper\.webp/);
      await assert.rejects(readFile(path.join(uploads, "2017/01/photo.png")), { code: "ENOENT" });
      assert.deepEqual(await readFile(path.join(uploads, "2017/01/keeper.webp")), webp);
    }
  });
}

test("Gov39 site-assets batch processes displayed theme images without touching upload images or icons", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-gov39-themes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "archive/gov39");
  await mkdir(path.join(site, "wp-content/themes/test"), { recursive: true });
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "blue" } }).png().toBuffer();
  const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
  const backups = new Map();
  for (const name of ["hero.png", "icon.png"]) {
    const relative = `wp-content/themes/test/${name}`;
    await writeFile(path.join(site, relative), png);
    backups.set(relative, blob);
  }
  await writeFile(path.join(site, "index.html"), [
    '<link rel="icon" href="wp-content/themes/test/icon.png">',
    '<img src="wp-content/themes/test/icon.png">',
    '<img src="wp-content/uploads/2017/unrelated.png">',
    '<link rel="stylesheet" href="wp-content/themes/test/style.css">',
  ].join("\n"));
  await writeFile(path.join(site, "wp-content/themes/test/style.css"), 'a{background:url("hero.png")}');
  await runYearBatch("site-assets", { profile: "gov39", root: dir, uploads: site, backups });
  assert.match(await readFile(path.join(site, "wp-content/themes/test/style.css"), "utf8"), /hero\.png\.webp/);
  await assert.rejects(readFile(path.join(site, "wp-content/themes/test/hero.png")), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(site, "wp-content/themes/test/icon.png")), png);
  assert.match(await readFile(path.join(site, "index.html"), "utf8"), /wp-content\/uploads\/2017\/unrelated\.png"/);
  const report = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-site-assets.json")));
  assert.equal(report.images.find(image => image.path.endsWith("icon.png")).status, "protected-icon");
});

test("Gov39 gallery batch converts linked full-size images while preserving metadata and downloads", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-gov39-gallery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "archive/gov39"), uploads = path.join(site, "wp-content/uploads");
  await mkdir(path.join(uploads, "2017/07"), { recursive: true });
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toBuffer();
  const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
  const backups = new Map();
  for (const name of ["full.png", "shared.png", "download.png"]) {
    const relative = `2017/07/${name}`;
    await writeFile(path.join(uploads, relative), png);
    backups.set(relative, blob);
  }
  await writeFile(path.join(site, "index.html"), [
    '<a class="gallery-item" href="wp-content/uploads/2017/07/full.png?x=1#top"><img src="thumb.webp"></a>',
    '<a href="wp-content/uploads/2017/07/shared.png"><img src="thumb.webp"></a>',
    '<meta property="og:image" content="wp-content/uploads/2017/07/shared.png">',
    '<a download href="wp-content/uploads/2017/07/download.png"><img src="thumb.webp"></a>',
  ].join("\n"));
  await runYearBatch("2017", { profile: "gov39", galleryLinks: true, root: dir, uploads, backups });
  const html = await readFile(path.join(site, "index.html"), "utf8");
  assert.match(html, /full\.png\.webp\?x=1#top/);
  assert.match(html, /href="wp-content\/uploads\/2017\/07\/shared\.png\.webp"/);
  assert.match(html, /content="wp-content\/uploads\/2017\/07\/shared\.png"/);
  assert.match(html, /href="wp-content\/uploads\/2017\/07\/download\.png"/);
  await assert.rejects(readFile(path.join(uploads, "2017/07/full.png")), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(uploads, "2017/07/shared.png")), png);
  assert.deepEqual(await readFile(path.join(uploads, "2017/07/download.png")), png);
  const report = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-gov39-gallery-2017.json")));
  assert.equal(report.selectionPolicy, "display-and-gallery-images-1");
  assert.equal(report.images.find(image => image.path.endsWith("shared.png")).status, "blocked-references");
});

test("refuses to relocate an unfinished checkpoint when a scanned archive file changed", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-rebind-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const uploads = path.join(dir, "archive/wp-content/uploads");
  await mkdir(path.join(uploads, "2019"), { recursive: true });
  await mkdir(path.join(dir, "docs"));
  await mkdir(path.join(dir, "gov-ca-gov-data"));
  const html = "<p>recorded</p>", digest = value => createHash("sha256").update(value).digest("hex");
  await writeFile(path.join(dir, "docs/index.html"), html);
  await writeFile(path.join(dir, "archive/index.html"), "<p>changed</p>");
  const report = {
    version: 1, year: "2019", uploadsRoot: "/old/archive/uploads", options: webpOptions,
    maxBatchBytes: 100, phase: "rewriting", status: "failed", selectionPolicy: "display-images-1",
    images: [], files: [], metadata: {},
    scannedFiles: [
      { scope: "docs", path: "index.html", sha256: digest(html) },
      { scope: "deployment", path: "index.html", sha256: digest(html) },
    ],
  };
  const file = metadataFile(dir, "gov-ca-gov-webp-2019.json");
  await writeFile(file, JSON.stringify(report));
  await assert.rejects(runYearBatch("2019", {
    root: dir, site: path.join(dir, "docs"), uploads, maxBatchBytes: 100, backups: new Map(), rebindUploads: true,
  }), /Relocated reference file changed/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), report);
});

for (const scenario of ["exact-limit", "would-exceed", "single-over-remaining", "resume-reservation", "resume-relocated", "archive-conflict", "archive-missing",
  "upload-css-conflict", "archive-only"]) {
test(`caps new WebPs and requires an explicit next batch: ${scenario}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-year-batch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const uploads = path.join(dir, "archive/wp-content/uploads");
  await mkdir(path.join(uploads, "2019"), { recursive: true });
  await mkdir(path.join(dir, "docs"));
  await mkdir(path.join(dir, "gov-ca-gov-data"));
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toBuffer();
  const webp = await sharp(png, { animated: true }).autoOrient().webp(webpOptions).toBuffer();
  assert.ok(webp.length < png.length);
  const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
  const backups = new Map();
  for (const name of ["a.png", "b.png", "c.png", "icon.png", "social.png", "orphan.png"]) {
    const relative = `2019/${name}`;
    await writeFile(path.join(uploads, relative), png);
    backups.set(relative, blob);
  }
  await writeFile(path.join(uploads, "2019/a.png.webp"), webp);
  const html = ["a", "b", "c", "icon"].map(name =>
    `<img src="https://www.gov.ca.gov/wp-content/uploads/2019/${name}.png">`).join("\n") +
    '\n<link rel="stylesheet" href="/style.css">' +
    '\n<link rel="stylesheet" href="/wp-content/uploads/2019/site.css">' +
    '\n<link rel="apple-touch-icon" href="/wp-content/uploads/2019/icon.png">' +
    '\n<meta property="og:image" content="/wp-content/uploads/2019/b.png">' +
    '\n<meta name="twitter:image" content="/wp-content/uploads/2019/social.png">';
  await writeFile(path.join(dir, "docs/index.html"), html);
  if (scenario !== "archive-missing") {
    await writeFile(path.join(dir, "archive/index.html"), scenario === "archive-conflict" ? "Edited archive page" : html);
  }
  const css = 'div{background:url("/wp-content/uploads/2019/b.png")}';
  await writeFile(path.join(dir, "docs/style.css"), css);
  await writeFile(path.join(dir, "archive/style.css"), css);
  const uploadCss = 'section{background:url("/wp-content/uploads/2019/a.png")}';
  await mkdir(path.join(dir, "docs/wp-content/uploads/2019"), { recursive: true });
  await writeFile(path.join(dir, "docs/wp-content/uploads/2019/site.css"), uploadCss);
  await writeFile(path.join(uploads, "2019/site.css"), scenario === "upload-css-conflict" ? "Edited archive CSS" : uploadCss);
  if (scenario === "archive-only") {
    await writeFile(path.join(dir, "archive/extra.html"),
      '<a href="/wp-content/uploads/2019/c.png">Download</a>');
  }
  await writeFile(metadataFile(dir, "gov-ca-gov-manifest.json"), JSON.stringify({ pages: [{
    sourceUrl: "https://www.gov.ca.gov/", outputPath: "docs/index.html",
    outputSha256: createHash("sha256").update(html).digest("hex"), transformations: [],
  }] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-css-assets.json"), JSON.stringify({ stylesheets: [{
    sourceUrl: "https://www.gov.ca.gov/style.css", localPath: "style.css",
    outputSha256: createHash("sha256").update(css).digest("hex"),
  }, {
    sourceUrl: "https://www.gov.ca.gov/wp-content/uploads/2019/site.css",
    localPath: "wp-content/uploads/2019/site.css",
    outputSha256: createHash("sha256").update(uploadCss).digest("hex"),
  }] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-webp.json"), JSON.stringify({ version: 1, pages: [] }));
  const inventory = "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/2019/a.png\n";
  await writeFile(path.join(dir, "gov-ca-gov-external-assets.txt"), inventory);
  await writeFile(metadataFile(dir, "gov-ca-gov-upload-verification.json"), "{}");
  const maxBatchBytes = webp.length + (scenario === "would-exceed" ? 1 : scenario === "single-over-remaining" ? -1 : 0);
  const options = { root: dir, site: path.join(dir, "docs"), uploads, backups, maxBatchBytes };
  if (["resume-reservation", "resume-relocated"].includes(scenario)) {
    await writeFile(path.join(uploads, "2019/b.png.webp"), webp);
    const details = {
      sourceSha256: createHash("sha256").update(png).digest("hex"),
      webpSha256: createHash("sha256").update(webp).digest("hex"),
      sourceBytes: png.length, webpBytes: webp.length, backupBlobHash: blob,
    };
    await writeFile(metadataFile(dir, "gov-ca-gov-webp-2019.json"), JSON.stringify({
      version: 1, year: "2019", uploadsRoot: scenario === "resume-relocated" ? "/old/archive/uploads" : uploads, options: webpOptions, maxBatchBytes,
      selectionPolicy: "display-images-1",
      displaySelection: { paths: ["2019/a.png", "2019/b.png", "2019/c.png", "2019/icon.png"],
        icons: ["2019/icon.png"], unresolvedStylesheets: [] },
      phase: "converting", status: "failed", error: "simulated interruption",
      images: [
        { path: "2019/a.png", status: "converted", newWebpBytes: 0, ...details },
        { path: "2019/b.png", status: "writing", newWebpBytes: webp.length, ...details },
        { path: "2019/c.png", status: "pending" },
        { path: "2019/icon.png", status: "protected-icon" },
        { path: "2019/orphan.png", status: "not-displayed" },
        { path: "2019/social.png", status: "not-displayed" },
      ], files: [], scannedFiles: [], metadata: {}, limitations: [],
    }));
  }
  if (["archive-conflict", "archive-missing", "upload-css-conflict"].includes(scenario)) {
    await assert.rejects(runYearBatch("2019", options), /Archive copy (?:missing or differs|differs)/);
    assert.equal(await readFile(path.join(dir, "docs/index.html"), "utf8"), html);
    assert.deepEqual(await readFile(path.join(uploads, "2019/a.png")), png);
    if (scenario === "archive-conflict") {
      assert.equal(await readFile(path.join(dir, "archive/index.html"), "utf8"), "Edited archive page");
    }
    if (scenario === "upload-css-conflict") {
      assert.equal(await readFile(path.join(uploads, "2019/site.css"), "utf8"), "Edited archive CSS");
      await writeFile(path.join(uploads, "2019/site.css"), uploadCss);
    }
    await writeFile(path.join(dir, "archive/index.html"), html);
  }
  if (scenario === "resume-relocated") {
    await assert.rejects(runYearBatch("2019", options), /Batch report or options differ/);
    await writeFile(path.join(uploads, "2019/b.png.webp"), "different");
    await assert.rejects(runYearBatch("2019", { ...options, rebindUploads: true }), /Relocated WebP missing or changed/);
    await writeFile(path.join(uploads, "2019/b.png.webp"), webp);
  }
  await runYearBatch("2019", { ...options, rebindUploads: scenario === "resume-relocated" });
  const first = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-2019.json")));
  assert.equal(first.status, "paused-at-limit");
  assert.equal(await readFile(path.join(dir, "gov-ca-gov-external-assets.txt"), "utf8"), inventory);
  if (scenario === "resume-relocated") {
    assert.equal(first.uploadsRoot, uploads);
    assert.deepEqual(first.uploadsRootHistory, ["/old/archive/uploads"]);
  }
  if (scenario === "single-over-remaining") {
    assert.equal(first.summary.newWebpBytes, 0);
    assert.equal(first.summary.pending, 2);
    assert.equal(first.images.find(image => image.path === "2019/b.png").status, "pending");
    await assert.rejects(readFile(path.join(uploads, "2019/b.png.webp")), { code: "ENOENT" });
    return;
  }
  assert.equal(first.summary.newWebpBytes, webp.length);
  assert.equal(first.summary.pending, 1);
  assert.equal(first.summary.protectedIcons, 1);
  assert.equal(first.summary.notDisplayed, 2);
  assert.deepEqual(first.images.map(i => [i.path, i.status, i.newWebpBytes]), [
    ["2019/a.png", "deleted", 0], ["2019/b.png", "blocked-references", webp.length], ["2019/c.png", "pending", undefined],
    ["2019/icon.png", "protected-icon", undefined], ["2019/orphan.png", "not-displayed", undefined],
    ["2019/social.png", "not-displayed", undefined],
  ]);
  assert.deepEqual(await readFile(path.join(uploads, "2019/c.png")), png);
  await assert.rejects(readFile(path.join(uploads, "2019/c.png.webp")), { code: "ENOENT" });
  const afterFirst = await readFile(path.join(dir, "docs/index.html"), "utf8");
  assert.equal(await readFile(path.join(dir, "archive/index.html"), "utf8"), afterFirst);
  const afterCss = await readFile(path.join(dir, "docs/style.css"), "utf8");
  assert.match(afterCss, /b\.png\.webp/);
  assert.equal(await readFile(path.join(dir, "archive/style.css"), "utf8"), afterCss);
  const afterUploadCss = await readFile(path.join(dir, "docs/wp-content/uploads/2019/site.css"), "utf8");
  assert.match(afterUploadCss, /a\.png\.webp/);
  assert.equal(await readFile(path.join(uploads, "2019/site.css"), "utf8"), afterUploadCss);
  assert.match(afterFirst, /a\.png\.webp/);
  assert.match(afterFirst, /b\.png\.webp/);
  assert.match(afterFirst, /c\.png"/);
  assert.match(afterFirst, /og:image" content="\/wp-content\/uploads\/2019\/b\.png"/);
  assert.match(afterFirst, /apple-touch-icon" href="\/wp-content\/uploads\/2019\/icon\.png"/);
  assert.deepEqual(await readFile(path.join(uploads, "2019/b.png")), png);
  await assert.rejects(readFile(path.join(uploads, "2019/icon.png.webp")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(uploads, "2019/social.png.webp")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(uploads, "2019/orphan.png.webp")), { code: "ENOENT" });
  if (scenario === "exact-limit") {
    for (const changedSide of ["docs", "archive"]) {
      const checkpoint = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-2019.json")));
      checkpoint.phase = "rewriting";
      checkpoint.status = "failed";
      await writeFile(metadataFile(dir, "gov-ca-gov-webp-2019.json"), JSON.stringify(checkpoint));
      await writeFile(path.join(dir, changedSide, "index.html"), html);
      await runYearBatch("2019", options);
      assert.equal(await readFile(path.join(dir, "docs/index.html"), "utf8"), afterFirst);
      assert.equal(await readFile(path.join(dir, "archive/index.html"), "utf8"), afterFirst);
    }
  }
  await assert.rejects(runYearBatch("2019", options), /--next-batch/);
  assert.equal(JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-2019.json"))).status, "paused-at-limit");
  if (scenario === "resume-relocated") {
    const checkpoint = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-2019.json")));
    checkpoint.uploadsRoot = "/old/archive/uploads";
    await writeFile(metadataFile(dir, "gov-ca-gov-webp-2019.json"), JSON.stringify(checkpoint));
    await assert.rejects(runYearBatch("2019", { ...options, nextBatch: true }), /Batch report or options differ/);
  }
  await runYearBatch("2019", { ...options, nextBatch: true, rebindUploads: scenario === "resume-relocated" });
  const second = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-2019-batch-0002.json")));
  if (scenario === "resume-relocated") assert.equal(second.previousUploadsRoot, "/old/archive/uploads");
  assert.equal(second.status, scenario === "archive-only" ? "completed-with-exceptions" : "completed");
  assert.equal(second.summary.newWebpBytes, webp.length);
  assert.equal(second.summary.pending, 0);
  assert.match(await readFile(path.join(dir, "docs/index.html"), "utf8"), /c\.png\.webp/);
  assert.equal(await readFile(path.join(dir, "archive/index.html"), "utf8"),
    await readFile(path.join(dir, "docs/index.html"), "utf8"));
  if (scenario === "archive-only") {
    assert.deepEqual(await readFile(path.join(uploads, "2019/c.png")), png);
    assert.deepEqual(second.images[0].remainingReferences, ["deployment/extra.html"]);
  }
  await assert.rejects(runYearBatch("2019", { ...options, nextBatch: true }), /No completed, paused batch/);
});
}

test("converts slider folders together, rewrites image wrappers, and keeps originals with download links", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-slider-batch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const uploads = path.join(dir, "archive/wp-content/uploads");
  await mkdir(path.join(uploads, "slider/cache"), { recursive: true });
  await mkdir(path.join(uploads, "slider4"), { recursive: true });
  await mkdir(path.join(dir, "docs"));
  await mkdir(path.join(dir, "gov-ca-gov-data"));
  const jpg = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } })
    .jpeg({ quality: 95 }).toBuffer();
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "blue" } })
    .png().toBuffer();
  const paths = [
    { path: "slider/cache/photo.jpg", bytes: jpg },
    { path: "slider4/banner.png", bytes: png },
  ];
  const backups = new Map();
  for (const { path: relative, bytes } of paths) {
    await writeFile(path.join(uploads, relative), bytes);
    backups.set(relative, createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));
  }
  const html = `<a href="/wp-content/uploads/slider/cache/photo.jpg"><img src="/wp-content/uploads/slider/cache/photo.jpg"></a>
<a href="/wp-content/uploads/slider4/banner.png"><img src="/wp-content/uploads/slider4/banner.png"></a>
<a href="/wp-content/uploads/slider4/banner.png">Download original</a>`;
  await writeFile(path.join(dir, "docs/index.html"), html);
  await writeFile(path.join(dir, "archive/index.html"), html);
  await writeFile(metadataFile(dir, "gov-ca-gov-manifest.json"), JSON.stringify({ pages: [{
    sourceUrl: "https://www.gov.ca.gov/", outputPath: "docs/index.html",
    outputSha256: createHash("sha256").update(html).digest("hex"), transformations: [],
  }] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-css-assets.json"), JSON.stringify({ stylesheets: [] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-webp.json"), JSON.stringify({ version: 1, pages: [] }));
  await writeFile(path.join(dir, "gov-ca-gov-external-assets.txt"), "");
  await writeFile(metadataFile(dir, "gov-ca-gov-upload-verification.json"), "{}");

  await runYearBatch("slider-assets", { root: dir, site: path.join(dir, "docs"), uploads, backups });
  const report = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp-slider-assets.json")));
  const updated = await readFile(path.join(dir, "docs/index.html"), "utf8");
  const mapping = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-webp.json")));
  assert.equal(report.summary.deleted, 1);
  assert.equal(report.summary.retained, 1);
  assert.equal(report.images.find(image => image.path === "slider/cache/photo.jpg").status, "deleted");
  assert.equal(report.images.find(image => image.path === "slider4/banner.png").status, "blocked-references");
  assert.match(updated, /href="\/wp-content\/uploads\/slider\/cache\/photo\.jpg\.webp"><img src="\/wp-content\/uploads\/slider\/cache\/photo\.jpg\.webp"/);
  assert.match(updated, /href="\/wp-content\/uploads\/slider4\/banner\.png\.webp"><img src="\/wp-content\/uploads\/slider4\/banner\.png\.webp"/);
  assert.match(updated, /href="\/wp-content\/uploads\/slider4\/banner\.png">Download original/);
  assert.equal(await readFile(path.join(dir, "archive/index.html"), "utf8"), updated);
  assert.deepEqual(mapping.batchReports, ["gov-ca-gov-data/gov-ca-gov-webp-slider-assets.json"]);
  await assert.rejects(readFile(path.join(uploads, "slider/cache/photo.jpg")), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(uploads, "slider4/banner.png")), png);
});

test("updates the primary Gov40 archive directly without a separate docs copy", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "webp-primary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "archive"), uploads = path.join(site, "wp-content/uploads");
  await mkdir(path.join(uploads, "2019/01"), { recursive: true });
  await mkdir(path.join(dir, "gov-ca-gov-data"));
  const png = await sharp({ create: { width: 120, height: 100, channels: 3, background: "red" } }).png().toBuffer();
  await writeFile(path.join(uploads, "2019/01/photo.png"), png);
  await writeFile(path.join(uploads, "2019/01/other.png"), png);
  const html = '<img src="/wp-content/uploads/2019/01/photo.png"><img src="/wp-content/uploads/2019/01/other.png">';
  await writeFile(path.join(site, "index.html"), html);
  const archiveOnly = '<img src="/wp-content/uploads/2019/01/other.png">';
  await writeFile(path.join(site, "unrecorded.html"), archiveOnly);
  await writeFile(metadataFile(dir, "gov-ca-gov-manifest.json"), JSON.stringify({ pages: [{
    sourceUrl: "https://www.gov.ca.gov/", outputPath: "docs/index.html",
    outputSha256: createHash("sha256").update(html).digest("hex"), transformations: [],
  }] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-css-assets.json"), JSON.stringify({ stylesheets: [] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-webp.json"), JSON.stringify({ version: 1, pages: [] }));
  await writeFile(metadataFile(dir, "gov-ca-gov-upload-verification.json"), "{}");
  await writeFile(path.join(dir, "gov-ca-gov-external-assets.txt"), "");
  const blob = createHash("sha1").update(`blob ${png.length}\0`).update(png).digest("hex");
  await runYearBatch("2019", { root: dir, uploads,
    backups: new Map([["2019/01/photo.png", blob], ["2019/01/other.png", blob]]) });
  const updated = await readFile(path.join(site, "index.html"), "utf8");
  assert.match(updated, /photo\.png\.webp/);
  await assert.rejects(readFile(path.join(uploads, "2019/01/photo.png")), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(uploads, "2019/01/other.png")), png);
  assert.equal(await readFile(path.join(site, "unrecorded.html"), "utf8"), archiveOnly);
  const manifest = JSON.parse(await readFile(metadataFile(dir, "gov-ca-gov-manifest.json"), "utf8"));
  assert.equal(manifest.pages[0].outputSha256, createHash("sha256").update(updated).digest("hex"));
});
