import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncArchive } from "./sync_gov40_to_legacy.mjs";

test("mirrors the primary archive and removes destination-only files", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sync-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source"), repository = path.join(dir, "legacy"), destination = path.join(repository, "_site");
  await mkdir(source);
  await mkdir(path.join(destination, "wp-content/uploads"), { recursive: true });
  const html = '<img src="https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/photo.jpg.webp">';
  await writeFile(path.join(source, "index.html"), html);
  await writeFile(path.join(source, "script.js"), "console.log('local search')");
  await writeFile(path.join(destination, "index.html"), "old page");
  await writeFile(path.join(destination, "uncaptured.html"), "archive-only page");
  const upload = Buffer.from([0, 1, 2, 255]);
  await writeFile(path.join(destination, "wp-content/uploads/photo.jpg.webp"), upload);
  await writeFile(path.join(destination, ".DS_Store"), "local metadata");
  execFileSync("git", ["init", "-q", repository]);
  execFileSync("git", ["-C", repository, "add", "_site/index.html", "_site/uncaptured.html", "_site/wp-content"]);
  execFileSync("git", ["-C", repository, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-q", "-m", "Fixture"]);
  const preview = await syncArchive({ source, destination, dryRun: true });
  assert.deepEqual(preview.deletedFiles, ["uncaptured.html", "wp-content/uploads/photo.jpg.webp"]);
  assert.deepEqual(preview.extraDirectories, ["wp-content", "wp-content/uploads"]);
  assert.equal(await readFile(path.join(destination, "uncaptured.html"), "utf8"), "archive-only page");
  const result = await syncArchive({ source, destination });
  assert.equal(result.verifiedFiles, 2);
  assert.equal(result.deletedFiles, 2);
  assert.equal(await readFile(path.join(destination, "index.html"), "utf8"), html);
  assert.equal(await readFile(path.join(destination, "script.js"), "utf8"), "console.log('local search')");
  await assert.rejects(readFile(path.join(destination, "uncaptured.html")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(destination, "wp-content/uploads/photo.jpg.webp")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(destination, ".DS_Store"), "utf8"), "local metadata");
  const noChanges = await syncArchive({ source, destination, dryRun: true });
  assert.equal(noChanges.dryRun, true);
  assert.deepEqual(noChanges.updatedFiles, []);
  assert.deepEqual(noChanges.deletedFiles, []);
  assert.equal((await syncArchive({ source, destination })).updatedFiles, 0);
});

test("does not overwrite or delete uncommitted Legacy Archive files", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sync-conflict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source"), repository = path.join(dir, "legacy"), destination = path.join(repository, "_site");
  await mkdir(source);
  await mkdir(destination, { recursive: true });
  await writeFile(path.join(source, "index.html"), "new");
  await writeFile(path.join(destination, "index.html"), "old");
  await writeFile(path.join(destination, "extra.html"), "old extra");
  execFileSync("git", ["init", "-q", repository]);
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", ["-C", repository, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-q", "-m", "Fixture"]);
  await writeFile(path.join(destination, "extra.html"), "user edit");
  await assert.rejects(syncArchive({ source, destination }), /uncommitted changes/);
  assert.equal(await readFile(path.join(destination, "index.html"), "utf8"), "old");
  assert.equal(await readFile(path.join(destination, "extra.html"), "utf8"), "user edit");
});
