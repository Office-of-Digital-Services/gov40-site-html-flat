import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { cssUrlPattern } from "./css_patterns.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const archiveUploadsRoot = path.resolve(root, "../archive-gov40/_site/wp-content/uploads");
const prefix = "/wp-content/uploads/";

export function uploadPath(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const isGov = ["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname);
  const isLegacyArchive = ["archive.gov.ca.gov", "www.archive.gov.ca.gov"].includes(url.hostname);
  const isGov40Archive = ["gov40.archive.gov.ca.gov", "www.gov40.archive.gov.ca.gov"].includes(url.hostname);
  const uploadPrefix = isGov ? prefix : isGov40Archive ? prefix :
    isLegacyArchive ? `/archive/gov40${prefix}` : null;
  if (!uploadPrefix || !url.pathname.startsWith(uploadPrefix)) return null;
  const segments = url.pathname.slice(uploadPrefix.length).split("/");
  try {
    const decoded = segments.map(segment => decodeURIComponent(segment));
    if (decoded.some(segment => !segment || segment === "." || segment === ".." ||
        segment.includes("/") || segment.includes("\\") || segment.includes("\0"))) {
      throw new Error("unsafe path");
    }
    return { path: decoded.join("/"), url: url.href };
  } catch {
    throw new Error(`Unsafe or invalid upload URL: ${url.href}`);
  }
}

// Runs inside a browser DOMParser; resources and scripts are not loaded.
export function extractDocumentReferences({ html, sourceUrl, cssUrlPattern }) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const base = doc.querySelector("base[href]")?.getAttribute("href") || sourceUrl;
  const refs = [];
  const stylesheets = [];
  const stylesheetLinks = [];
  const add = (value, stylesheet = false) => {
    if (!value || value.startsWith("#") || value.startsWith("data:")) return;
    try {
      const url = new URL(value, new URL(base, sourceUrl)).href;
      refs.push(url);
      if (stylesheet) {
        stylesheets.push(url);
        stylesheetLinks.push({ url, local: !doc.querySelector("base[href]") &&
          !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value) });
      }
    } catch {
      throw new Error(`Invalid reference ${JSON.stringify(value)} in ${sourceUrl}`);
    }
  };
  const css = text => {
    for (const match of text.matchAll(new RegExp(cssUrlPattern, "gi"))) {
      add((match[1] ?? match[2] ?? match[3]).trim());
    }
  };
  for (const el of doc.querySelectorAll("[src], [href], [poster], [data-src], [data-lazy-src], object[data], [srcset], [data-srcset], [style]")) {
    for (const attr of ["src", "href", "poster", "data-src", "data-lazy-src"]) {
      if (el.hasAttribute(attr)) add(el.getAttribute(attr),
        attr === "href" && el.tagName === "LINK" && el.relList.contains("stylesheet"));
    }
    if (el.tagName === "OBJECT" && el.hasAttribute("data")) add(el.getAttribute("data"));
    for (const attr of ["srcset", "data-srcset"]) {
      if (!el.hasAttribute(attr)) continue;
      const value = el.getAttribute(attr);
      let position = 0;
      while (position < value.length) {
        while (position < value.length && /[\s,]/.test(value[position])) position++;
        const start = position;
        while (position < value.length && !/\s/.test(value[position])) position++;
        const candidate = value.slice(start, position);
        if (!candidate) break;
        const trailingComma = candidate.endsWith(",");
        add(candidate.replace(/,+$/, ""));
        if (!trailingComma) {
          let depth = 0;
          while (position < value.length) {
            const char = value[position++];
            if (char === "(") depth++;
            else if (char === ")") depth--;
            else if (char === "," && depth === 0) break;
          }
        }
      }
    }
    if (el.hasAttribute("style")) css(el.getAttribute("style"));
  }
  for (const el of doc.querySelectorAll("style")) css(el.textContent);
  for (const el of doc.querySelectorAll("meta[content]")) {
    const name = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
    if (/^(?:og:(?:image|video|audio)(?::(?:url|secure_url))?|twitter:(?:image|player:stream))$/.test(name)) {
      add(el.getAttribute("content"));
    }
  }
  return { refs, stylesheets, stylesheetLinks };
}

export function cssReferences(text, base, { includeValue = false } = {}) {
  const refs = [];
  const pattern = new RegExp(String.raw`(@import\s+)?${cssUrlPattern}|@import\s+(?:"([^"]*)"|'([^']*)')`, "gi");
  for (const match of text.matchAll(pattern)) {
    const value = (match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6]).trim();
    if (!value || value.startsWith("#") || value.startsWith("data:")) continue;
    refs.push({ url: new URL(value, base).href, imported: Boolean(match[1] || match[5] || match[6]),
      ...(includeValue ? { value } : {}) });
  }
  return refs;
}

async function filesUnder(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await filesUnder(file));
    else if (entry.isFile() && file.endsWith(".html")) result.push(file);
  }
  return result.sort();
}

export async function safeFile(base, relative) {
  let current = base;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Symlink needs review: ${current}`);
    if (current === path.join(base, relative) && !stat.isFile()) {
      throw new Error(`Not a regular file: ${current}`);
    }
  }
  return current;
}

export async function outstandingAssetUrls(urls, uploads = archiveUploadsRoot) {
  const result = [];
  const deployment = path.resolve(uploads, "../..");
  let checkedDeployment = false;
  let checkedUploads = false;
  for (const value of urls) {
    const url = new URL(value);
    if (["archive.gov.ca.gov", "www.archive.gov.ca.gov",
      "gov40.archive.gov.ca.gov", "www.gov40.archive.gov.ca.gov"].includes(url.hostname)) continue;
    if (["http:", "https:"].includes(url.protocol) &&
        ["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname) &&
        /^\/(?:wp-content|wp-includes)\//.test(url.pathname) && !url.search) {
      const segments = url.pathname.slice(1).split("/").map(segment => decodeURIComponent(segment));
      if (segments.some(segment => !segment || segment === "." || segment === ".." ||
          segment.includes("/") || segment.includes("\\") || segment.includes("\0"))) {
        throw new Error(`Unsafe or invalid asset URL: ${url.href}`);
      }
      if (!checkedDeployment) {
        if (!(await lstat(deployment)).isDirectory()) throw new Error(`Deployment root is not a directory: ${deployment}`);
        checkedDeployment = true;
      }
      if (url.pathname.startsWith(prefix) && !checkedUploads) {
        if (!(await lstat(uploads)).isDirectory()) throw new Error(`Uploads root is not a directory: ${uploads}`);
        checkedUploads = true;
      }
      if (await safeFile(deployment, segments.join("/"))) continue;
    }
    result.push(value);
  }
  return result;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function run({
  site = path.resolve(root, "../archive-gov40/_site"),
  uploads = archiveUploadsRoot,
  output = path.join(root, "gov-ca-gov-data", "gov-ca-gov-upload-verification.json"),
  inventoryFile = path.join(root, "gov-ca-gov-external-assets.txt"),
  cssMappings,
} = {}) {
  if (!(await lstat(uploads)).isDirectory()) throw new Error(`Uploads root is not a directory: ${uploads}`);
  let recoveredUploads;
  try {
    const previous = JSON.parse(await readFile(output, "utf8"));
    if (previous.recoveredUploads !== undefined && !Array.isArray(previous.recoveredUploads)) {
      throw new Error("Invalid recovered upload history.");
    }
    recoveredUploads = previous.recoveredUploads;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (cssMappings === undefined) {
    const table = JSON.parse(await readFile(path.join(root, "gov-ca-gov-data/gov-ca-gov-css-assets.json"), "utf8"));
    if (table.version !== 1 || !Array.isArray(table.stylesheets)) throw new Error("Invalid CSS asset table.");
    cssMappings = table.stylesheets;
  }
  const localCss = new Map();
  for (const record of cssMappings) {
    if (typeof record.localPath !== "string" || record.localPath.startsWith("/") ||
        record.localPath.includes("\\") || record.localPath.split("/").some(part => !part || part === "." || part === "..") ||
        !/^[a-f0-9]{64}$/.test(record.outputSha256 || "")) {
      throw new Error("Invalid local CSS mapping.");
    }
    const encodedPath = record.localPath.split("/").map(encodeURIComponent).join("/");
    const pathname = new URL(encodedPath, "https://www.gov.ca.gov/").pathname;
    const prior = localCss.get(pathname);
    if (prior && prior.outputSha256 !== record.outputSha256) throw new Error(`Conflicting CSS mappings: ${pathname}`);
    localCss.set(pathname, record);
  }
  const records = new Map();
  const stylesheetQueue = [];
  const queuedStylesheets = new Set();
  const externalStylesheets = new Set();
  const missingLocalStylesheets = new Set();
  const enqueueStylesheet = (url, local) => {
    const key = `${local ? "local" : "external"}:${url}`;
    if (!queuedStylesheets.has(key)) {
      queuedStylesheets.add(key);
      stylesheetQueue.push({ url, local });
    }
  };
  const add = (url, source) => {
    const upload = uploadPath(url, source.startsWith("http") ? source : "https://www.gov.ca.gov/");
    if (!upload) return;
    if (!records.has(upload.path)) records.set(upload.path, { urls: new Set(), sources: new Set() });
    records.get(upload.path).urls.add(upload.url);
    records.get(upload.path).sources.add(source);
  };
  const pages = await filesUnder(site);
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  try {
    const page = await browser.newPage();
    for (const file of pages) {
      const relative = path.relative(site, file).split(path.sep).join("/");
      const sourceUrl = new URL(relative.replace(/(^|\/)index\.html$/, "$1"), "https://www.gov.ca.gov/").href;
      const result = await page.evaluate(extractDocumentReferences, { html: await readFile(file, "utf8"), sourceUrl, cssUrlPattern });
      for (const url of result.refs) add(url, `docs/${relative}`);
      for (const link of result.stylesheetLinks) enqueueStylesheet(link.url, link.local);
    }
  } finally {
    await browser.close();
  }

  for (const { url, local } of stylesheetQueue) {
    const mapping = local ? localCss.get(new URL(url).pathname) : null;
    const upload = uploadPath(url, "https://www.gov.ca.gov/");
    const file = mapping ? await safeFile(site, mapping.localPath) :
      upload && await safeFile(uploads, upload.path);
    if (mapping && !file) {
      missingLocalStylesheets.add(mapping.localPath);
      continue;
    }
    if (!file) {
      externalStylesheets.add(url);
      continue;
    }
    const text = await readFile(file, "utf8");
    if (mapping && createHash("sha256").update(text).digest("hex") !== mapping.outputSha256) {
      throw new Error(`Localized stylesheet differs from its recorded hash: ${mapping.localPath}`);
    }
    for (const ref of cssReferences(text, url, { includeValue: true })) {
      add(ref.url, url);
      if (ref.imported || /\.css(?:[?#]|$)/i.test(ref.url)) {
        enqueueStylesheet(ref.url, Boolean(mapping) && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref.value));
      }
    }
  }

  const inventory = new Map();
  for (const line of (await readFile(inventoryFile, "utf8")).split(/\r?\n/)) {
    if (!line) continue;
    const upload = uploadPath(line, "https://www.gov.ca.gov/");
    if (upload && !records.has(upload.path)) {
      if (!inventory.has(upload.path)) inventory.set(upload.path, []);
      inventory.get(upload.path).push(upload.url);
    }
  }
  const matched = [], missing = [];
  for (const [relative, record] of [...records].sort(([a], [b]) => a.localeCompare(b))) {
    const details = { path: relative, urls: [...record.urls].sort(), sources: [...record.sources].sort() };
    const source = await safeFile(uploads, relative);
    if (!source) {
      missing.push(details);
      continue;
    }
    const sourceHash = await sha256(source);
    const stat = await lstat(source);
    matched.push({ ...details, bytes: stat.size, sha256: sourceHash });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    uploadsRoot: uploads,
    scope: "Static references in generated HTML, hash-verified mapped local stylesheets, and locally available upload stylesheets; not a complete runtime or external stylesheet audit.",
    pagesScanned: pages.length,
    matchedCount: matched.length,
    matchedBytes: matched.reduce((sum, item) => sum + item.bytes, 0),
    missingCount: missing.length,
    inventoryOnlyCount: inventory.size,
    externalStylesheets: [...externalStylesheets].sort(),
    missingLocalStylesheets: [...missingLocalStylesheets].sort(),
    matched,
    missing,
    inventoryOnly: [...inventory].sort(([a], [b]) => a.localeCompare(b)).map(([file, urls]) => ({ path: file, urls })),
    ...(recoveredUploads === undefined ? {} : { recoveredUploads }),
  };
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ pages: pages.length, matched: matched.length, missing: missing.length, inventoryOnly: inventory.size, bytes: report.matchedBytes, externalStylesheets: externalStylesheets.size, missingLocalStylesheets: missingLocalStylesheets.size }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
