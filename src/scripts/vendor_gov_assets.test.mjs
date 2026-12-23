import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { AssetResponseError, canonicalAssetUrl, discoverHtmlAssets, removeWpformsAnalytics, rewriteHtmlAssets, runGovAssetsBatch, updateFailureStatus } from "./vendor_gov_assets.mjs";

test("discovers Gov and archive JS/CSS links but leaves third-party references alone", () => {
  const html = `<base href="https://www.gov.ca.gov/news/"><link rel="stylesheet" href="//gov.ca.gov/wp-content/theme.css?v=1">
    <script src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a11y.js"></script>
    <script src="https://cdn.example.com/plugin.js"></script><script src="../assets/local.js"></script>
    <style>@import url("/wp-content/inline.css?v=3");</style>`;
  const assets = discoverHtmlAssets(html, "https://www.gov.ca.gov/news/story/");
  assert.deepEqual(assets.map(({ type, url, localPath }) => ({ type, url, localPath })), [
    { type: "css", url: "https://www.gov.ca.gov/wp-content/theme.css?v=1", localPath: "wp-content/theme.css" },
    { type: "js", url: "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a11y.js", localPath: "wp-content/uploads/a11y.js" },
    { type: "css", url: "https://www.gov.ca.gov/wp-content/inline.css?v=3", localPath: "wp-content/inline.css" },
  ]);
  const inventoryAssets = discoverHtmlAssets(html, "https://www.gov.ca.gov/news/story/", {
    sourceLocations: false,
  });
  assert.deepEqual(inventoryAssets.map(({ type, url, localPath }) => ({ type, url, localPath })),
    assets.map(({ type, url, localPath }) => ({ type, url, localPath })));
  assert.ok(inventoryAssets.every(asset => asset.location === undefined));
  assert.equal(canonicalAssetUrl("https://www.archive.gov.ca.gov/archive/other/a.js", "https://www.gov.ca.gov/", "js"), null);
  assert.equal(canonicalAssetUrl("https://www.gov.ca.gov/wp-content/themes/module//module.js",
    "https://www.gov.ca.gov/", "js").localPath, "wp-content/themes/module/module.js");
});

test("rewrites only matched attributes to portable page-relative paths", () => {
  const html = `<link rel=stylesheet href="https://www.gov.ca.gov/wp-content/css/site.css?v=1&amp;x=2#top">
    <style>@import "https://www.gov.ca.gov/wp-content/css/inline.css?v=2";</style>
    <script src="https://cdn.example.com/keep.js"></script>`;
  const assets = discoverHtmlAssets(html, "https://www.gov.ca.gov/a/b/");
  assert.equal(rewriteHtmlAssets(html, "a/b/index.html", "https://www.gov.ca.gov/a/b/",
    new Map(assets.map(asset => [asset.url, asset.localPath]))),
  `<link rel=stylesheet href="../../wp-content/css/site.css?v=1&amp;x=2#top">
    <style>@import "../../wp-content/css/inline.css?v=2";</style>
    <script src="https://cdn.example.com/keep.js"></script>`);
});

for (const different of [false, true]) {
  test(`CSS query variants ${different ? "stop on different contents" : "share one file across batches"}`, async t => {
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "css-query-variants-"));
    t.after(() => rm(workRoot, { recursive: true, force: true }));
    const site = path.join(workRoot, "docs");
    const archive = path.join(workRoot, "archive");
    const html = `<link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/site.css?v=1&amp;x=2#one">
<link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/site.css?v=2#two">`;
    await mkdir(site);
    await mkdir(archive);
    await mkdir(path.join(workRoot, "gov-ca-gov-data"));
    await writeFile(path.join(site, "index.html"), html);
    await writeFile(path.join(archive, "index.html"), html);
    await writeFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "");
    const fetchRemote = async url =>
      Buffer.from(different && url.endsWith("?v=2") ? "body{color:blue}" : "body{color:red}");
    const options = { workRoot, site, archive, limit: 1, offset: different ? 0 : 1, type: "css", fetchRemote,
      webpImages: new Set(), archivedImages: [] };
    await runGovAssetsBatch(options);
    const first = await readFile(path.join(site, "index.html"), "utf8");
    assert.match(first, different ? /href="wp-content\/site\.css\?v=1&amp;x=2#one"/ :
      /href="wp-content\/site\.css\?v=2#two"/);
    if (different) {
      await assert.rejects(runGovAssetsBatch(options), /CSS variants differ/);
      assert.equal(await readFile(path.join(site, "index.html"), "utf8"), first);
      assert.equal(await readFile(path.join(site, "wp-content/site.css"), "utf8"), "body{color:red}");
    } else {
      await runGovAssetsBatch({ ...options, offset: 0 });
      const after = await readFile(path.join(site, "index.html"), "utf8");
      assert.match(after, /href="wp-content\/site\.css\?v=1&amp;x=2#one"/);
      assert.match(after, /href="wp-content\/site\.css\?v=2#two"/);
      assert.equal(await readFile(path.join(archive, "index.html"), "utf8"), after);
      assert.equal(await readFile(path.join(archive, "wp-content/site.css"), "utf8"), "body{color:red}");
    }
    assert.deepEqual(await readdir(path.join(site, "wp-content")), ["site.css"]);
  });
}

test("removes only the confirmed Gov WPForms analytics scripts", () => {
  const html = `<script src="/wp-content/plugins/wpforms/assets/js/frontend/analytics.min.js?v=1"></script>
<script src="https://www.gov.ca.gov/wp-content/plugins/wpforms/assets/pro/js/frontend/analytics-pro.min.js?v=1"></script>
<script src="https://example.com/wp-content/plugins/wpforms/assets/js/frontend/analytics.min.js"></script>
<script src="/wp-content/plugins/wpforms/assets/js/frontend/wpforms.min.js"></script>`;
  const result = removeWpformsAnalytics(html, "https://www.gov.ca.gov/contact/");
  assert.equal(result.removed.length, 2);
  assert.doesNotMatch(result.html, /www\.gov\.ca\.gov\/wp-content\/plugins\/wpforms\/assets\/pro/);
  assert.match(result.html, /example\.com/);
  assert.match(result.html, /wpforms\.min\.js/);
});

test("classifies historical failures without masking missing or changed copies", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vendor-failure-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "docs"), archive = path.join(dir, "archive");
  await mkdir(site);
  await mkdir(archive);
  await writeFile(path.join(site, "a.css"), "good");
  await writeFile(path.join(archive, "a.css"), "changed");
  const record = { localPath: "a.css", outputSha256: createHash("sha256").update("good").digest("hex") };
  const report = { failures: [{ url: "a" }, { url: "a" }, { url: "b" }], unavailable: [{ url: "b" }] };
  await updateFailureStatus(report, new Map([["a", record]]), site, archive);
  assert.deepEqual(report.currentFailures, ["a"]);
  assert.deepEqual(report.inactiveFailures, [{ url: "b", disposition: "unavailable" }]);
  assert.equal(report.failures.length, 3);
  await writeFile(path.join(archive, "a.css"), "good");
  await updateFailureStatus(report, new Map([["a", record]]), site, archive);
  assert.deepEqual(report.currentFailures, []);
  assert.deepEqual(report.inactiveFailures, [
    { url: "a", disposition: "localized" }, { url: "b", disposition: "unavailable" },
  ]);
});

test("captures CSS dependency trees and JS in repeatable batches and mirrors relative links", async t => {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), "vendor-gov-assets-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const site = path.join(workRoot, "docs");
  const archive = path.join(workRoot, "archive", "gov40");
  const pagePath = "news/story/index.html";
  const html = `<html><head><link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/themes/site.css?ver=1">
    <script src="https://www.gov.ca.gov/wp-content/plugins/site.js?ver=2"></script>
    <script src="https://cdn.example.com/external.js"></script></head></html>`;
  await mkdir(path.join(site, path.dirname(pagePath)), { recursive: true });
  await mkdir(path.join(archive, path.dirname(pagePath)), { recursive: true });
  await mkdir(path.join(archive, "wp-content/uploads"), { recursive: true });
  await writeFile(path.join(archive, "wp-content/uploads/present.jpg"), "image");
  await mkdir(path.join(workRoot, "gov-ca-gov-data"), { recursive: true });
  await writeFile(path.join(site, pagePath), html);
  await writeFile(path.join(archive, pagePath), html);
  await writeFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-css-assets.json"),
    JSON.stringify({ version: 1, stylesheets: [] }));
  await writeFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-manifest.json"),
    JSON.stringify({ pages: [{ outputPath: `docs/${pagePath}`, outputSha256: "old" }] }));
  await writeFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "");

  const image = "https://www.gov.ca.gov/wp-content/plugins/design-system-wordpress/build/fonts/gov-seal.svg";
  const archivedImage = "https://www.archive.gov.ca.gov/archive/gov40/wp-content/plugins/design-system-wordpress/build/fonts/gov-seal.svg";
  const archivedImages = [{ sourceUrl: image, archiveUrl: archivedImage, sha256: "a".repeat(64) }];
  const sources = new Map([
    ["https://www.gov.ca.gov/wp-content/themes/site.css?ver=1",
      `@import "parts/base.css?v=3#section"; .hero{background:url("/wp-content/uploads/hero.jpg?size=2#image")} .seal{background:url("${image}")} .present{background:url("/wp-content/uploads/present.jpg")} .missing{background:url("/wp-content/uploads/missing.jpg")} .converted{background:url("/wp-content/uploads/2019/asset.png")} @font-face{src:url("/wp-includes/fonts/dashicons.eot?v=1#iefix")}`],
    ["https://www.gov.ca.gov/wp-content/themes/parts/base.css?v=3", ".base{color:red}"],
    ["https://www.gov.ca.gov/wp-content/plugins/site.js?ver=2", "window.siteReady = true;"],
  ]);
  const fetchRemote = async url => {
    assert.ok(sources.has(url), `unexpected fetch: ${url}`);
    return Buffer.from(sources.get(url));
  };
  const first = await runGovAssetsBatch({ workRoot, site, archive, limit: 10, type: "css", fetchRemote, webpImages: new Set(["2019/asset.png"]), archivedImages });
  assert.equal(first.directAssetsCaptured, 1);
  assert.equal(first.cssDependenciesCaptured, 1);
  assert.equal(first.pagesRelinked, 1);
  assert.equal(first.remainingDirectAssets, 1);
  const linkedAfterFirst = await readFile(path.join(site, pagePath), "utf8");
  assert.match(linkedAfterFirst, /href="\.\.\/\.\.\/wp-content\/themes\/site\.css\?ver=1"/);
  assert.match(linkedAfterFirst, /src="https:\/\/www\.gov\.ca\.gov\/wp-content\/plugins\/site\.js\?ver=2"/);
  assert.equal(await readFile(path.join(archive, pagePath), "utf8"), linkedAfterFirst);

  const second = await runGovAssetsBatch({ workRoot, site, archive, limit: 10, type: "js", fetchRemote, webpImages: new Set(), archivedImages: [] });
  assert.equal(second.directAssetsCaptured, 1);
  assert.equal(second.remainingDirectAssets, 0);
  const linkedAfterSecond = await readFile(path.join(site, pagePath), "utf8");
  assert.match(linkedAfterSecond, /src="\.\.\/\.\.\/wp-content\/plugins\/site\.js\?ver=2"/);
  assert.match(linkedAfterSecond, /https:\/\/cdn\.example\.com\/external\.js/);
  assert.equal(await readFile(path.join(archive, pagePath), "utf8"), linkedAfterSecond);
  const css = await readFile(path.join(site, "wp-content/themes/site.css"), "utf8");
  assert.match(css, /@import "parts\/base\.css\?v=3#section"/);
  assert.match(css, /https:\/\/www\.archive\.gov\.ca\.gov\/archive\/gov40\/wp-content\/uploads\/hero\.jpg\?size=2#image/);
  assert.ok(css.includes(archivedImage));
  assert.equal(await readFile(path.join(archive, "wp-content/themes/site.css"), "utf8"), css);
  assert.match(await readFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "utf8"),
    /https:\/\/www\.gov\.ca\.gov\/wp-content\/uploads\/hero\.jpg\?size=2#image/);
  const inventory = await readFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "utf8");
  assert.ok(inventory.includes("https://www.gov.ca.gov/wp-content/uploads/missing.jpg"));
  assert.ok(!inventory.includes("https://www.gov.ca.gov/wp-content/uploads/present.jpg"));
  assert.ok(!inventory.includes("https://www.gov.ca.gov/wp-content/uploads/2019/asset.png"));
  assert.match(css, /2019\/asset\.png\.webp/);
  assert.ok(!inventory.includes("https://www.gov.ca.gov/wp-includes/fonts/dashicons.eot?v=1#iefix"));
  assert.match(css, /url\("\.\.\/\.\.\/wp-includes\/fonts\/dashicons\.eot\?v=1#iefix"\)/);
  assert.ok(!(await readFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "utf8")).includes(image));
});

test("vendors into the primary archive only after checking the recorded page hash", async t => {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), "vendor-primary-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const site = path.join(workRoot, "site");
  await mkdir(path.join(site, "wp-content/uploads"), { recursive: true });
  await mkdir(path.join(workRoot, "gov-ca-gov-data"));
  const html = '<link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/themes/site.css">';
  await writeFile(path.join(site, "index.html"), html);
  const manifestFile = path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-manifest.json");
  const manifest = { pages: [{ outputPath: "docs/index.html", outputSha256: "wrong", transformations: [] }] };
  await writeFile(manifestFile, JSON.stringify(manifest));
  await writeFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-css-assets.json"),
    JSON.stringify({ version: 1, stylesheets: [] }));
  await writeFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "");
  const options = { workRoot, site, archive: site, fetchRemote: async () => Buffer.from("body{color:red}"),
    webpImages: new Set(), archivedImages: [] };
  await assert.rejects(runGovAssetsBatch(options), /unrecorded or changed/);
  assert.equal(await readFile(path.join(site, "index.html"), "utf8"), html);
  manifest.pages[0].outputSha256 = createHash("sha256").update(html).digest("hex");
  await writeFile(manifestFile, JSON.stringify(manifest));
  await runGovAssetsBatch(options);
  const updated = await readFile(path.join(site, "index.html"), "utf8");
  assert.match(updated, /href="wp-content\/themes\/site\.css"/);
  const saved = JSON.parse(await readFile(manifestFile, "utf8"));
  assert.equal(saved.pages[0].outputSha256, createHash("sha256").update(updated).digest("hex"));
});

test("records unavailable assets and continues with later batches", async t => {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), "vendor-gov-assets-404-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const site = path.join(workRoot, "docs");
  const archive = path.join(workRoot, "archive", "gov40");
  const htmlPath = "index.html";
  const html = `<link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/missing.css">
    <script src="https://www.gov.ca.gov/wp-content/available.js"></script>`;
  await mkdir(site, { recursive: true });
  await mkdir(archive, { recursive: true });
  await mkdir(path.join(workRoot, "gov-ca-gov-data"), { recursive: true });
  await writeFile(path.join(site, htmlPath), html);
  await writeFile(path.join(archive, htmlPath), html);
  await writeFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-css-assets.json"),
    JSON.stringify({ version: 1, stylesheets: [] }));
  await writeFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-manifest.json"),
    JSON.stringify({ pages: [] }));
  await writeFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "");
  const fetchRemote = async (url, type) => {
    if (type === "css") throw new AssetResponseError(url, 404, "text/html", url);
    return Buffer.from("window.loaded = true;");
  };
  const first = await runGovAssetsBatch({ workRoot, site, archive, limit: 1, fetchRemote, webpImages: new Set(), archivedImages: [] });
  assert.equal(first.directAssetsUnavailable, 1);
  assert.equal(first.remainingDirectAssets, 1);
  const second = await runGovAssetsBatch({ workRoot, site, archive, limit: 1, fetchRemote, webpImages: new Set(), archivedImages: [] });
  assert.equal(second.directAssetsCaptured, 1);
  assert.equal(second.remainingDirectAssets, 0);
  const report = JSON.parse(await readFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-assets-report.json"), "utf8"));
  assert.equal(report.unavailable[0].status, 404);
  assert.equal(report.unavailable[0].url, "https://www.gov.ca.gov/wp-content/missing.css");
  assert.match(await readFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "utf8"),
    /https:\/\/www\.gov\.ca\.gov\/wp-content\/missing\.css/);
  assert.match(await readFile(path.join(site, htmlPath), "utf8"),
    /src="wp-content\/available\.js"/);
  assert.match(await readFile(path.join(site, htmlPath), "utf8"),
    /href="https:\/\/www\.gov\.ca\.gov\/wp-content\/missing\.css"/);
  const retry = { workRoot, site, archive, limit: 1, type: "css", retryUnavailable: true,
    fetchRemote, webpImages: new Set(), archivedImages: [] };
  await runGovAssetsBatch(retry);
  const retried = JSON.parse(await readFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-assets-report.json"), "utf8"));
  assert.equal(retried.unavailable.length, 1);
  assert.equal(retried.unavailableHistory[0].disposition, "retried-unavailable");
  await runGovAssetsBatch({ ...retry, fetchRemote: async () => Buffer.from("body{color:red}") });
  const resolved = JSON.parse(await readFile(path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-assets-report.json"), "utf8"));
  assert.equal(resolved.unavailable.length, 0);
  assert.equal(resolved.unavailableHistory[1].disposition, "localized");
  assert.match(await readFile(path.join(site, htmlPath), "utf8"), /href="wp-content\/missing\.css"/);
});

test("records HTTP 429 and stops before writing partial output", async t => {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), "vendor-gov-assets-429-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const site = path.join(workRoot, "docs");
  const archive = path.join(workRoot, "archive", "gov40");
  const pagePath = "index.html";
  const html = `<script src="https://www.gov.ca.gov/wp-content/plugins/limited.js"></script>`;
  await mkdir(site, { recursive: true });
  await mkdir(archive, { recursive: true });
  await mkdir(path.join(workRoot, "gov-ca-gov-data"), { recursive: true });
  await writeFile(path.join(site, pagePath), html);
  await writeFile(path.join(archive, pagePath), html);
  await writeFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "");

  await assert.rejects(runGovAssetsBatch({
    workRoot,
    site,
    archive,
    limit: 1,
    fetchRemote: async url => {
      throw new AssetResponseError(url, 429, "text/html", url);
    },
    webpImages: new Set(),
    archivedImages: [],
  }), error => error.status === 429);

  const report = JSON.parse(await readFile(
    path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-assets-report.json"), "utf8",
  ));
  assert.equal(report.failures[0].status, 429);
  assert.equal(report.failures[0].url, "https://www.gov.ca.gov/wp-content/plugins/limited.js");
  assert.deepEqual(report.currentFailures, ["https://www.gov.ca.gov/wp-content/plugins/limited.js"]);
  assert.equal(await readFile(path.join(site, pagePath), "utf8"), html);
  assert.equal(await readFile(path.join(archive, pagePath), "utf8"), html);

  const resumed = await runGovAssetsBatch({
    workRoot, site, archive, limit: 1,
    fetchRemote: async () => Buffer.from("window.loaded = true;"),
    webpImages: new Set(),
    archivedImages: [],
  });
  assert.equal(resumed.failedAssets, 0);
  const updated = JSON.parse(await readFile(
    path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-assets-report.json"), "utf8",
  ));
  assert.equal(updated.failures.length, 1);
  assert.deepEqual(updated.currentFailures, []);
  assert.deepEqual(updated.inactiveFailures, [{
    url: "https://www.gov.ca.gov/wp-content/plugins/limited.js", disposition: "localized",
  }]);
});
