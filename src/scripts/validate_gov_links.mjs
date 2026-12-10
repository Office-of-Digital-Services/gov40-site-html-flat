//@ts-check

import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

/**
 * @typedef {object} Result
 * @property {string} status
 * @property {string} finalUrl
 * @property {string} checkedAt
 * @property {string} error
 * @property {string} [initialStatus]
 * @property {string} [finalStatus]
 */

const root = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
if (
  args.length &&
  (args.length !== 2 || args[0] !== "--limit" || !/^[1-9]\d*$/.test(args[1]))
)
  throw new Error("Usage: node src/scripts/validate_gov_links.mjs [--limit N]");
const limit = args.length ? Number(args[1]) : Infinity;
const output = resolve(root, "gov-ca-gov-validation");
const statePath = resolve(output, "results.json");
mkdirSync(output, { recursive: true });

/** @type {Record<string, Result>} */
const results = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : {};
const inputPath = resolve(root, "gov-ca-gov-links.txt");
let inputContents = readFileSync(inputPath, "utf8");
const urls = [...new Set(inputContents.split(/\r?\n/).filter(Boolean))];
for (const url of urls) {
  const parsed = new URL(url);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !["gov.ca.gov", "www.gov.ca.gov"].includes(parsed.hostname)
  )
    throw new Error(`Unexpected URL in input: ${url}`);
}

/**
 * @param {string} path
 * @param {string} content
 */
function save(path, content) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, content, { flush: true });
  renameSync(temporary, path);
}

/** @param {string} status */
function saveStatus(status) {
  const matching = Object.entries(results)
    .filter(([, result]) => result.status === status)
    .map(([url]) => url)
    .sort();
  save(
    resolve(output, `${status}.txt`),
    matching.length ? `${matching.join("\n")}\n` : ""
  );
}

function removeRedirectSources() {
  const active = new Set(inputContents.split(/\r?\n/).filter(Boolean));
  const removed = new Set(
    Object.entries(results)
      .filter(
        ([url, result]) =>
          ["301", "302"].includes(result.initialStatus || "") &&
          /^2\d\d$/.test(result.finalStatus || "") &&
          result.finalUrl !== url &&
          active.has(result.finalUrl)
      )
      .map(([url]) => url)
  );
  if (![...removed].some(url => active.has(url))) return;
  if (readFileSync(inputPath, "utf8") !== inputContents)
    throw new Error(
      "Input list changed during validation; refusing to overwrite it."
    );
  const remaining = inputContents
    .split(/\r?\n/)
    .filter(url => url && !removed.has(url));
  inputContents = `${remaining.join("\n")}\n`;
  save(inputPath, inputContents);
}

// results.json is authoritative if interrupted between status-file updates.
for (const status of new Set(
  Object.values(results).map(result => result.status)
))
  saveStatus(status);
removeRedirectSources();

let stopping = false;
function stop() {
  stopping = true;
  console.info("Stopping after the current request is saved.");
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

/** @param {string} url */
function check(url) {
  return new Promise(
    /** @param {(value: Result) => void} accept */
    accept => {
      execFile(
        "curl",
        [
          "--head",
          "--silent",
          "--show-error",
          "--location",
          "--max-redirs",
          "5",
          "--connect-timeout",
          "15",
          "--max-time",
          "45",
          "--output",
          "/dev/null",
          "--dump-header",
          "-",
          "--write-out",
          "\nCURL_RESULT\t%{http_code}\t%{url_effective}",
          url
        ],
        (error, stdout, stderr) => {
          const [headers, metadata = ""] = stdout.split("\nCURL_RESULT\t");
          const [finalStatus, finalUrl] = metadata.split("\t");
          // Ignore proxy CONNECT and informational responses before the origin response.
          const initialStatus = [
            ...headers.matchAll(/^HTTP\/\S+ ([1-5]\d\d)[^\r\n]*/gm)
          ].find(
            match =>
              !match[1].startsWith("1") &&
              !/connection established/i.test(match[0])
          )?.[1];
          const valid =
            !error && initialStatus && /^[1-5]\d\d$/.test(finalStatus);
          accept({
            status: valid ? initialStatus : "error",
            initialStatus,
            finalStatus: valid ? finalStatus : undefined,
            finalUrl: finalUrl || url,
            checkedAt: new Date().toISOString(),
            error: error
              ? stderr.trim() || error.message
              : valid
                ? ""
                : "Unable to parse HTTP response headers."
          });
        }
      );
    }
  );
}

let checked = 0;
const needsRedirectStatus = (/** @type {string} */ url) =>
  results[url] && results[url].finalUrl !== url && !results[url].initialStatus;
const pending = urls
  .filter(url => {
    const status = results[url]?.finalStatus || results[url]?.status;
    return (
      needsRedirectStatus(url) ||
      !status ||
      !(/^[23]\d\d$/.test(status) || ["404", "410"].includes(status))
    );
  })
  .sort(
    (a, b) =>
      Number(Boolean(needsRedirectStatus(b))) -
      Number(Boolean(needsRedirectStatus(a)))
  );
console.info(
  `${pending.length} pending or retryable; ${urls.length} input URLs.`
);
for (const url of pending) {
  if (stopping || checked >= limit) break;
  const previous = results[url]?.status;
  const result = await check(url);
  results[url] = result;
  save(statePath, `${JSON.stringify(results, null, 2)}\n`);
  saveStatus(result.status);
  if (previous && previous !== result.status) saveStatus(previous);
  removeRedirectSources();
  checked++;
  console.info(`${checked}: ${result.status} ${url}`);
  if (result.finalUrl !== url)
    console.info(
      `  Final URL: ${result.finalUrl} (HTTP ${result.finalStatus || "unknown"})`
    );
  if (result.error) console.error(`  ${result.error}`);
  if (
    ["403", "429", "error"].includes(result.status) ||
    ["403", "429"].includes(result.finalStatus || "")
  ) {
    console.error(
      "Stopped on a possible block, rate limit, or connection error. Wait before resuming."
    );
    process.exitCode = 1;
    break;
  }
}
console.info(`Saved ${checked} results this run to ${output}.`);
console.info(
  "301/302 sources with successful destinations already listed are removed from the input; all results remain in status files."
);
