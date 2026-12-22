import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAllGov39Years } from "./process_gov39_all.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gov39-all-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploads = path.join(root, "uploads");
  await mkdir(path.join(root, "gov-ca-gov-data"));
  for (const year of ["2011", "2012"]) await mkdir(path.join(uploads, year), { recursive: true });
  return { root, uploads };
}

test("processes years in order and automatically continues paused batches", async t => {
  const { root, uploads } = await fixture(t);
  const calls = [];
  const runBatch = async (year, next) => {
    calls.push([year, next]);
    const paused = year === "2011" && !next;
    const suffix = next ? "-batch-0002" : "";
    await writeFile(path.join(root, "gov-ca-gov-data", `gov-ca-gov-webp-gov39-${year}${suffix}.json`),
      JSON.stringify({ profile: "gov39", year, phase: "complete",
        status: paused ? "paused-at-limit" : "completed-with-exceptions", summary: { failed: 0 } }));
  };
  assert.deepEqual(await runAllGov39Years({ workRoot: root, uploads, runBatch }), ["2011", "2012"]);
  assert.deepEqual(calls, [["2011", false], ["2011", true], ["2012", false]]);
  calls.length = 0;
  await runAllGov39Years({ workRoot: root, uploads, runBatch });
  assert.deepEqual(calls, []);
  await assert.rejects(readFile(path.join(root, ".gov-ca-gov-webp-gov39-all.lock")), { code: "ENOENT" });
});

test("stops on failures rather than continuing to later years", async t => {
  const { root, uploads } = await fixture(t);
  const calls = [];
  const runBatch = async year => {
    calls.push(year);
    await writeFile(path.join(root, "gov-ca-gov-data", `gov-ca-gov-webp-gov39-${year}.json`),
      JSON.stringify({ profile: "gov39", year, phase: "complete",
        status: "completed-with-exceptions", summary: { failed: 1 } }));
  };
  await assert.rejects(runAllGov39Years({ workRoot: root, uploads, runBatch }), /reported failures/);
  assert.deepEqual(calls, ["2011"]);
  await assert.rejects(readFile(path.join(root, ".gov-ca-gov-webp-gov39-all.lock")), { code: "ENOENT" });
});

test("stops if a resumed batch does not advance its checkpoint", async t => {
  const { root, uploads } = await fixture(t);
  await writeFile(path.join(root, "gov-ca-gov-data", "gov-ca-gov-webp-gov39-2011.json"),
    JSON.stringify({ profile: "gov39", year: "2011", phase: "complete",
      status: "paused-at-limit", summary: { failed: 0 } }));
  await assert.rejects(runAllGov39Years({ workRoot: root, uploads, runBatch: async () => {} }), /no checkpoint progress/);
});

test("gallery runs use separate checkpoints and pass the mode to batches", async t => {
  const { root, uploads } = await fixture(t);
  const calls = [];
  const runBatch = async (year, next, gallery) => {
    calls.push([year, next, gallery]);
    await writeFile(path.join(root, "gov-ca-gov-data", `gov-ca-gov-webp-gov39-gallery-${year}.json`),
      JSON.stringify({ profile: "gov39", year, phase: "complete", status: "completed", summary: { failed: 0 } }));
  };
  await runAllGov39Years({ workRoot: root, uploads, runBatch, galleryLinks: true });
  assert.deepEqual(calls, [["2011", false, true], ["2012", false, true]]);
});
