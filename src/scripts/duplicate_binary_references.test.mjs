import test from "node:test";
import assert from "node:assert/strict";
import { createReferenceRewriter, loadDuplicateAliases } from "./duplicate_binary_references.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("rewrites local relative, archive, and JSON-escaped references without changing query or fragment", () => {
  const old = "wp-content/uploads/2024/01/old.webp";
  const keep = "wp-content/uploads/2023/02/new.webp";
  const rewrite = createReferenceRewriter("gov40", [old, keep]);
  const source = [
    '<img src="../../wp-content/uploads/2024/01/old.webp?v=2#x">',
    '<img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/2024/01/old.webp">',
    '"https:\\/\\/www.archive.gov.ca.gov\\/archive\\/gov40\\/wp-content\\/uploads\\/2024\\/01\\/old.webp"',
    '<img src="https://www.gov.ca.gov/wp-content/uploads/2024/01/old.webp">',
  ].join("\n");
  const result = rewrite(source, "2024/page/index.html", new Map([[old, keep]]));
  assert.deepEqual(result.references, [old]);
  assert.deepEqual(result.ambiguous, []);
  assert.match(result.text, /2023\/02\/new\.webp\?v=2#x/);
  assert.match(result.text, /gov40\/wp-content\/uploads\/2023\/02\/new\.webp/);
  assert.match(result.text, /2023\\\/02\\\/new\.webp/);
  assert.match(result.text, /www\.gov\.ca\.gov\/wp-content\/uploads\/2024\/01\/old\.webp/);
});

test("distinguishes identical basenames in different folders and blocks unsupported short references", () => {
  const old = "wp-content/uploads/2024/01/image.webp";
  const keep = "wp-content/uploads/2024/02/image.webp";
  const rewrite = createReferenceRewriter("gov39", [old, keep]);
  const aliases = new Map([[old, keep]]);
  const result = rewrite('old.webp image.webp <img src="../../wp-content/uploads/2024/01/image.webp">', "2014/x/index.html", aliases);
  assert.deepEqual(result.references, [old]);
  assert.deepEqual(new Set(result.ambiguous), new Set([old, keep]));
  assert.match(result.text, /uploads\/2024\/02\/image\.webp/);
});

test("does not mistake an original image for its WebP variant", () => {
  const old = "wp-content/uploads/2024/photo.jpg";
  const rewrite = createReferenceRewriter("gov40", [old]);
  assert.deepEqual(rewrite('<img src="/wp-content/uploads/2024/photo.jpg.webp">', "index.html").references, []);
});

test("does not confuse an unrelated complete path with the same basename", () => {
  const old = "wp-content/uploads/2024/image.webp";
  const rewrite = createReferenceRewriter("gov40", [old]);
  const result = rewrite('<img src="/wp-content/uploads/slider/cache/image.webp">', "index.html");
  assert.deepEqual(result.references, []);
  assert.deepEqual(result.ambiguous, []);
});

test("does not treat another archive's relative URLs as references to this archive", () => {
  const old = "wp-content/uploads/2024/image.webp";
  const keep = "wp-content/uploads/2023/image.webp";
  const rewrite = createReferenceRewriter("gov40", [old, keep]);
  const text = '<img src="/wp-content/uploads/2024/image.webp">';
  assert.equal(rewrite(text, "index.html", new Map([[old, keep]]), "gov39").text, text);
  assert.match(rewrite(text, "index.html", new Map([[old, keep]]), "gov40").text, /uploads\/2023/);
});

test("flags encoded path references instead of silently missing them", () => {
  const old = "wp-content/uploads/2024/image.webp";
  const rewrite = createReferenceRewriter("gov40", [old]);
  const result = rewrite('<img src="/wp-content/uploads/2024/%69mage.webp">', "index.html");
  assert.deepEqual(result.ambiguous, [old]);
});

test("rejects cyclic or chained saved aliases", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "duplicate-aliases-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "gov-ca-gov-data"));
  const entry = (from, to) => ({ from: `wp-content/${from}`, to: `wp-content/${to}`, sha256: "a".repeat(64) });
  await writeFile(path.join(root, "gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json"),
    JSON.stringify({ version: 1, archives: { gov40: [entry("a", "b"), entry("b", "c")] } }));
  await assert.rejects(loadDuplicateAliases(root, "gov40"), /must not contain chains/);
});
