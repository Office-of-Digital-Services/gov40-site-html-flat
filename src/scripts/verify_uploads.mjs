import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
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
  const isArchive = url.hostname === "www.archive.gov.ca.gov";
  const uploadPrefix = isGov ? prefix : isArchive ? `/archive/gov40${prefix}` : null;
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
export function extractDocumentReferences({ html, sourceUrl }) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const base = doc.querySelector("base[href]")?.getAttribute("href") || sourceUrl;
  const refs = [];
  const stylesheets = [];
  const add = (value, stylesheet = false) => {
    if (!value || value.startsWith("#") || value.startsWith("data:")) return;
    try {
      const url = new URL(value, new URL(base, sourceUrl)).href;
      refs.push(url);
      if (stylesheet) stylesheets.push(url);
    } catch {
      throw new Error(`Invalid reference ${JSON.stringify(value)} in ${sourceUrl}`);
    }
  };
  const css = text => {
    for (const match of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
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
  return { refs, stylesheets };
}

export function cssReferences(text, base) {
  const refs = [];
  const pattern = /(@import\s+)?url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of text.matchAll(pattern)) {
    const value = (match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6]).trim();
    if (!value || value.startsWith("#") || value.startsWith("data:")) continue;
    refs.push({ url: new URL(value, base).href, imported: Boolean(match[1] || match[5] || match[6]) });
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

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function run() {
  const original = path.join(root, "imagework/original/wp-content/uploads");
  const verified = path.join(root, "imagework/verified/wp-content/uploads");
  const output = path.join(root, "gov-ca-gov-upload-verification.json");
  const records = new Map();
  const stylesheetQueue = new Set();
  const externalStylesheets = new Set();
  const add = (url, source) => {
    const upload = uploadPath(url, source.startsWith("http") ? source : "https://www.gov.ca.gov/");
    if (!upload) return;
    if (!records.has(upload.path)) records.set(upload.path, { urls: new Set(), sources: new Set() });
    records.get(upload.path).urls.add(upload.url);
    records.get(upload.path).sources.add(source);
  };
  const pages = await filesUnder(path.join(root, "docs"));
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  try {
    const page = await browser.newPage();
    for (const file of pages) {
      const relative = path.relative(path.join(root, "docs"), file).split(path.sep).join("/");
      const sourceUrl = new URL(relative.replace(/(^|\/)index\.html$/, "$1"), "https://www.gov.ca.gov/").href;
      const result = await page.evaluate(extractDocumentReferences, { html: await readFile(file, "utf8"), sourceUrl });
      for (const url of result.refs) add(url, `docs/${relative}`);
      for (const url of result.stylesheets) stylesheetQueue.add(url);
    }
  } finally {
    await browser.close();
  }

  const inspectedStylesheets = new Set();
  for (const url of stylesheetQueue) {
    if (inspectedStylesheets.has(url)) continue;
    inspectedStylesheets.add(url);
    const upload = uploadPath(url, "https://www.gov.ca.gov/");
    const file = upload && await safeFile(original, upload.path);
    if (!file) {
      externalStylesheets.add(url);
      continue;
    }
    for (const ref of cssReferences(await readFile(file, "utf8"), url)) {
      add(ref.url, url);
      if (ref.imported || /\.css(?:[?#]|$)/i.test(ref.url)) stylesheetQueue.add(ref.url);
    }
  }

  const inventory = new Map();
  for (const line of (await readFile(path.join(root, "gov-ca-gov-external-assets.txt"), "utf8")).split(/\r?\n/)) {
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
    const source = await safeFile(original, relative);
    if (!source) {
      missing.push(details);
      continue;
    }
    const sourceHash = await sha256(source);
    const destination = path.join(verified, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    const existing = await safeFile(verified, relative);
    if (existing) {
      if (await sha256(existing) !== sourceHash) throw new Error(`Verified file differs: ${destination}`);
    } else {
      await copyFile(source, destination, constants.COPYFILE_EXCL);
      if (await sha256(destination) !== sourceHash) throw new Error(`Copy verification failed: ${destination}`);
    }
    const stat = await lstat(source);
    matched.push({ ...details, bytes: stat.size, sha256: sourceHash });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    scope: "Static references in generated HTML and locally available upload stylesheets; not a complete runtime or external stylesheet audit.",
    pagesScanned: pages.length,
    matchedCount: matched.length,
    matchedBytes: matched.reduce((sum, item) => sum + item.bytes, 0),
    missingCount: missing.length,
    inventoryOnlyCount: inventory.size,
    externalStylesheets: [...externalStylesheets].sort(),
    matched,
    missing,
    inventoryOnly: [...inventory].sort(([a], [b]) => a.localeCompare(b)).map(([file, urls]) => ({ path: file, urls })),
  };
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ pages: pages.length, matched: matched.length, missing: missing.length, inventoryOnly: inventory.size, bytes: report.matchedBytes, externalStylesheets: externalStylesheets.size }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
