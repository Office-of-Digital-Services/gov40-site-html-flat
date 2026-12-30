import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as parse5 from "parse5";
import { createArchivedImageRewriter, loadArchivedImages } from "./archive_image_assets.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cssReferences, outstandingAssetUrls, safeFile } from "./verify_uploads.mjs";
import { rewriteCss } from "./vendor_gov_css.mjs";
import { loadWebpReport } from "./convert_uploads_webp.mjs";
import { processDisplayCss } from "./display_images.mjs";
import { filterAssetsRewrittenToWebp } from "./process_uploads_webp_year.mjs";
import { isLocalWpIncludesAsset, rewriteLocalWpIncludes } from "./local_wp_includes_assets.mjs";
import { wpformsAnalyticsPaths } from "./flatten_gov_transform.mjs";
import { applyDuplicateAliases, loadDuplicateAliases } from "./duplicate_binary_references.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const redirectPattern = /(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|siteimproveanalytics\.(?:com|io)|doubleclick\.net|analytics\.mailmunch\.co|facebook\.com\/tr(?:[/?]|$))/i;
const execFileAsync = promisify(execFile);
let lastRemoteRequest = 0;

export class AssetResponseError extends Error {
  constructor(url, status, contentType, finalUrl) {
    super(`Unexpected asset response for ${url}: ${status} ${contentType} ${finalUrl}`);
    this.name = "AssetResponseError";
    this.url = url;
    this.status = Number(status);
  }
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function updateFailureStatus(report, recordsByUrl, site, archive) {
  const unavailable = new Set(report.unavailable.map(item => item.url));
  const current = [], inactive = [];
  for (const url of new Set(report.failures.map(item => item.url))) {
    const record = recordsByUrl.get(url);
    let localized = Boolean(record?.outputSha256);
    if (localized) {
      for (const base of [site, archive]) {
        try {
          if (hash(await readFile(path.join(base, record.localPath))) !== record.outputSha256) localized = false;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          localized = false;
        }
      }
    }
    if (localized) inactive.push({ url, disposition: "localized" });
    else if (unavailable.has(url)) inactive.push({ url, disposition: "unavailable" });
    else current.push(url);
  }
  report.currentFailures = current;
  report.inactiveFailures = inactive;
}

function collectIfHeapHigh() {
  if (globalThis.gc && process.memoryUsage().heapUsed > 768 * 1024 * 1024) globalThis.gc();
}

function govHost(hostname) {
  return hostname === "gov.ca.gov" || hostname === "www.gov.ca.gov";
}

function legacyArchiveHost(hostname) {
  return hostname === "archive.gov.ca.gov" || hostname === "www.archive.gov.ca.gov";
}

function gov40ArchiveHost(hostname) {
  return hostname === "gov40.archive.gov.ca.gov" || hostname === "www.gov40.archive.gov.ca.gov";
}

function archiveHost(hostname) {
  return legacyArchiveHost(hostname) || gov40ArchiveHost(hostname);
}

export function removeWpformsAnalytics(html, sourceUrl) {
  const document = parse5.parse(html, { sourceCodeLocationInfo: true });
  const removed = [];
  const locations = [];
  const visit = node => {
    if (node.tagName === "script") {
      const source = node.attrs?.find(attr => attr.name === "src")?.value;
      if (source) {
        const url = new URL(source, sourceUrl);
        if (govHost(url.hostname) && wpformsAnalyticsPaths.includes(url.pathname)) {
          if (!node.sourceCodeLocation?.endTag) throw new Error(`Cannot safely remove analytics from ${sourceUrl}`);
          removed.push(url.href);
          locations.push(node.sourceCodeLocation);
        }
      }
    }
    for (const child of node.childNodes || []) visit(child);
  };
  visit(document);
  for (const location of locations.sort((a, b) => b.startOffset - a.startOffset)) {
    html = html.slice(0, location.startOffset) + html.slice(location.endOffset);
  }
  return { html, removed };
}

function normalizeHost(url) {
  url.protocol = "https:";
  if (govHost(url.hostname)) url.hostname = "www.gov.ca.gov";
  if (legacyArchiveHost(url.hostname)) url.hostname = "www.archive.gov.ca.gov";
  if (gov40ArchiveHost(url.hostname)) url.hostname = "www.gov40.archive.gov.ca.gov";
  return url;
}

function localAssetPath(value, type) {
  const url = new URL(value);
  let pathname;
  if (govHost(url.hostname)) {
    if (!/^\/wp-(?:content|includes)\//.test(url.pathname)) return null;
    pathname = url.pathname;
  } else if (legacyArchiveHost(url.hostname)) {
    const prefix = "/archive/gov40/wp-content/uploads/";
    if (!url.pathname.startsWith(prefix)) return null;
    pathname = url.pathname.slice("/archive/gov40".length);
  } else if (gov40ArchiveHost(url.hostname)) {
    if (!url.pathname.startsWith("/wp-content/uploads/")) return null;
    pathname = url.pathname;
  } else {
    return null;
  }
  const segments = pathname.replace(/\/{2,}/g, "/").slice(1).split("/")
    .map(segment => decodeURIComponent(segment));
  if (segments.some(segment => !segment || segment === "." || segment === ".." ||
      segment.includes("/") || segment.includes("\\") || segment.includes("\0"))) {
    throw new Error(`Unsafe Gov.ca.gov asset path: ${url.pathname}`);
  }
  if (!/\.[^/]+$/.test(segments.at(-1))) segments[segments.length - 1] += type === "css" ? ".css" : ".js";
  return segments.join("/");
}

export function canonicalAssetUrl(value, base, type) {
  let url;
  try {
    url = normalizeHost(new URL(value, base));
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const fragment = url.hash;
  url.hash = "";
  const localPath = localAssetPath(url.href, type);
  return localPath ? { url: url.href, fragment, localPath, type } : null;
}

function directAssetType(node) {
  if (node.tagName === "script" && node.attrs?.some(attr => attr.name === "src")) return ["src", "js"];
  if (node.tagName !== "link") return null;
  const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
  const rel = (attrs.get("rel") || "").toLowerCase().split(/\s+/);
  const as = (attrs.get("as") || "").toLowerCase();
  if (rel.includes("stylesheet")) return ["href", "css"];
  if (rel.includes("modulepreload") || (rel.includes("preload") && as === "script")) return ["href", "js"];
  if (rel.includes("preload") && as === "style") return ["href", "css"];
  return null;
}

export function discoverHtmlAssets(html, sourceUrl, { sourceLocations = true } = {}) {
  const doc = parse5.parse(html, sourceLocations ? { sourceCodeLocationInfo: true } : undefined);
  let base = sourceUrl;
  const visit = (node, callback) => {
    callback(node);
    for (const child of node.childNodes || []) visit(child, callback);
  };
  visit(doc, node => {
    if (node.tagName !== "base") return;
    const href = node.attrs?.find(attr => attr.name === "href")?.value;
    if (href) {
      try {
        base = new URL(href, sourceUrl).href;
      } catch {
        throw new Error(`Invalid base URL in ${sourceUrl}: ${href}`);
      }
    }
  });
  const assets = [];
  visit(doc, node => {
    if (node.tagName === "style") {
      const start = node.sourceCodeLocation?.startTag?.endOffset;
      const end = node.sourceCodeLocation?.endTag?.startOffset;
      const css = start !== undefined && end !== undefined ? html.slice(start, end) :
        (node.childNodes || []).map(child => child.value || "").join("");
      const imports = /@import\s+(?:url\(\s*(?:(["'])(.*?)\1|([^)]*))\s*\)|(["'])(.*?)\4)/gi;
      for (const match of css.matchAll(imports)) {
        const value = (match[2] ?? match[3] ?? match[5] ?? "").trim();
        if (!value) continue;
        const asset = canonicalAssetUrl(value, base, "css");
        if (!asset) continue;
        const valueOffset = match.index + match[0].lastIndexOf(value);
        const discovered = {
          ...asset,
          value,
          inlineText: true,
        };
        if (start !== undefined) {
          discovered.location = {
            startOffset: start + valueOffset,
            endOffset: start + valueOffset + value.length,
          };
        }
        assets.push(discovered);
      }
    }
    const entry = directAssetType(node);
    if (!entry) return;
    const [attribute, type] = entry;
    const value = node.attrs.find(attr => attr.name === attribute)?.value;
    if (!value) return;
    const absolute = /^(?:https?:)?\/\//i.test(value) || value.startsWith("/");
    if (!absolute) return;
    const asset = canonicalAssetUrl(value, base, type);
    if (!asset) return;
    const location = node.sourceCodeLocation?.attrs?.[attribute];
    if (sourceLocations && !location) throw new Error(`Could not locate ${attribute} in ${sourceUrl}`);
    assets.push({ ...asset, attribute, ...(location ? { location } : {}), value });
  });
  return assets;
}

function escapeAttribute(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function replaceAttribute(source, location, value) {
  const raw = source.slice(location.startOffset, location.endOffset);
  const match = /^(\s*[^=\s]+\s*=\s*)(?:(["'])([\s\S]*)\2|([^\s]+))$/.exec(raw);
  if (!match) throw new Error(`Could not safely rewrite HTML attribute: ${raw}`);
  const quote = match[2] || '"';
  return `${match[1]}${quote}${escapeAttribute(value)}${quote}`;
}

function rootAssetUrl(assetPath, sourceUrl) {
  const rootPath = `/${assetPath.split("/").map(encodeURIComponent).join("/")}`;
  const original = new URL(sourceUrl);
  return `${rootPath}${original.search}`;
}

export function rewriteHtmlAssets(html, sourceUrl, mappings) {
  const replacements = discoverHtmlAssets(html, sourceUrl).flatMap(asset => {
    const localPath = mappings.get(asset.url);
    if (!localPath) return [];
    const value = rootAssetUrl(localPath, asset.url) + asset.fragment;
    return [{
      start: asset.location.startOffset,
      end: asset.location.endOffset,
    value: asset.inlineText ? value : replaceAttribute(html, asset.location, value),
    }];
  }).sort((a, b) => b.start - a.start);
  let result = html;
  for (const replacement of replacements) {
    result = result.slice(0, replacement.start) + replacement.value + result.slice(replacement.end);
  }
  return result;
}

async function htmlFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Page symlink needs review: ${relative}`);
    if (entry.isDirectory()) files.push(...await htmlFiles(path.join(directory, entry.name), relative));
    else if (entry.isFile() && entry.name.endsWith(".html")) files.push(relative);
  }
  return files.sort();
}

async function buildAssetInventory(site, progress) {
  const pages = await htmlFiles(site);
  const refsByUrl = new Map();
  progress?.(`Scanning ${pages.length} HTML pages for Gov.ca.gov JS/CSS references.`);
  for (let index = 0; index < pages.length; index++) {
    const relative = pages[index];
    const html = await readFile(path.join(site, relative), "utf8");
    for (const asset of discoverHtmlAssets(html, sourceUrlForPage(relative), { sourceLocations: false })) {
      const key = `${asset.type}\0${asset.url}`;
      if (!refsByUrl.has(key)) {
        refsByUrl.set(key, {
          url: asset.url,
          type: asset.type,
          localPath: asset.localPath,
          pages: new Set(),
        });
      }
      refsByUrl.get(key).pages.add(relative);
    }
    if ((index + 1) % 500 === 0) {
      progress?.(`Scanned ${index + 1}/${pages.length} HTML pages.`);
      globalThis.gc?.();
    }
  }
  return {
    version: 1,
    pagesScanned: pages.length,
    assets: [...refsByUrl.values()]
      .map(asset => ({ ...asset, pages: [...asset.pages] }))
      .sort((a, b) => a.type.localeCompare(b.type) || a.url.localeCompare(b.url)),
  };
}

function sourceUrlForPage(relative) {
  return new URL(relative.replace(/(^|\/)index\.html$/, "$1"), "https://www.gov.ca.gov/").href;
}

function aliasesForUrl(value, localPath, type) {
  const url = new URL(value);
  const aliases = new Set([normalizeHost(url).href]);
  const archivePrefix = "https://www.gov40.archive.gov.ca.gov/wp-content/uploads/";
  const legacyArchivePrefix = "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/";
  const govPrefix = "https://www.gov.ca.gov/wp-content/uploads/";
  if (govHost(url.hostname) && url.pathname.startsWith("/wp-content/uploads/")) {
    aliases.add(normalizeHost(new URL(url.href.replace(govPrefix, archivePrefix))).href);
  } else if (url.href.startsWith(archivePrefix)) {
    aliases.add(normalizeHost(new URL(url.href.replace(archivePrefix, govPrefix))).href);
  } else if (url.href.startsWith(legacyArchivePrefix)) {
    aliases.add(normalizeHost(new URL(url.href.replace(legacyArchivePrefix, govPrefix))).href);
  }
  return [...aliases].map(alias => {
    const canonical = canonicalAssetUrl(alias, alias, type);
    return canonical && { url: canonical.url, localPath };
  }).filter(Boolean);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

async function writeAtomic(file, contents) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") throw new AggregateError([error, cleanupError]);
    }
    throw error;
  }
}

async function writeIfExpected(file, bytes, allowedHashes = []) {
  await mkdir(path.dirname(file), { recursive: true });
  try {
    const existing = await readFile(file);
    if (existing.equals(bytes)) return;
    if (!allowedHashes.includes(hash(existing))) {
      throw new Error(`Refusing to replace unverified asset or page: ${file}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await writeAtomic(file, bytes);
}

async function downloadGovAsset(url, type) {
  const temporary = path.join(os.tmpdir(), `gov-asset-${randomUUID()}`);
  try {
    const wait = Math.max(0, 2000 - (Date.now() - lastRemoteRequest));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastRemoteRequest = Date.now();
    const { stdout } = await execFileAsync("curl", [
      "--silent", "--show-error", "--location", "--max-redirs", "5",
      "--connect-timeout", "15", "--max-time", "90", "--output", temporary,
      "--write-out", "%{http_code}\t%{content_type}\t%{url_effective}", url,
    ], { maxBuffer: 1024 * 1024 });
    const [status, contentType, finalUrl] = stdout.split("\t");
    const acceptedType = type === "css" ? /text\/css/i.test(contentType || "") :
      /(?:javascript|ecmascript|octet-stream|text\/plain)/i.test(contentType || "");
    if (status !== "200") throw new AssetResponseError(url, status, contentType, finalUrl);
    if (!acceptedType || !govHost(new URL(finalUrl).hostname)) {
      throw new Error(`Unexpected ${type} response for ${url}: ${status} ${contentType} ${finalUrl}`);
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

function assertNoTracking(bytes, url, type) {
  const text = bytes.toString("utf8");
  if (type === "js" && redirectPattern.test(text)) {
    throw new Error(`Tracking signal in script needs manual review before capture: ${url}`);
  }
  if (type === "css") {
    for (const reference of cssReferences(text, url)) {
      if (redirectPattern.test(reference.url)) {
        throw new Error(`Tracking resource in stylesheet needs manual review before capture: ${url}`);
      }
    }
  }
}

async function fetchAsset(asset, archive, fetchRemote) {
  const url = new URL(asset.url);
  if (govHost(url.hostname) && wpformsAnalyticsPaths.includes(url.pathname)) {
    throw new Error(`Production analytics must be removed, not localized: ${asset.url}`);
  }
  if (archiveHost(url.hostname)) {
    const sourcePath = asset.localPath;
    const file = await safeFile(archive, sourcePath);
    if (!file) throw new Error(`Archive source asset is missing: ${sourcePath}`);
    const bytes = await readFile(file);
    assertNoTracking(bytes, asset.url, asset.type);
    return bytes;
  }
  const bytes = await fetchRemote(asset.url, asset.type);
  assertNoTracking(bytes, asset.url, asset.type);
  return bytes;
}

function sourcePathFromCssReference(reference, base) {
  const cssLike = reference.imported || /\.css(?:[?#]|$)/i.test(reference.url);
  if (!cssLike) return null;
  return canonicalAssetUrl(reference.url, base, "css");
}

function inventoryUrl(value, base) {
  let url;
  try {
    url = normalizeHost(new URL(value, base));
  } catch {
    return null;
  }
  if (govHost(url.hostname)) return url.href;
  const archivePrefix = "https://www.gov40.archive.gov.ca.gov/wp-content/uploads/";
  const legacyArchivePrefix = "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/";
  if (url.href.startsWith(archivePrefix)) return url.href.replace(archivePrefix, "https://www.gov.ca.gov/wp-content/uploads/");
  if (url.href.startsWith(legacyArchivePrefix)) {
    return url.href.replace(legacyArchivePrefix, "https://www.gov.ca.gov/wp-content/uploads/");
  }
  return null;
}

async function fileExists(file) {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Not a regular asset file: ${file}`);
    }
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

function readAssetTable(table, type) {
  const name = type === "css" ? "stylesheets" : "scripts";
  if (table.version !== 1 || !Array.isArray(table[name])) {
    throw new Error(`Unsupported ${type} asset table.`);
  }
  const mappings = new Map();
  for (const record of table[name]) {
    const canonical = canonicalAssetUrl(record.sourceUrl, record.sourceUrl, type);
    if (!canonical || typeof record.localPath !== "string") {
      throw new Error(`Invalid ${type} asset mapping: ${JSON.stringify(record)}`);
    }
    for (const alias of aliasesForUrl(canonical.url, record.localPath, type)) {
      mappings.set(alias.url, alias.localPath);
    }
  }
  return mappings;
}

function parseArgs(args) {
  let limit = 100;
  let offset = 0;
  let refreshInventory = false;
  let retryUnavailable = false;
  let type;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--limit" && /^\d+$/.test(args[index + 1] || "") && Number(args[index + 1]) >= 1) {
      limit = Number(args[++index]);
    } else if (args[index] === "--offset" && /^\d+$/.test(args[index + 1] || "")) {
      offset = Number(args[++index]);
    } else if (args[index] === "--refresh") {
      refreshInventory = true;
    } else if (args[index] === "--retry-unavailable") {
      retryUnavailable = true;
    } else if (args[index] === "--type" && ["css", "js"].includes(args[index + 1])) {
      type = args[++index];
    } else {
      throw new Error("Usage: npm run vendor-assets -- [--limit POSITIVE_INTEGER] [--offset NONNEGATIVE_INTEGER] [--type css|js] [--refresh] [--retry-unavailable]");
    }
  }
  return { limit, offset, refreshInventory, retryUnavailable, type };
}

export async function runGovAssetsBatch({
  workRoot = root,
  site = path.resolve(workRoot, "../archive-gov40/_site"),
  archive = site,
  limit = 100,
  offset = 0,
  refreshInventory = false,
  retryUnavailable = false,
  type,
  progress,
  fetchRemote = downloadGovAsset,
  webpImages,
  archivedImages,
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Asset batch limit must be a positive integer.");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Asset batch offset must be a non-negative integer.");
  if (type !== undefined && !["css", "js"].includes(type)) throw new Error("Asset type must be css or js.");
  const rewriteImages = createArchivedImageRewriter(archivedImages ?? await loadArchivedImages(workRoot));
  const duplicateAliases = await loadDuplicateAliases(workRoot, "gov40");
  const lock = path.join(workRoot, ".gov-ca-gov-assets.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid }) + "\n", { flag: "wx" });
  try {
    const cssTable = await readJson(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-css-assets.json"),
      { version: 1, stylesheets: [] });
    const scriptTable = await readJson(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-script-assets.json"),
      { version: 1, scripts: [] });
    const batchReportFile = path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-assets-report.json");
    const batchReport = await readJson(batchReportFile, { version: 1, unavailable: [], failures: [], batches: [] });
    if (batchReport.failures === undefined) batchReport.failures = [];
    if (batchReport.unavailableHistory === undefined) batchReport.unavailableHistory = [];
    if (batchReport.version !== 1 || !Array.isArray(batchReport.unavailable) ||
        !Array.isArray(batchReport.failures) || !Array.isArray(batchReport.batches) ||
        !Array.isArray(batchReport.unavailableHistory)) {
      throw new Error("Unsupported Gov.ca.gov asset batch report.");
    }
    const unavailableUrls = new Set(batchReport.unavailable.map(item => item.url));
    const existingMappings = new Map([
      ...readAssetTable(cssTable, "css"),
      ...readAssetTable(scriptTable, "js"),
    ]);
    const existingRecords = [...cssTable.stylesheets, ...scriptTable.scripts];
    const existingRecordsByUrl = new Map();
    for (const [table, type] of [[cssTable, "css"], [scriptTable, "js"]]) {
      const records = type === "css" ? table.stylesheets : table.scripts;
      for (const record of records) {
        for (const alias of aliasesForUrl(record.sourceUrl, record.localPath, type)) {
          existingRecordsByUrl.set(alias.url, record);
        }
      }
    }
    const inventoryFile = path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-assets-manifest.json");
    let assetInventory;
    if (!refreshInventory) {
      assetInventory = await readJson(inventoryFile, null);
      if (assetInventory && (assetInventory.version !== 1 || !Array.isArray(assetInventory.assets) ||
          !Number.isSafeInteger(assetInventory.pagesScanned))) {
        throw new Error("Unsupported Gov.ca.gov asset inventory manifest.");
      }
    }
    if (!assetInventory) {
      assetInventory = await buildAssetInventory(site, progress);
      await writeAtomic(inventoryFile, `${JSON.stringify(assetInventory, null, 2)}\n`);
    }
    const pending = [];
    for (const task of assetInventory.assets) {
      if (unavailableUrls.has(task.url) && !retryUnavailable) continue;
      const file = existingMappings.get(task.url);
      const record = existingRecordsByUrl.get(task.url);
      if (file && record) {
        let isCurrent = true;
        for (const base of [site, archive]) {
          try {
            const currentHash = hash(await readFile(path.join(base, file)));
            if (currentHash === record.sourceSha256 && record.sourceSha256 !== record.outputSha256) {
              isCurrent = false;
            } else if (currentHash !== record.outputSha256 && currentHash !== record.sourceSha256) {
              throw new Error(`Mapped ${task.type} file changed since its recorded hash: ${path.join(base, file)}`);
            }
          } catch (error) {
            if (error.code === "ENOENT") isCurrent = false;
            else throw error;
          }
        }
        if (isCurrent) continue;
      }
      pending.push(file ? { ...task, localPath: file } : task);
    }
    const selected = pending.filter(asset => !type || asset.type === type).slice(offset, offset + limit);
    progress?.(`Capturing ${selected.length} of ${pending.length} pending direct assets.`);
    const downloaded = new Map();
    const externalAssets = new Set();
    const newlyUnavailable = new Map();
    const capturedDirect = new Set();
    const selectedUrls = new Set(selected.map(item => item.url));
    const capture = async asset => {
      try {
        return await fetchAsset(asset, archive, fetchRemote);
      } catch (error) {
        if (error instanceof AssetResponseError && error.status === 404) {
          newlyUnavailable.set(asset.url, {
            url: asset.url,
            type: asset.type,
            status: error.status,
            reason: error.message,
            recordedAt: new Date().toISOString(),
          });
          externalAssets.add(asset.url);
          return null;
        }
        batchReport.failures.push({
          url: asset.url,
          type: asset.type,
          status: error instanceof AssetResponseError ? error.status : null,
          reason: error.message,
          failedAt: new Date().toISOString(),
        });
        await updateFailureStatus(batchReport, existingRecordsByUrl, site, archive);
        await writeAtomic(batchReportFile, `${JSON.stringify(batchReport, null, 2)}\n`);
        throw error;
      }
    };
    const queue = selected.filter(asset => asset.type === "css").map(asset => asset.url);
    for (const asset of selected.filter(item => item.type === "js")) {
      progress?.(`Capturing JS ${asset.url}`);
      const bytes = await capture(asset);
      if (!bytes) continue;
      downloaded.set(asset.url, { ...asset, bytes, sourceSha256: hash(bytes) });
      capturedDirect.add(asset.url);
    }
    for (let index = 0; index < queue.length; index++) {
      const url = queue[index];
      if (downloaded.has(url) || newlyUnavailable.has(url) ||
          (existingMappings.has(url) && !selectedUrls.has(url))) continue;
      progress?.(`Capturing CSS dependency ${index + 1} (queue size ${queue.length}): ${url}`);
      const task = canonicalAssetUrl(url, url, "css");
      if (!task) continue;
      const directTask = selected.find(item => item.url === url);
      if (directTask?.localPath) task.localPath = directTask.localPath;
      const bytes = await capture(task);
      if (!bytes) continue;
      const item = { ...task, bytes, sourceSha256: hash(bytes) };
      downloaded.set(url, item);
      if (selectedUrls.has(url)) capturedDirect.add(url);
      for (const reference of cssReferences(bytes.toString("utf8"), url)) {
        if (redirectPattern.test(reference.url)) continue;
        const child = sourcePathFromCssReference(reference, url);
        if (child) {
          if (unavailableUrls.has(child.url) && !retryUnavailable) externalAssets.add(child.url);
          else if (!existingMappings.has(child.url) && !downloaded.has(child.url)) queue.push(child.url);
        } else {
          const dependency = inventoryUrl(reference.url, url);
          if (dependency) externalAssets.add(dependency);
        }
      }
    }

    const outputPathByUrl = new Map(existingMappings);
    const newCssByPath = new Map();
    for (const item of downloaded.values()) {
      if (item.type !== "css") continue;
      const sourcePath = canonicalAssetUrl(item.url, item.url, "css").localPath;
      if (!newCssByPath.has(sourcePath)) newCssByPath.set(sourcePath, []);
      newCssByPath.get(sourcePath).push(item);
    }
    for (const [sourcePath, items] of newCssByPath) {
      const previous = cssTable.stylesheets.filter(record =>
        canonicalAssetUrl(record.sourceUrl, record.sourceUrl, "css").localPath === sourcePath);
      const hashes = new Set([...items.map(item => item.sourceSha256), ...previous.map(record => record.sourceSha256)]);
      const paths = new Set(previous.map(record => record.localPath));
      if (hashes.size !== 1 || paths.size > 1) {
        throw new Error(`CSS variants differ or have conflicting saved paths; review before localizing: ${sourcePath}`);
      }
      const localPath = paths.size ? [...paths][0] : sourcePath;
      for (const item of items) {
        item.localPath = localPath;
        for (const alias of aliasesForUrl(item.url, localPath, "css")) outputPathByUrl.set(alias.url, localPath);
      }
    }
    for (const item of downloaded.values()) {
      if (item.type === "js") {
        outputPathByUrl.set(item.url, item.localPath);
        for (const alias of aliasesForUrl(item.url, item.localPath, "js")) outputPathByUrl.set(alias.url, item.localPath);
      }
    }

    const report = webpImages ? null : await loadWebpReport();
    const displayedImages = webpImages || new Set((report.images || []).map(image => image.path));
    for (const item of downloaded.values()) {
      if (item.type !== "css") continue;
      const output = rewriteLocalWpIncludes(rewriteImages(processDisplayCss(
        rewriteCss(item.bytes.toString("utf8"), item.url, outputPathByUrl),
        item.url, displayedImages,
      ).text));
      item.outputBytes = Buffer.from(applyDuplicateAliases(output, item.localPath, "gov40", duplicateAliases));
      item.outputSha256 = hash(item.outputBytes);
    }
    for (const [sourcePath, items] of newCssByPath) {
      const previous = cssTable.stylesheets.filter(record =>
        canonicalAssetUrl(record.sourceUrl, record.sourceUrl, "css").localPath === sourcePath);
      const hashes = new Set([...items.map(item => item.outputSha256), ...previous.map(record => record.outputSha256)]);
      if (hashes.size !== 1) {
        throw new Error(`Rewritten CSS variants differ; review before localizing: ${sourcePath}`);
      }
    }
    for (const item of downloaded.values()) {
      if (item.type === "js") {
        item.outputBytes = item.bytes;
        item.outputSha256 = item.sourceSha256;
      }
    }

    const manifest = await readJson(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-manifest.json"), { pages: [] });
    if (!Array.isArray(manifest.pages)) throw new Error("Invalid Gov.ca.gov page manifest.");
    const recordsByOutput = new Map(manifest.pages.map(record => [record.outputPath, record]));
    const plannedPaths = new Set([...downloaded.values()].map(item => item.localPath));
    const effectiveMappings = new Map();
    for (const [url, localPath] of outputPathByUrl) {
      if (plannedPaths.has(localPath) ||
          (await fileExists(path.join(site, localPath)) && await fileExists(path.join(archive, localPath)))) {
        effectiveMappings.set(url, localPath);
      }
    }
    const pageMappings = new Map();
    for (const asset of assetInventory.assets) {
      const localPath = effectiveMappings.get(asset.url);
      if (!localPath) continue;
      for (const relative of asset.pages) {
        if (!pageMappings.has(relative)) pageMappings.set(relative, new Map());
        pageMappings.get(relative).set(asset.url, localPath);
      }
    }
    progress?.(`Checking mapped references on ${pageMappings.size} HTML pages.`);
    const pageUpdates = [];
    let pagesChecked = 0;
    for (const [relative, mappings] of pageMappings) {
      pagesChecked++;
      if (pagesChecked % 100 === 0) {
        progress?.(`Checked ${pagesChecked}/${pageMappings.size} mapped HTML pages.`);
      }
      const file = path.join(site, relative);
      const original = await readFile(file, "utf8");
      const updated = rewriteHtmlAssets(original, sourceUrlForPage(relative), mappings);
      if (updated !== original) {
        if (path.resolve(site) === path.resolve(archive) &&
            recordsByOutput.get(`docs/${relative}`)?.outputSha256 !== hash(Buffer.from(original))) {
          throw new Error(`Generated page is unrecorded or changed; refusing to overwrite: ${relative}`);
        }
        const archiveFile = path.join(archive, relative);
        let existingArchive;
        try {
          existingArchive = await readFile(archiveFile, "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          throw new Error(`Archive page is missing; refusing partial migration: ${relative}`);
        }
        if (existingArchive !== original && existingArchive !== updated) {
          throw new Error(`Archive page differs from docs; refusing to overwrite: ${relative}`);
        }
        pageUpdates.push({
          relative,
          originalSha256: hash(Buffer.from(original)),
          updatedSha256: hash(Buffer.from(updated)),
        });
      }
      collectIfHeapHigh();
    }

    const knownHashesByPath = new Map();
    for (const record of existingRecords) {
      if (!knownHashesByPath.has(record.localPath)) knownHashesByPath.set(record.localPath, new Set());
      for (const value of [record.sourceSha256, record.outputSha256]) {
        if (value) knownHashesByPath.get(record.localPath).add(value);
      }
    }
    for (const item of downloaded.values()) {
      const originals = path.join(workRoot, "gov-ca-gov-captures/assets",
        item.type === "css" ? "css" : "js", `${item.sourceSha256}.${item.type}`);
      const output = path.join(site, item.localPath);
      const archiveOutput = path.join(archive, item.localPath);
      const oldHashes = [...(knownHashesByPath.get(item.localPath) || [])];
      await writeIfExpected(originals, item.bytes, [item.sourceSha256]);
      await writeIfExpected(output, item.outputBytes, [item.sourceSha256, ...oldHashes]);
      await writeIfExpected(archiveOutput, item.outputBytes, [item.sourceSha256, ...oldHashes]);
    }

    const cssRecords = new Map(cssTable.stylesheets.map(item => [item.sourceUrl, item]));
    const scriptRecords = new Map(scriptTable.scripts.map(item => [item.sourceUrl, item]));
    for (const item of downloaded.values()) {
      const table = item.type === "css" ? cssRecords : scriptRecords;
      const originalPath = `gov-ca-gov-captures/assets/${item.type === "css" ? "css" : "js"}/${item.sourceSha256}.${item.type}`;
      const record = {
        sourceUrl: item.url,
        localPath: item.localPath,
        originalPath,
        sourceSha256: item.sourceSha256,
        outputSha256: item.outputSha256,
        bytes: item.bytes.length,
      };
      for (const alias of aliasesForUrl(item.url, item.localPath, item.type)) {
        const current = table.get(alias.url);
        if (current && (current.localPath !== item.localPath ||
            (current.sourceSha256 !== item.sourceSha256 && current.outputSha256 !== item.outputSha256))) {
          throw new Error(`Existing asset mapping differs for ${alias.url}`);
        }
        table.set(alias.url, { ...record, sourceUrl: alias.url });
      }
    }
    cssTable.stylesheets = [...cssRecords.values()].sort((a, b) => a.sourceUrl.localeCompare(b.sourceUrl));
    scriptTable.scripts = [...scriptRecords.values()].sort((a, b) => a.sourceUrl.localeCompare(b.sourceUrl));
    await writeAtomic(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-css-assets.json"),
      `${JSON.stringify(cssTable, null, 2)}\n`);
    await writeAtomic(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-script-assets.json"),
      `${JSON.stringify(scriptTable, null, 2)}\n`);

    const inventory = new Set((await readFile(path.join(workRoot, "gov-ca-gov-external-assets.txt"), "utf8"))
      .split(/\r?\n/).filter(Boolean));
    const mappedUrls = new Set(outputPathByUrl.keys());
    const removeFromInventory = new Set();
    for (const existing of inventory) {
      const canonical = canonicalAssetUrl(existing, existing, "css");
      if (canonical && mappedUrls.has(canonical.url)) removeFromInventory.add(existing);
    }
    for (const existing of removeFromInventory) inventory.delete(existing);
    const outputCss = [...downloaded.values()].filter(item => item.type === "css")
      .map(item => item.outputBytes.toString("utf8")).join("\n");
    const remainingAssets = filterAssetsRewrittenToWebp([...externalAssets], outputCss,
      [...displayedImages].map(imagePath => ({ path: imagePath, displayOnly: true })));
    for (const url of await outstandingAssetUrls(remainingAssets, path.join(archive, "wp-content/uploads"))) {
      if (!isLocalWpIncludesAsset(url) && rewriteImages(url) === url) inventory.add(url);
    }
    await writeAtomic(path.join(workRoot, "gov-ca-gov-external-assets.txt"),
      `${[...inventory].sort().join("\n")}\n`);

    for (const update of pageUpdates) {
      const record = recordsByOutput.get(`docs/${update.relative}`);
      if (record) {
        record.outputSha256 = update.updatedSha256;
        record.transformations = [...new Set([...(record.transformations || []), "vendor-gov-assets-1"])];
      }
    }
    for (const update of pageUpdates) {
      const sourceUrl = sourceUrlForPage(update.relative);
      const mappings = pageMappings.get(update.relative);
      const sourceFile = path.join(site, update.relative);
      const original = await readFile(sourceFile);
      const originalHash = hash(original);
      if (originalHash === update.updatedSha256) continue;
      if (originalHash !== update.originalSha256) {
        throw new Error(`Page changed after preflight; refusing to overwrite: ${sourceFile}`);
      }
      const updated = rewriteHtmlAssets(original.toString("utf8"), sourceUrl, mappings);
      const bytes = Buffer.from(updated);
      if (hash(bytes) !== update.updatedSha256) {
        throw new Error(`Page output changed after preflight; refusing to overwrite: ${sourceFile}`);
      }
      await writeIfExpected(sourceFile, bytes, [update.originalSha256]);
      await writeIfExpected(path.join(archive, update.relative), bytes,
        [update.originalSha256, update.updatedSha256]);
    }
    for (const asset of assetInventory.assets) {
      if (effectiveMappings.has(asset.url)) asset.pages = [];
    }
    await writeAtomic(inventoryFile, `${JSON.stringify(assetInventory, null, 2)}\n`);
    if (pageUpdates.length) {
      await writeAtomic(path.join(workRoot, "gov-ca-gov-data", "gov-ca-gov-manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const retried = new Set([...downloaded.keys(), ...newlyUnavailable.keys()]);
    batchReport.unavailable = batchReport.unavailable.filter(item => {
      if (!retried.has(item.url)) return true;
      batchReport.unavailableHistory.push({ ...item, supersededAt: new Date().toISOString(),
        disposition: newlyUnavailable.has(item.url) ? "retried-unavailable" : "localized" });
      return false;
    });
    for (const item of newlyUnavailable.values()) batchReport.unavailable.push(item);
    await updateFailureStatus(batchReport, new Map([
      ...cssTable.stylesheets.map(record => [record.sourceUrl, record]),
      ...scriptTable.scripts.map(record => [record.sourceUrl, record]),
    ]), site, archive);
    const result = {
      pagesScanned: assetInventory.pagesScanned,
      directAssetsFound: assetInventory.assets.length,
      directAssetsAttempted: selected.length,
      offset,
      directAssetsCaptured: capturedDirect.size,
      directAssetsUnavailable: newlyUnavailable.size,
      cssDependenciesCaptured: [...downloaded.values()].filter(item => item.type === "css").length -
        [...capturedDirect].filter(url => selected.some(item => item.url === url && item.type === "css")).length,
      totalFilesCaptured: downloaded.size,
      pagesRelinked: pageUpdates.length,
      remainingDirectAssets: pending.length - selected.length,
      unresolvedAssets: batchReport.unavailable.length,
      failedAssets: batchReport.currentFailures.length,
      externalGovDependenciesRecorded: externalAssets.size,
    };
    batchReport.batches.push({ ...result, completedAt: new Date().toISOString() });
    await writeAtomic(batchReportFile,
      `${JSON.stringify(batchReport, null, 2)}\n`);
    return result;
  } finally {
    await unlink(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    runGovAssetsBatch({
      ...options,
      progress: message => console.error(`[vendor-assets] ${message}`),
    }).then(result => console.log(JSON.stringify(result, null, 2)))
      .catch(error => {
        console.error(error);
        process.exitCode = 1;
      });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
