import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSitemaps, generateSitemaps } from "./generate_sitemaps.mjs";

const archive = "https://www.archive.gov.ca.gov/archive/gov40/";
const digest = value => createHash("sha256").update(value).digest("hex");

test("generates one sitemap and splits at the 50,000 URL limit", () => {
  const urls = Array.from({ length: 50_001 }, (_, index) => `${archive}${String(index).padStart(5, "0")}/`);
  const single = buildSitemaps(urls.slice(0, 50_000));
  assert.equal(single.index, false);
  assert.deepEqual(single.files.map(file => file.name), ["sitemap.xml"]);
  assert.equal((single.files[0].content.match(/<url>/g) || []).length, 50_000);
  const split = buildSitemaps(urls.reverse());
  assert.equal(split.index, true);
  assert.deepEqual(split.files.map(file => file.name), ["sitemap0.xml", "sitemap1.xml", "sitemap.xml"]);
  assert.equal((split.files[0].content.match(/<url>/g) || []).length, 50_000);
  assert.equal((split.files[1].content.match(/<url>/g) || []).length, 1);
  assert.match(split.files[0].content, new RegExp(`${archive}00000/`));
  assert.match(split.files[2].content, new RegExp(`${archive}sitemap1\\.xml`));
});

test("splits by uncompressed XML bytes and escapes URL values", () => {
  const first = `${archive}a&b/`, second = `${archive}c&d/`;
  const one = buildSitemaps([first]);
  const limit = Buffer.byteLength(one.files[0].content);
  assert.match(one.files[0].content, /a&amp;b/);
  const split = buildSitemaps([second, first], { maxBytes: limit });
  assert.equal(split.index, true);
  assert.ok(split.files.slice(0, 2).every(file => Buffer.byteLength(file.content) <= limit));
  assert.throws(() => buildSitemaps([first], { maxBytes: limit - 1 }), /exceeds byte limit/);
});

test("splits before exceeding 50 MiB even with fewer than 50,000 URLs", () => {
  const suffix = "x".repeat(1940);
  const urls = Array.from({ length: 27_000 }, (_, index) =>
    `${archive}${String(index).padStart(5, "0")}${suffix}/`);
  const result = buildSitemaps(urls);
  assert.equal(result.index, true);
  assert.equal(result.files.length, 3);
  const sizes = result.files.slice(0, 2).map(file => Buffer.byteLength(file.content));
  assert.ok(sizes.every(size => size <= 50 * 1024 * 1024));
  assert.ok(sizes[0] + Buffer.byteLength(`  <url><loc>${urls[0]}</loc></url>\n`) > 50 * 1024 * 1024);
});

test("generates from hash-verified indexable canonical pages and preserves unmanaged files", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sitemap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = path.join(dir, "docs");
  await mkdir(site);
  const manifest = { pages: [] };
  async function add(name, head, status = "generated") {
    const relative = name ? `${name}/index.html` : "index.html";
    const html = `<!doctype html><html><head>${head}</head><body></body></html>`;
    await mkdir(path.dirname(path.join(site, relative)), { recursive: true });
    await writeFile(path.join(site, relative), html);
    manifest.pages.push({ sourceUrl: `https://www.gov.ca.gov/${name ? `${name}/` : ""}`,
      outputPath: `docs/${relative}`, outputStatus: status, outputSha256: digest(html) });
  }
  await add("z", `<link rel="canonical" href="${archive}z/">`);
  await add("", `<link rel="canonical" href="${archive}">`);
  await add("noindex", '<meta name="ROBOTS" content="follow, NOINDEX">');
  await add("googlebot", '<meta name="googlebot" content="none">');
  await add("other", `<link rel="canonical" href="${archive}">`);
  await add("pending", "", "pending");
  const manifestFile = path.join(dir, "manifest.json");
  await writeFile(manifestFile, JSON.stringify(manifest));
  const result = await generateSitemaps({ site, manifestFile });
  assert.deepEqual(result, { pages: 5, urls: 2, noindex: 2, nonCanonical: 1, sitemaps: 1, index: false, stale: [] });
  const sitemap = await readFile(path.join(site, "sitemap.xml"), "utf8");
  assert.ok(sitemap.indexOf(`<loc>${archive}</loc>`) < sitemap.indexOf(`<loc>${archive}z/</loc>`));
  assert.doesNotMatch(sitemap, /noindex|pending|other/);
  assert.match(sitemap, /<urlset /);
  assert.equal((await generateSitemaps({ site, manifestFile })).urls, 2);
  await writeFile(path.join(site, "index.html"), "changed");
  await assert.rejects(generateSitemaps({ site, manifestFile }), /Generated page changed/);
  await writeFile(path.join(site, "index.html"), '<html><head><link rel="canonical" href="' + archive + '"></head><body></body></html>');
  manifest.pages[1].outputSha256 = digest(await readFile(path.join(site, "index.html")));
  await writeFile(manifestFile, JSON.stringify(manifest));
  await writeFile(path.join(site, "sitemap.xml"), "<unmanaged/>");
  await assert.rejects(generateSitemaps({ site, manifestFile }), /not managed/);
  assert.equal(await readFile(path.join(site, "sitemap.xml"), "utf8"), "<unmanaged/>");
});
