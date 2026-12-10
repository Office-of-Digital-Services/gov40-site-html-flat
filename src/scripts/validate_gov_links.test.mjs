//@ts-check

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

const source = "https://www.gov.ca.gov/old/";
const temporarySource = "https://www.gov.ca.gov/temporary/";
const destination = "https://www.gov.ca.gov/new/";

/**
 * @param {import("node:test").TestContext} t
 * @param {Record<string, {initial: string, final: string, destination: string}>} responses
 */
function fixture(t, responses) {
  const root = mkdtempSync(join(tmpdir(), "gov-link-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/scripts"), { recursive: true });
  mkdirSync(join(root, "bin"));
  copyFileSync(
    new URL("./validate_gov_links.mjs", import.meta.url),
    join(root, "src/scripts/validate_gov_links.mjs")
  );
  writeFileSync(
    join(root, "gov-ca-gov-links.txt"),
    `${source}\n${temporarySource}\n${destination}\n`
  );
  writeFileSync(
    join(root, "bin/curl"),
    `#!${process.execPath}
const url = process.argv.at(-1);
const response = JSON.parse(process.env.RESPONSES)[url];
if (!response) throw new Error("Unexpected request: " + url);
process.stdout.write("HTTP/1.1 200 Connection established\\r\\n\\r\\nHTTP/2 " + response.initial + "\\r\\n\\r\\nHTTP/2 " + response.final + "\\r\\n\\r\\n\\nCURL_RESULT\\t" + response.final + "\\t" + response.destination);
`,
    { mode: 0o755 }
  );
  return {
    root,
    run: (...args) =>
      spawnSync(
        process.execPath,
        ["src/scripts/validate_gov_links.mjs", ...args],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`,
            RESPONSES: JSON.stringify(responses)
          }
        }
      ),
    read: (/** @type {string} */ name) => readFileSync(join(root, name), "utf8")
  };
}

test("archives redirect sources, preserves targets, and resumes without rechecking", t => {
  const f = fixture(t, {
    [source]: { initial: "301", final: "200", destination },
    [temporarySource]: { initial: "302", final: "200", destination },
    [destination]: { initial: "200", final: "200", destination }
  });
  const first = f.run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(f.read("gov-ca-gov-links.txt"), `${destination}\n`);
  assert.equal(f.read("gov-ca-gov-validation/301.txt"), `${source}\n`);
  assert.equal(f.read("gov-ca-gov-validation/302.txt"), `${temporarySource}\n`);
  assert.equal(f.read("gov-ca-gov-validation/200.txt"), `${destination}\n`);
  const resumed = f.run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Saved 0 results/);
});

test("retains a source and stops when the redirect destination is blocked", t => {
  const f = fixture(t, {
    [source]: { initial: "301", final: "403", destination }
  });
  const run = f.run();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Stopped on a possible block/);
  assert.equal(
    f.read("gov-ca-gov-links.txt"),
    `${source}\n${temporarySource}\n${destination}\n`
  );
  const results = JSON.parse(f.read("gov-ca-gov-validation/results.json"));
  assert.equal(results[source].finalStatus, "403");
});

test("keeps a redirect source when its destination is not in the input list", t => {
  const f = fixture(t, {
    [source]: {
      initial: "302",
      final: "200",
      destination: "https://www.gov.ca.gov/not-listed/"
    }
  });
  const run = f.run("--limit", "1");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(f.read("gov-ca-gov-links.txt").split("\n").includes(source));
  assert.equal(f.read("gov-ca-gov-validation/302.txt"), `${source}\n`);
});

test("rechecks older redirect results and moves them out of the 200 group", t => {
  const f = fixture(t, {
    [source]: { initial: "301", final: "200", destination }
  });
  mkdirSync(join(f.root, "gov-ca-gov-validation"));
  writeFileSync(
    join(f.root, "gov-ca-gov-validation/results.json"),
    JSON.stringify({
      [source]: {
        status: "200",
        finalUrl: destination,
        checkedAt: "",
        error: ""
      }
    })
  );
  const run = f.run("--limit", "1");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(f.read("gov-ca-gov-validation/301.txt"), `${source}\n`);
  assert.equal(f.read("gov-ca-gov-validation/200.txt"), "");
  assert.ok(!f.read("gov-ca-gov-links.txt").split("\n").includes(source));
});
