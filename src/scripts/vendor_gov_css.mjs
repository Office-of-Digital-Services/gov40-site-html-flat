import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createArchivedImageRewriter, loadArchivedImages } from "./archive_image_assets.mjs";
import { cssQuotedImportPattern, cssUrlPattern } from "./css_patterns.mjs";
import { cssReferences, extractDocumentReferences, outstandingAssetUrls } from "./verify_uploads.mjs";
import { outputPathForUrl, rewriteUploadUrls } from "./flatten_gov_transform.mjs";
import { loadWebpReport } from "./convert_uploads_webp.mjs";
import { processDisplayCss } from "./display_images.mjs";
import { filterAssetsRewrittenToWebp } from "./process_uploads_webp_year.mjs";
import { isLocalWpIncludesAsset, rewriteLocalWpIncludes } from "./local_wp_includes_assets.mjs";
import { applyDuplicateAliases, loadDuplicateAliases } from "./duplicate_binary_references.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const site = path.resolve(root, "../archive-gov40/_site");
const execFileAsync = promisify(execFile);
const redirectPattern = /(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|siteimproveanalytics\.(?:com|io)|doubleclick\.net|analytics\.mailmunch\.co|facebook\.com\/tr(?:[/?]|$))/i;

function parseArgs(args) {
  if (args.length !== 2 || args[0] !== "--page" || !args[1]) {
    throw new Error("Usage: node src/scripts/vendor_gov_css.mjs --page GOV_PAGE_URL");
  }
  const pageUrl = new URL(args[1]);
  if (!["http:", "https:"].includes(pageUrl.protocol) ||
      !["gov.ca.gov", "www.gov.ca.gov"].includes(pageUrl.hostname) ||
      pageUrl.search || pageUrl.hash) {
    throw new Error("--page must be a Gov.ca.gov page URL without a query or fragment.");
  }
  pageUrl.protocol = "https:";
  pageUrl.hostname = "www.gov.ca.gov";
  return pageUrl.href;
}

function canonicalGovUrl(value, base) {
  const url = new URL(value, base);
  if (["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname)) {
    url.protocol = "https:";
    url.hostname = "www.gov.ca.gov";
  }
  return url.href;
}

function isGovCss(value) {
  const url = new URL(value);
  return url.hostname === "www.gov.ca.gov" && /\.css$/i.test(url.pathname);
}

function localSourcePath(value) {
  const url = new URL(value);
  if (url.hostname !== "www.gov.ca.gov" ||
      !/^\/wp-(?:content|includes)\//.test(url.pathname)) {
    throw new Error(`Not an allowed Gov.ca.gov stylesheet: ${value}`);
  }
  const parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
  if (parts.some(part => !part || part === "." || part === ".." ||
      part.includes("/") || part.includes("\\") || part.includes("\0"))) {
    throw new Error(`Unsafe stylesheet path: ${url.pathname}`);
  }
  if (!/\.css$/i.test(parts.at(-1))) parts[parts.length - 1] += ".css";
  return parts.join("/");
}

async function downloadCss(url) {
  const temporary = path.join(os.tmpdir(), `gov-css-${randomUUID()}.css`);
  try {
    const { stdout } = await execFileAsync("curl", [
      "--fail", "--silent", "--show-error", "--location", "--max-redirs", "5",
      "--connect-timeout", "15", "--max-time", "60", "--output", temporary,
      "--write-out", "%{http_code}\\t%{content_type}\\t%{url_effective}", url,
    ], { maxBuffer: 1024 * 1024 });
    const [status, contentType, finalUrl] = stdout.split("\t");
    if (status !== "200" || !contentType?.toLowerCase().includes("text/css")) {
      throw new Error(`Unexpected stylesheet response for ${url}: ${status} ${contentType}`);
    }
    const final = new URL(finalUrl);
    if (final.hostname !== "www.gov.ca.gov") {
      throw new Error(`Stylesheet redirected outside Gov.ca.gov: ${url} -> ${final.href}`);
    }
    return await readFile(temporary);
  } finally {
    try {
      await unlink(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function writeUnchanged(file, bytes) {
  await mkdir(path.dirname(file), { recursive: true });
  try {
    const existing = await readFile(file);
    if (!existing.equals(bytes)) throw new Error(`Refusing to replace different file: ${file}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeFile(file, bytes, { flag: "wx" });
  }
}

function safeLocalStylesheetUrl(value, sourceUrl, sourceLocalPath, localByUrl) {
  if (!value || value.startsWith("#") || value.startsWith("data:")) return value;
  const url = new URL(value, sourceUrl);
  if (url.hostname === "gov.ca.gov" || url.hostname === "www.gov.ca.gov") {
    url.protocol = "https:";
    url.hostname = "www.gov.ca.gov";
  }
  const fragment = url.hash;
  url.hash = "";
  const localPath = localByUrl.get(url.href);
  if (!localPath) return rewriteUploadUrls(`${url.href}${fragment}`);
  const relative = path.posix.relative(path.posix.dirname(sourceLocalPath), localPath);
  return `${relative}${url.search}${fragment}`;
}

export function rewriteCss(text, sourceUrl, sourceLocalPath, localByUrl) {
  const rewrite = value => safeLocalStylesheetUrl(value, sourceUrl, sourceLocalPath, localByUrl);
  return text
    .replace(new RegExp(cssUrlPattern, "gi"), (whole, doubleQuoted, singleQuoted, unquoted) => {
      const value = (doubleQuoted ?? singleQuoted ?? unquoted).trim();
      const resolved = rewrite(value);
      return resolved === value ? whole : `url("${resolved.replace(/"/g, "%22")}")`;
    })
    .replace(new RegExp(cssQuotedImportPattern, "gi"), (whole, prefix, quote, value) => {
      const resolved = rewrite(value);
      return resolved === value ? whole : `${prefix}${quote}${resolved}${quote}`;
    });
}

async function readCssAssetTable(file) {
  try {
    const table = JSON.parse(await readFile(file, "utf8"));
    if (table.version !== 1 || !Array.isArray(table.stylesheets)) {
      throw new Error("Unsupported CSS asset table.");
    }
    return table;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { version: 1, stylesheets: [] };
  }
}

async function run(args) {
  const pageUrl = parseArgs(args);
  const rewriteImages = createArchivedImageRewriter(await loadArchivedImages(root));
  const duplicateAliases = await loadDuplicateAliases(root, "gov40");
  const listedPages = new Set((await readFile(path.join(root, "gov-ca-gov-links.txt"), "utf8"))
    .split(/\r?\n/).filter(Boolean));
  if (!listedPages.has(pageUrl)) throw new Error(`Page is not in gov-ca-gov-links.txt: ${pageUrl}`);
  const htmlPath = path.join(site, outputPathForUrl(pageUrl));
  const html = await readFile(htmlPath, "utf8");
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  let startingStylesheets;
  try {
    const page = await browser.newPage();
    const references = await page.evaluate(extractDocumentReferences, { html, sourceUrl: pageUrl, cssUrlPattern });
    startingStylesheets = [...new Set(references.stylesheets.map(url => canonicalGovUrl(url, pageUrl))
      .filter(isGovCss))].sort();
  } finally {
    await browser.close();
  }
  if (!startingStylesheets.length) throw new Error(`No Gov.ca.gov CSS links found in ${htmlPath}`);

  const downloaded = new Map();
  const externalAssets = new Set();
  const queue = [...startingStylesheets];
  for (let index = 0; index < queue.length; index++) {
    const sourceUrl = canonicalGovUrl(queue[index], pageUrl);
    const fetchUrl = new URL(sourceUrl);
    fetchUrl.hash = "";
    if (downloaded.has(fetchUrl.href)) continue;
    const bytes = await downloadCss(fetchUrl.href);
    const text = bytes.toString("utf8");
    downloaded.set(fetchUrl.href, { sourceUrl: fetchUrl.href, bytes, text, sha256: hash(bytes) });
    for (const reference of cssReferences(text, fetchUrl.href)) {
      const resolved = canonicalGovUrl(reference.url, fetchUrl.href);
      const parsed = new URL(resolved);
      if (parsed.hostname !== "www.gov.ca.gov") continue;
      if (reference.imported || /\.css(?:[?#]|$)/i.test(resolved)) {
        queue.push(resolved);
      } else if (!redirectPattern.test(resolved)) {
        externalAssets.add(resolved);
      }
    }
  }

  const tablePath = path.join(root, "gov-ca-gov-data", "gov-ca-gov-css-assets.json");
  const table = await readCssAssetTable(tablePath);
  const bySource = new Map(table.stylesheets.map(item => [item.sourceUrl, item]));
  const byPath = new Map();
  for (const item of downloaded.values()) {
    const pathname = new URL(item.sourceUrl).pathname;
    if (!byPath.has(pathname)) byPath.set(pathname, new Set());
    byPath.get(pathname).add(item.sha256);
  }
  for (const item of downloaded.values()) {
    const url = new URL(item.sourceUrl);
    let localPath = localSourcePath(item.sourceUrl);
    if (byPath.get(url.pathname).size > 1) {
      localPath = localPath.replace(/\.css$/i, `.${item.sha256.slice(0, 12)}.css`);
    }
    const existing = bySource.get(item.sourceUrl);
    if (existing && existing.sourceSha256 !== item.sha256) {
      throw new Error(`Existing CSS source changed for ${item.sourceUrl}`);
    }
    item.localPath = existing?.localPath || localPath;
    item.originalPath = `gov-ca-gov-captures/assets/css/${item.sha256}.css`;
  }

  const localByUrl = new Map([...downloaded.values()].map(item => [item.sourceUrl, item.localPath]));
  const webpReport = await loadWebpReport();
  const stylesheets = [];
  const stylesheetOutputs = [];
  let totalBytes = 0;
  for (const item of downloaded.values()) {
    const originalFile = path.join(root, item.originalPath);
    const outputFile = path.join(site, item.localPath);
    const output = rewriteLocalWpIncludes(rewriteImages(processDisplayCss(
      rewriteCss(item.text, item.sourceUrl, item.localPath, localByUrl), item.sourceUrl,
      new Set((webpReport.images || []).map(image => image.path))).text), item.localPath);
    const rewritten = Buffer.from(applyDuplicateAliases(output, item.localPath, "gov40", duplicateAliases));
    await writeUnchanged(originalFile, item.bytes);
    await writeUnchanged(outputFile, rewritten);
    stylesheetOutputs.push(rewritten.toString("utf8"));
    totalBytes += item.bytes.length;
    stylesheets.push({
      sourceUrl: item.sourceUrl,
      localPath: item.localPath,
      originalPath: item.originalPath,
      sourceSha256: item.sha256,
      outputSha256: hash(rewritten),
      bytes: item.bytes.length,
    });
  }

  for (const item of stylesheets) {
    const existing = bySource.get(item.sourceUrl);
    if (existing && (existing.localPath !== item.localPath || existing.sourceSha256 !== item.sourceSha256)) {
      throw new Error(`Existing CSS mapping differs for ${item.sourceUrl}`);
    }
    bySource.set(item.sourceUrl, item);
  }
  table.stylesheets = [...bySource.values()].sort((a, b) => a.sourceUrl.localeCompare(b.sourceUrl));
  await writeFile(tablePath, `${JSON.stringify(table, null, 2)}\n`);

  const assetFile = path.join(root, "gov-ca-gov-external-assets.txt");
  const assets = new Set((await readFile(assetFile, "utf8")).split(/\r?\n/).filter(Boolean));
  for (const item of downloaded.values()) assets.delete(item.sourceUrl);
  const remainingAssets = filterAssetsRewrittenToWebp([...externalAssets], stylesheetOutputs.join("\n"),
    (webpReport.images || []).map(image => ({ ...image, displayOnly: true })));
  for (const url of await outstandingAssetUrls(remainingAssets)) {
    if (!isLocalWpIncludesAsset(url) && rewriteImages(url) === url) assets.add(url);
  }
  await writeFile(assetFile, `${[...assets].sort().join("\n")}\n`);

  console.log(JSON.stringify({
    pageUrl,
    directStylesheets: startingStylesheets.length,
    downloadedStylesheets: stylesheets.length,
    totalBytes,
    externalGovAssetsFoundInCss: externalAssets.size,
    localRoot: "../archive-gov40/_site/wp-content/",
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
