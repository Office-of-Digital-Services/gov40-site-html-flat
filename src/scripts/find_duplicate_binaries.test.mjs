import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findDuplicateBinaries } from "./find_duplicate_binaries.mjs";

test("groups byte-identical binaries across paths and extensions, but not text or equal-sized differences", async t => {
  const site = await mkdtemp(path.join(os.tmpdir(), "duplicate-binaries-"));
  t.after(() => rm(site, { recursive: true, force: true }));
  await mkdir(path.join(site, "nested"));
  const bytes = Buffer.from([0, 1, 2, 255]);
  await writeFile(path.join(site, "first.mp3"), bytes);
  await writeFile(path.join(site, "nested", "second.mp3"), bytes);
  await writeFile(path.join(site, "third.bin"), bytes);
  await writeFile(path.join(site, "other.mp3"), Buffer.from([0, 1, 3, 255]));
  await writeFile(path.join(site, "one.html"), "same text");
  await writeFile(path.join(site, "two"), "same text");
  const report = await findDuplicateBinaries(site);
  assert.equal(report.binaryFiles, 4);
  assert.equal(report.duplicateFiles, 2);
  assert.equal(report.duplicateBytes, 8);
  assert.deepEqual(report.groups[0].paths, ["first.mp3", "nested/second.mp3", "third.bin"]);
});

test("rejects unhydrated LFS pointers and symlinks", async t => {
  const site = await mkdtemp(path.join(os.tmpdir(), "duplicate-binaries-"));
  t.after(() => rm(site, { recursive: true, force: true }));
  await writeFile(path.join(site, "large.mp4"), "version https://git-lfs.github.com/spec/v1\noid sha256:123\n");
  await assert.rejects(findDuplicateBinaries(site), /LFS content is not checked out/);
  await rm(path.join(site, "large.mp4"));
  await symlink("missing", path.join(site, "link"));
  await assert.rejects(findDuplicateBinaries(site), /Symlink needs review/);
});
