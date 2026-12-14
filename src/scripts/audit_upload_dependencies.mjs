import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { cssReferences, safeFile, uploadPath } from "./verify_uploads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const origin = "http://archive.test";
const defaultViewports = [{ width: 375, height: 812 }, { width: 1440, height: 900 }];

async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function scriptSignals(text) {
  const patterns = {
    imageElement: /\bnew\s+Image\s*\(|\bcreateElement\s*\(\s*["'`]img["'`]/i,
    sourceMutation: /\.\s*(?:src|srcset)\b|\bsetAttribute\s*\(\s*["'`](?:src|srcset)["'`]/i,
    uploadsPath: /wp-content\/uploads/i,
    resizeParameter: /[?&]resize=/i,
  };
  return Object.entries(patterns).filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

export function validateScenario(scenario) {
  if (!scenario || !Array.isArray(scenario.pages) || !scenario.pages.length) {
    throw new Error("Scenario needs a nonempty pages array.");
  }
  const viewports = scenario.viewports ?? defaultViewports;
  if (!Array.isArray(viewports) || !viewports.length || viewports.some(v =>
    !Number.isInteger(v.width) || v.width < 1 || v.width > 4096 ||
    !Number.isInteger(v.height) || v.height < 1 || v.height > 4096)) {
    throw new Error("Invalid scenario viewports.");
  }
  for (const page of scenario.pages) {
    if (typeof page.path !== "string" || !page.path.startsWith("/") || page.path.startsWith("//") ||
        new URL(page.path, origin).origin !== origin || page.path.includes("\\")) {
      throw new Error("Scenario page paths must be local absolute paths.");
    }
    if (page.actions !== undefined && !Array.isArray(page.actions)) throw new Error("Actions must be an array.");
    for (const action of page.actions || []) {
      if (!action || !["click", "press"].includes(action.type) ||
          (action.type === "click" && (typeof action.selector !== "string" || !action.selector)) ||
          (action.type === "press" && (typeof action.key !== "string" || !action.key))) {
        throw new Error("Actions must be click with selector or press with key.");
      }
    }
  }
  return { pages: scenario.pages, viewports };
}

export async function loadCache(manifestFile, cacheRoot) {
  if (!manifestFile) return new Map();
  const entries = JSON.parse(await readFile(manifestFile, "utf8"));
  if (!Array.isArray(entries)) throw new Error("Cache manifest must be an array.");
  const cache = new Map();
  for (const entry of entries) {
    const url = new URL(entry.url);
    if (!["http:", "https:"].includes(url.protocol) || url.href !== entry.url || url.hash ||
        typeof entry.path !== "string" || entry.path.startsWith("/") ||
        entry.path.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\")) ||
        !/^[a-f0-9]{64}$/.test(entry.sha256) || cache.has(entry.url)) {
      throw new Error(`Invalid cache entry: ${JSON.stringify(entry)}`);
    }
    const file = await safeFile(cacheRoot, entry.path);
    if (!file) throw new Error(`Cached dependency is missing: ${entry.path}`);
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw new Error(`Cached dependency hash mismatch: ${entry.path}`);
    }
    cache.set(entry.url, { file, bytes });
  }
  return cache;
}

async function localDocument(site, pathname) {
  const parts = pathname.split("/").filter(Boolean).map(part => decodeURIComponent(part));
  if (parts.some(part => part === "." || part === ".." || part.includes("/") || part.includes("\\"))) {
    throw new Error(`Unsafe document path: ${pathname}`);
  }
  if (pathname.endsWith("/") || parts.length === 0) parts.push("index.html");
  return safeFile(site, parts.join("/"));
}

export async function inspectStylesheets(urls, cache, original, verified) {
  const queue = new Set(urls);
  const inspected = [], unresolved = [], uploads = new Map(), external = new Map(), errors = [];
  for (const url of queue) {
    const upload = uploadPath(url, origin);
    const local = upload ? await safeFile(original, upload.path) : null;
    const cacheUrl = new URL(url);
    cacheUrl.hash = "";
    const cached = cache.get(cacheUrl.href);
    if (!local && !cached) {
      unresolved.push(url);
      continue;
    }
    const text = local ? await readFile(local, "utf8") : cached.bytes.toString("utf8");
    inspected.push(url);
    let references;
    try {
      references = cssReferences(text, url);
    } catch (error) {
      errors.push({ stylesheet: url, error: error.message });
      continue;
    }
    for (const ref of references) {
      const item = uploadPath(ref.url, url);
      if (item) {
        if (!uploads.has(item.path)) uploads.set(item.path, { urls: new Set(), stylesheets: new Set() });
        uploads.get(item.path).urls.add(item.url);
        uploads.get(item.path).stylesheets.add(url);
      } else {
        if (!external.has(ref.url)) external.set(ref.url, new Set());
        external.get(ref.url).add(url);
      }
      if (ref.imported || /\.css(?:[?#]|$)/i.test(ref.url)) queue.add(ref.url);
    }
  }
  const found = [];
  for (const [file, info] of [...uploads].sort(([a], [b]) => a.localeCompare(b))) {
    found.push({
      path: file, urls: [...info.urls].sort(), stylesheets: [...info.stylesheets].sort(),
      originalPresent: Boolean(await safeFile(original, file)),
      verifiedPresent: Boolean(await safeFile(verified, file)),
    });
  }
  return {
    inspected: inspected.sort(), unresolved: unresolved.sort(), errors, uploads: found,
    external: [...external].sort(([a], [b]) => a.localeCompare(b))
      .map(([url, sources]) => ({ url, stylesheets: [...sources].sort() })),
  };
}

export async function auditPages({ site, uploads, verified, cache, scenario }) {
  const selected = validateScenario(scenario);
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  const runs = [], hashes = new Map();
  const hash = async file => {
    if (!hashes.has(file)) hashes.set(file, await hashFile(file));
    return hashes.get(file);
  };
  try {
    for (const spec of selected.pages) {
      for (const viewport of selected.viewports) {
        const context = await browser.newContext({ viewport, serviceWorkers: "block", offline: true });
        const page = await context.newPage();
        const requests = [], errors = [], actions = [], scripts = [];
        const recordScript = (url, bytes) => {
          const text = bytes.toString("utf8");
          scripts.push({
            url, sha256: createHash("sha256").update(bytes).digest("hex"),
            signals: scriptSignals(text),
          });
        };
        page.on("pageerror", error => errors.push(error.message));
        page.on("websocket", socket => requests.push({
          url: socket.url(), method: "WEBSOCKET", resourceType: "websocket", result: "offline",
        }));
        await context.route("**/*", async route => {
          try {
            const request = route.request();
            const url = request.url();
            const parsed = new URL(url);
            const entry = { url, method: request.method(), resourceType: request.resourceType() };
            requests.push(entry);
            if (request.method() !== "GET") {
              entry.result = "blocked-non-get";
              await route.abort();
              return;
            }
            const isLocal = parsed.origin === origin;
            const upload = uploadPath(isLocal ? `https://www.gov.ca.gov${parsed.pathname}${parsed.search}` : url, origin);
            let file;
            if (upload) {
              entry.uploadPath = upload.path;
              if (verified) entry.verifiedPresent = Boolean(await safeFile(verified, upload.path));
              file = await safeFile(uploads, upload.path);
              entry.result = file ? "upload" : "missing-upload";
              if (file) entry.sha256 = await hash(file);
            } else if (isLocal) {
              file = await localDocument(site, parsed.pathname);
              entry.result = file ? "site" : "missing-site-file";
            } else if (cache.has(url)) {
              entry.result = "cached";
              if (entry.resourceType === "script") recordScript(url, cache.get(url).bytes);
              const contentType = entry.resourceType === "stylesheet" ? "text/css" :
                entry.resourceType === "script" ? "application/javascript" : "application/octet-stream";
              await route.fulfill({ body: cache.get(url).bytes, contentType });
              return;
            } else {
              entry.result = "blocked-external";
            }
            if (file) {
              if (entry.resourceType === "script") recordScript(url, await readFile(file));
              await route.fulfill({ path: file });
            }
            else if (entry.result === "blocked-external") await route.abort();
            else await route.fulfill({ status: 404, body: "Not available in audit" });
          } catch (error) {
            errors.push(`Request handling failed for ${route.request().url()}: ${error.message}`);
            await route.abort();
          }
        });
        const document = await localDocument(site, new URL(spec.path, origin).pathname);
        const run = { path: spec.path, viewport, pageSha256: document ? await hash(document) : null,
          requests, errors, actions, scripts };
        runs.push(run);
        try {
          const response = await page.goto(new URL(spec.path, origin).href, { waitUntil: "load", timeout: 30000 });
          run.navigationStatus = response?.status() ?? null;
          if (!response || !response.ok()) errors.push(`Page navigation failed: ${run.navigationStatus}`);
          for (const action of spec.actions || []) {
            try {
              if (action.type === "click") await page.locator(action.selector).first().click({ timeout: 5000 });
              else await page.keyboard.press(action.key);
              actions.push({ ...action, result: "performed" });
            } catch (error) {
              actions.push({ ...action, result: "failed", error: error.message });
            }
          }
          run.scrollComplete = await page.evaluate(async () => {
            for (let i = 0; i < 30; i++) {
              if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1) return true;
              window.scrollBy(0, window.innerHeight);
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
          });
          await page.waitForTimeout(500);
          const inline = await page.evaluate(() => [...document.scripts]
            .filter(script => !script.src && ["", "text/javascript", "application/javascript", "module"].includes(script.type.toLowerCase()))
            .map(script => script.textContent));
          for (const text of inline) recordScript("inline", Buffer.from(text));
        } catch (error) {
          errors.push(error.message);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return runs;
}

export async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (!["--scenario", "--output", "--cache-manifest", "--uploads"].includes(name) ||
        !args[i + 1] || args[i + 1].startsWith("--") || options[name]) {
      throw new Error(`Invalid option or missing value: ${name}`);
    }
    options[name] = args[++i];
  }
  if (!options["--scenario"] || !options["--output"] ||
      !["original", "verified"].includes(options["--uploads"] || "original")) {
    throw new Error("Use --scenario FILE --output FILE [--cache-manifest FILE] [--uploads original|verified].");
  }
  try {
    await lstat(options["--output"]);
    throw new Error(`Output already exists: ${options["--output"]}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const scenario = validateScenario(JSON.parse(await readFile(options["--scenario"], "utf8")));
  const original = path.join(root, "imagework/original/wp-content/uploads");
  const verified = path.join(root, "imagework/verified/wp-content/uploads");
  const cache = await loadCache(options["--cache-manifest"], path.join(root, "imagework/dependency-cache"));
  const previousBytes = await readFile(path.join(root, "gov-ca-gov-upload-verification.json"));
  const previous = JSON.parse(previousBytes);
  const urls = [...previous.externalStylesheets,
    ...previous.matched.filter(item => /\.css$/i.test(item.path)).flatMap(item => item.urls)];
  const stylesheets = await inspectStylesheets(urls, cache, original, verified);
  const uploadsMode = options["--uploads"] || "original";
  const runs = await auditPages({ site: path.join(root, "docs"),
    uploads: uploadsMode === "original" ? original : verified, verified, cache, scenario });
  const report = {
    generatedAt: new Date().toISOString(), uploadsMode, scenario,
    cachedDependencies: [...cache].map(([url, item]) => ({
      url, path: path.relative(path.join(root, "imagework/dependency-cache"), item.file).split(path.sep).join("/"),
      sha256: createHash("sha256").update(item.bytes).digest("hex"),
    })),
    verificationReport: {
      path: "gov-ca-gov-upload-verification.json",
      sha256: createHash("sha256").update(previousBytes).digest("hex"),
      generatedAt: previous.generatedAt,
      missing: previous.missing,
      inventoryOnly: previous.inventoryOnly,
    },
    limitations: [
      "The browser is offline; intercepted HTTP requests are served only from the local site, uploads, or the pinned cache.",
      "Only selected pages, viewports, and actions were exercised. Runtime behavior can change when dependencies are blocked.",
      "CSS extraction and script signals are heuristic. JavaScript and unvisited interactions require manual review.",
    ],
    stylesheets, runs,
  };
  await writeFile(options["--output"], JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(`Audited ${runs.length} page/viewports; ${stylesheets.unresolved.length} stylesheets unresolved. Report: ${options["--output"]}`);
  if (stylesheets.errors.length || runs.some(run => run.errors.length || run.actions.some(action => action.result === "failed"))) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error); process.exitCode = 1; });
}
