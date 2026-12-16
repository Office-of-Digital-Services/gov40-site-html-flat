import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditPages, inspectStylesheets, loadCache, main, scriptSignals, validateScenario } from "./audit_upload_dependencies.mjs";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "upload-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["site", "uploads", "cache"]) await mkdir(path.join(dir, name));
  return Object.fromEntries(["site", "uploads", "cache"].map(name => [name, path.join(dir, name)]));
}

test("validates page paths, actions, and viewports", () => {
  assert.throws(() => validateScenario({ pages: [{ path: "//example.com/" }] }), /local/);
  assert.throws(() => validateScenario({ pages: [{ path: "/", actions: [{ type: "evaluate" }] }] }), /Actions/);
  assert.throws(() => validateScenario({ pages: [{ path: "/" }], viewports: [{ width: 0, height: 1 }] }), /viewports/);
  assert.equal(validateScenario({ pages: [{ path: "/" }] }).viewports.length, 2);
});

test("flags scripts for manual review without treating signals as proof", () => {
  assert.deepEqual(scriptSignals('let photo = new Image(); photo.src = "/wp-content/uploads/a.jpg?resize=1,1";'),
    ["imageElement", "sourceMutation", "uploadsPath", "resizeParameter"]);
  assert.deepEqual(scriptSignals("console.log('hello')"), []);
});

test("rejects missing archive uploads and retired staging modes", async t => {
  const f = await fixture(t);
  await assert.rejects(auditPages({ site: f.site, uploads: path.join(f.site, "missing"),
    cache: new Map(), scenario: { pages: [{ path: "/" }] } }), { code: "ENOENT" });
  await assert.rejects(main(["--uploads", "verified"]), /Invalid option or missing value: --uploads/);
});

test("checks cached stylesheet hashes and follows imports to upload dependencies", async t => {
  const f = await fixture(t);
  const css = '@import url("https://www.gov.ca.gov/wp-content/uploads/nested");';
  await writeFile(path.join(f.cache, "style.css"), css);
  await writeFile(path.join(f.uploads, "nested"), 'a { background: url("photo.jpg?x=1"); }');
  await writeFile(path.join(f.uploads, "photo.jpg"), "image");
  const manifest = path.join(f.cache, "manifest.json");
  await writeFile(manifest, JSON.stringify([{
    url: "https://example.com/style.css", path: "style.css",
    sha256: createHash("sha256").update(css).digest("hex"),
  }]));
  const cache = await loadCache(manifest, f.cache);
  const result = await inspectStylesheets(["https://example.com/style.css", "https://example.com/missing.css"],
    cache, f.uploads);
  assert.deepEqual(result.unresolved, ["https://example.com/missing.css"]);
  assert.deepEqual(result.uploads.map(x => [x.path, x.archivePresent]), [
    ["nested", true], ["photo.jpg", true],
  ]);
  await writeFile(path.join(f.cache, "style.css"), "changed");
  await assert.rejects(loadCache(manifest, f.cache), /hash mismatch/);
});

test("offline replay records dynamically requested and missing uploads and blocks external requests", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.site, "index.html"), `<!doctype html>
    <script src="https://example.com/unavailable.js"></script>
    <script>function load() { document.querySelector('img').src='https://www.gov.ca.gov/wp-content/uploads/dynamic.jpg?resize=1,1'; }</script>
    <button onclick="load()">Load</button>
    <img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/missing.jpg">`);
  await writeFile(path.join(f.uploads, "dynamic.jpg"), "image bytes");
  const runs = await auditPages({ site: f.site, uploads: f.uploads, cache: new Map(), scenario: {
    pages: [{ path: "/", actions: [{ type: "click", selector: "button" }] }],
    viewports: [{ width: 375, height: 812 }],
  } });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].navigationStatus, 200);
  assert.match(runs[0].pageSha256, /^[a-f0-9]{64}$/);
  assert.equal(runs[0].actions[0].result, "performed");
  assert.ok(runs[0].scripts.some(script => script.url === "inline" && script.signals.includes("sourceMutation")));
  assert.ok(runs[0].requests.some(r => r.url === "https://example.com/unavailable.js" && r.result === "blocked-external"));
  assert.ok(runs[0].requests.some(r => r.uploadPath === "missing.jpg" && r.result === "missing-upload"));
  assert.ok(runs[0].requests.some(r => r.uploadPath === "dynamic.jpg" && r.result === "upload" &&
    r.archivePresent === true && /^[a-f0-9]{64}$/.test(r.sha256) && r.url.endsWith("?resize=1,1")));
  assert.ok(runs[0].requests.some(r => r.uploadPath === "missing.jpg" && r.archivePresent === false));
});
