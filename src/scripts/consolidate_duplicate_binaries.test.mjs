import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findDuplicateBinaries } from "./find_duplicate_binaries.mjs";
import { chooseAliases, planConsolidation } from "./consolidate_duplicate_binaries.mjs";
import { applyConsolidation } from "./apply_duplicate_consolidation.mjs";
import { applyDuplicateAliases, loadDuplicateAliases } from "./duplicate_binary_references.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "duplicate-consolidation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, "work"), site = path.join(root, "site"), legacy = path.join(root, "legacy");
  await mkdir(path.join(work, "gov-ca-gov-data"), { recursive: true });
  const scopes = [];
  for (const [name, repository] of [["site", site], ["legacy", legacy]]) {
    const directory = path.join(repository, "_site");
    await mkdir(path.join(directory, "wp-content/uploads"), { recursive: true });
    const html = '<img src="/wp-content/uploads/old.webp"><img src="/wp-content/uploads/keep.webp">';
    await writeFile(path.join(directory, "index.html"), html);
    await writeFile(path.join(directory, "wp-content/uploads/old.webp"), Buffer.from([1, 2, 0, 3]));
    await writeFile(path.join(directory, "wp-content/uploads/keep.webp"), Buffer.from([1, 2, 0, 3]));
    execFileSync("git", ["init", "-q", repository]);
    execFileSync("git", ["-C", repository, "add", "."]);
    execFileSync("git", ["-C", repository, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "-q", "-m", "Fixture\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"]);
    scopes.push({ name, directory, repository, archive: "gov39" });
  }
  return { work, scopes };
}

test("requires review before consolidating files with different extensions", () => {
  assert.throws(() => chooseAliases([{ paths: ["wp-content/a.jpg", "wp-content/b.png"] }]), /different extensions/);
});

test("consolidates matching binaries and rewrites both archive copies", async t => {
  const { work, scopes } = await fixture(t);
  const groups = (await findDuplicateBinaries(scopes[0].directory)).groups;
  const plan = await planConsolidation("gov39", scopes, groups);
  assert.equal(plan.aliases.length, 1);
  assert.equal(plan.aliases[0].from, "wp-content/uploads/keep.webp");
  const result = await applyConsolidation(work, "gov39", scopes, plan);
  assert.deepEqual(result, { aliases: 1, rewrittenFiles: 2, deletedFiles: 2 });
  const aliases = await loadDuplicateAliases(work, "gov39");
  assert.equal(aliases.get("wp-content/uploads/keep.webp"), "wp-content/uploads/old.webp");
  assert.match(applyDuplicateAliases('<img src="/wp-content/uploads/keep.webp">', "index.html", "gov39", aliases),
    /uploads\/old\.webp/);
  for (const scope of scopes) {
    await assert.rejects(readFile(path.join(scope.directory, "wp-content/uploads/keep.webp")), { code: "ENOENT" });
    assert.match(await readFile(path.join(scope.directory, "index.html"), "utf8"), /uploads\/old\.webp/);
    assert.doesNotMatch(await readFile(path.join(scope.directory, "index.html"), "utf8"), /uploads\/keep\.webp/);
  }
});

test("refuses to delete an alias when an archive copy changed", async t => {
  const { work, scopes } = await fixture(t);
  const groups = (await findDuplicateBinaries(scopes[0].directory)).groups;
  const plan = await planConsolidation("gov39", scopes, groups);
  await writeFile(path.join(scopes[1].directory, "wp-content/uploads/keep.webp"), "different");
  await assert.rejects(applyConsolidation(work, "gov39", scopes, plan), /missing or changed/);
  assert.deepEqual(await readFile(path.join(scopes[0].directory, "wp-content/uploads/keep.webp")), Buffer.from([1, 2, 0, 3]));
});

test("refuses an ambiguous reference before modifying either archive", async t => {
  const { work, scopes } = await fixture(t);
  const groups = (await findDuplicateBinaries(scopes[0].directory)).groups;
  const plan = await planConsolidation("gov39", scopes, groups);
  plan.aliases[0].blockedBy.push("site/script.js");
  await assert.rejects(applyConsolidation(work, "gov39", scopes, plan), /Unresolved references/);
  assert.deepEqual(await readFile(path.join(scopes[0].directory, "wp-content/uploads/keep.webp")), Buffer.from([1, 2, 0, 3]));
});

test("refuses a reference file edited after planning", async t => {
  const { work, scopes } = await fixture(t);
  const groups = (await findDuplicateBinaries(scopes[0].directory)).groups;
  const plan = await planConsolidation("gov39", scopes, groups);
  const changed = path.join(scopes[0].directory, "index.html");
  await writeFile(changed, "concurrent edit");
  await assert.rejects(applyConsolidation(work, "gov39", scopes, plan), /Reference file changed/);
  assert.equal(await readFile(changed, "utf8"), "concurrent edit");
  assert.deepEqual(await readFile(path.join(scopes[1].directory, "wp-content/uploads/keep.webp")), Buffer.from([1, 2, 0, 3]));
});

test("updates Gov40 generated copies and their provenance", async t => {
  const { work, scopes } = await fixture(t);
  for (const scope of scopes) scope.archive = "gov40";
  const docs = path.join(work, "docs");
  await mkdir(docs);
  const html = await readFile(path.join(scopes[0].directory, "index.html"));
  await writeFile(path.join(docs, "index.html"), html);
  const sha256 = createHash("sha256").update(html).digest("hex");
  const metadata = path.join(work, "gov-ca-gov-data");
  for (const [file, value] of Object.entries({
    "gov-ca-gov-manifest.json": { pages: [{ outputPath: "docs/index.html", outputSha256: sha256, transformations: [] }] },
    "gov-ca-gov-webp.json": { pages: [{ outputPath: "docs/index.html", outputSha256: sha256 }] },
    "gov-ca-gov-css-assets.json": { stylesheets: [] },
    "gov-ca-gov-upload-verification.json": {},
  })) await writeFile(path.join(metadata, file), JSON.stringify(value) + "\n");
  execFileSync("git", ["init", "-q", work]);
  execFileSync("git", ["-C", work, "add", "."]);
  execFileSync("git", ["-C", work, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-q", "-m", "Fixture\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"]);
  scopes.push({ name: "docs", directory: docs, repository: work, archive: "gov40" });
  const groups = (await findDuplicateBinaries(scopes[0].directory)).groups;
  const plan = await planConsolidation("gov40", scopes, groups);
  const result = await applyConsolidation(work, "gov40", scopes, plan);
  assert.equal(result.rewrittenFiles, 3);
  const output = await readFile(path.join(docs, "index.html"));
  const outputHash = createHash("sha256").update(output).digest("hex");
  const manifest = JSON.parse(await readFile(path.join(metadata, "gov-ca-gov-manifest.json"), "utf8"));
  const webp = JSON.parse(await readFile(path.join(metadata, "gov-ca-gov-webp.json"), "utf8"));
  assert.equal(manifest.pages[0].outputSha256, outputHash);
  assert.equal(webp.pages[0].outputSha256, outputHash);
  assert.ok(manifest.pages[0].transformations.includes("duplicate-binary-consolidation-1"));
  assert.equal((await loadDuplicateAliases(work, "gov40")).size, 1);
});
