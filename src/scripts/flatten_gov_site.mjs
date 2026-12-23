import { createServer } from "node:http";
import { readFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { createArchivedImageRewriter, loadArchivedImages } from "./archive_image_assets.mjs";
import { cleanSharedScripts, sha256 } from "./flatten_gov_scripts.mjs";
import { flattenCapture, outputPathForUrl, transformationVersion } from "./flatten_gov_transform.mjs";
import { loadWebpReport, rewriteWebpUrls } from "./convert_uploads_webp.mjs";
import { processDisplayHtml } from "./display_images.mjs";
import { outstandingAssetUrls } from "./verify_uploads.mjs";
import { filterAssetsRewrittenToWebp } from "./process_uploads_webp_year.mjs";
import { isLocalWpIncludesAsset, rewriteLocalWpIncludes } from "./local_wp_includes_assets.mjs";
import { applyDuplicateAliases, loadDuplicateAliases } from "./duplicate_binary_references.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const site = path.resolve(root, "../archive-gov40/_site");
const metadata = path.join(root, "gov-ca-gov-data");
const manifestFile = path.join(metadata, "gov-ca-gov-manifest.json");
const assetFile = path.join(root, "gov-ca-gov-external-assets.txt");
const redirectFile = path.join(metadata, "gov-ca-gov-redirects.json");
const cssAssetFile = path.join(metadata, "gov-ca-gov-css-assets.json");
const scriptAssetFile = path.join(metadata, "gov-ca-gov-script-assets.json");
const tracking = /(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|siteimproveanalytics\.(?:com|io)|doubleclick\.net|analytics\.mailmunch\.co|facebook\.com\/tr(?:[/?]|$))/i;

export function options(args) {
  const parsed = { limit: null, offset: 0, include: [], overwrite: false, crawlHomepage: false, captureOnly: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--limit") parsed.limit = Number(args[++i]);
    else if (args[i] === "--offset") parsed.offset = Number(args[++i]);
    else if (args[i] === "--include") parsed.include.push(args[++i]);
    else if (args[i] === "--overwrite-recorded") parsed.overwrite = true;
    else if (args[i] === "--crawl-homepage") parsed.crawlHomepage = true;
    else if (args[i] === "--capture-only") parsed.captureOnly = true;
    else throw new Error(`Unknown option: ${args[i]}`);
  }
  if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0) {
    throw new Error("--offset must be a non-negative integer.");
  }
  if (parsed.include.some(value => !value)) throw new Error("--include needs a URL.");
  if (parsed.crawlHomepage && (parsed.offset !== 0 || parsed.include.length || parsed.overwrite)) {
    throw new Error("--crawl-homepage cannot be combined with --offset, --include, or --overwrite-recorded.");
  }
  if (parsed.captureOnly && (parsed.crawlHomepage || parsed.offset !== 0 || parsed.include.length || parsed.overwrite)) {
    throw new Error("--capture-only cannot be combined with --crawl-homepage, --offset, --include, or --overwrite-recorded.");
  }
  if (parsed.crawlHomepage && parsed.limit === null) parsed.limit = 10;
  if ((parsed.limit === null && parsed.include.length === 0) ||
      (parsed.limit !== null && (!Number.isSafeInteger(parsed.limit) || parsed.limit < 1))) {
    throw new Error("Specify a positive batch size with --limit or one or more --include URLs.");
  }
  if (parsed.limit === null && parsed.offset !== 0) {
    throw new Error("--offset requires --limit.");
  }
  return parsed;
}

export function selectCaptureBatch(manifest, urls, limit) {
  const records = new Map(manifest.pages.map(record => [record.sourceUrl, record]));
  return urls.filter(url => {
    const record = records.get(url);
    return record?.captureStatus !== "captured" && !record?.error;
  }).slice(0, limit);
}

export async function selectCrawlBatch(manifest, urls, limit, getLinks) {
  const byPath = new Map(urls.map(url => [new URL(url).pathname, url]));
  const homepage = byPath.get("/");
  const records = new Map(manifest.pages.map(record => [record.sourceUrl, record]));
  if (!homepage || records.get(homepage)?.outputStatus !== "generated") {
    throw new Error("A generated homepage and its capture are required for crawling.");
  }
  const queue = [homepage];
  const seen = new Set(queue);
  const selected = [];
  const skipped = [];
  for (let i = 0; i < queue.length && selected.length < limit; i++) {
    const url = queue[i];
    const record = records.get(url);
    const pathname = new URL(url).pathname;
    if (/^\/contest-galleries(?:\/|-)/.test(pathname) || /\/feed\/?$/.test(pathname) ||
        (record?.outputStatus !== "generated" && record?.error && !record.error.startsWith("STOP:"))) {
      skipped.push(url);
      continue;
    }
    if (record?.outputStatus !== "generated") {
      selected.push(url);
      continue;
    }
    for (const linkedPath of await getLinks(record)) {
      const next = byPath.get(linkedPath);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return { selected, skipped };
}

export function assertOutputMayChange(record, existing, overwrite) {
  if (existing) {
    const expected = record.outputSha256 || record.existingOutputSha256;
    if (!overwrite || !expected || sha256(existing) !== expected) {
      throw new Error(`Existing output is unapproved or changed: ${record.outputPath}`);
    }
  } else if (record.outputSha256 || record.existingOutputSha256) {
    throw new Error(`Recorded output is missing: ${record.outputPath}`);
  }
}

async function atomicWrite(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") throw new AggregateError([error, cleanupError], `Could not write ${file} or remove its temporary file.`);
    }
    throw error;
  }
}

async function existingBytes(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function saveManifest(manifest) {
  const generated = manifest.pages.filter(page => page.outputStatus === "generated").length;
  manifest.batchStatus = `${generated} of ${manifest.pages.length} recorded pages generated; review pending`;
  await atomicWrite(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
}

async function prepareSharedScripts(manifest) {
  const sourceDirectory = path.join(root, "gov-ca-gov-captures/assets");
  const core = await readFile(path.join(sourceDirectory, "caweb-core.min.js"), "utf8");
  const manual = await readFile(path.join(sourceDirectory, "gov-manual.js"), "utf8");
  const cleaned = cleanSharedScripts(core, manual);
  const records = [];
  for (const [name, source, output] of [
    ["caweb-core.min.js", core, cleaned.core],
    ["gov-manual.js", manual, cleaned.manual],
  ]) {
    const file = path.join(site, "assets", name);
    const current = await existingBytes(file);
    if (current && sha256(current) !== sha256(output)) {
      throw new Error(`Local shared script changed; refusing to overwrite ${file}`);
    }
    if (!current) await atomicWrite(file, output);
    records.push({
      capturePath: `gov-ca-gov-captures/assets/${name}`,
      captureSha256: sha256(source),
      outputPath: `docs/assets/${name}`,
      outputSha256: sha256(output),
      transformation: "remove-analytics-from-pinned-shared-script-1",
    });
  }
  manifest.sharedScripts = records;
  await saveManifest(manifest);
}

function contentType(file) {
  return ({
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
  })[path.extname(file)] || "application/octet-stream";
}

async function previewServer() {
  const candidate = { pathname: "", html: "" };
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://localhost").pathname;
      if (pathname === candidate.pathname) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(candidate.html);
        return;
      }
      const decoded = decodeURIComponent(pathname);
      const filename = path.resolve(site, "." + decoded, decoded.endsWith("/") ? "index.html" : "");
      if (filename !== site && !filename.startsWith(site + path.sep)) {
        response.writeHead(403).end();
        return;
      }
      const bytes = await existingBytes(filename);
      if (bytes === null) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": contentType(filename) });
      response.end(bytes);
    } catch (error) {
      console.error("Preview server error:", error.message);
      response.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    candidate,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

async function verifyCandidate(browser, preview, sourceUrl, html, pageType) {
  const context = await browser.newContext({ viewport: { width: 800, height: 900 } });
  const page = await context.newPage();
  const trackingRequests = [];
  const trackingInitiators = [];
  const scriptErrors = [];
  const failedResources = [];
  const blockedRequests = [];
  const resources = new Set();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.requestWillBeSent", event => {
    if (tracking.test(event.request.url)) {
      trackingInitiators.push(event.initiator.stack?.callFrames.map(frame => frame.url).filter(Boolean).join(" -> ") ||
        event.initiator.url || event.initiator.type);
    }
  });
  await page.route("**/*", route => {
    const request = route.request();
    if (tracking.test(request.url())) {
      const url = new URL(request.url());
      trackingRequests.push(url.origin + url.pathname);
      return route.abort();
    }
    if (["stylesheet", "script", "image", "font", "media"].includes(request.resourceType()) &&
        new URL(request.url()).hostname === "www.gov.ca.gov") {
      resources.add(request.url());
    }
    return route.continue();
  });
  page.on("pageerror", error => scriptErrors.push(error.message));
  page.on("response", response => {
    const request = response.request();
    if ([403, 429].includes(response.status()) &&
        ["gov.ca.gov", "www.gov.ca.gov"].includes(new URL(response.url()).hostname)) {
      blockedRequests.push(`${response.status()} ${response.url()}`);
    }
    if (response.status() >= 400 && ["script", "stylesheet"].includes(request.resourceType())) {
      failedResources.push(`${response.status()} ${response.url()}`);
    }
  });
  try {
    preview.candidate.pathname = new URL(sourceUrl).pathname;
    preview.candidate.html = html;
    const response = await page.goto(preview.origin + preview.candidate.pathname, {
      waitUntil: "load", timeout: 30000,
    });
    if (response.status() !== 200) throw new Error(`Preview returned HTTP ${response.status()}.`);
    await page.waitForTimeout(1200);
    if (blockedRequests.length) throw new Error(`STOP: Gov.ca.gov blocked requests: ${blockedRequests.join(", ")}`);
    if (pageType === "wordpress-embed") {
      const dialog = page.locator(".wp-embed-share-dialog");
      const open = page.locator(".wp-embed-share-dialog-open");
      await open.click({ timeout: 5000 });
      if (await dialog.evaluate(element => element.classList.contains("hidden"))) {
        throw new Error("Embed sharing dialog did not open.");
      }
      const htmlTab = page.getByRole("tab", { name: "HTML Embed" });
      await htmlTab.click({ timeout: 5000 });
      if (await htmlTab.getAttribute("aria-selected") !== "true") {
        throw new Error("Embed HTML sharing tab did not open.");
      }
      await page.keyboard.press("Escape");
      if (!await dialog.evaluate(element => element.classList.contains("hidden")) ||
          !await open.evaluate(element => document.activeElement === element)) {
        throw new Error("Embed sharing dialog did not close and restore focus.");
      }
    } else {
      if (await page.locator('a[href="#main-content"]').count() !== 1 ||
          await page.locator("#main-content").count() !== 1) {
        throw new Error("The page must have one skip link and one main-content target.");
      }
      const footer = await page.locator("footer").innerText();
      if (/(\d{4})\1/.test(footer)) throw new Error("The footer contains a duplicated year.");
      const button = page.locator("header .nav-toggle");
      const search = page.locator("header #search-box");
      await button.click({ timeout: 5000 });
      await search.click({ timeout: 5000 });
      await page.waitForFunction(() => document.querySelector("header #search-box")?.classList.contains("focus-search-box"));
      await page.locator("header #close_search").click({ timeout: 5000 });
      if (await search.evaluate(element => element.classList.contains("focus-search-box"))) {
        throw new Error("Search did not close.");
      }
      await search.click({ timeout: 5000 });
      await page.keyboard.press("Escape");
      if (await search.evaluate(element => element.classList.contains("focus-search-box"))) {
        throw new Error("Search did not close with Escape.");
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      await search.focus({ timeout: 5000 });
      if (!await search.evaluate(element => element.classList.contains("focus-search-box"))) {
        throw new Error("Desktop search did not open on focus.");
      }
      await page.keyboard.press("Escape");
      if (await search.evaluate(element => element.classList.contains("focus-search-box"))) {
        throw new Error("Desktop search did not close with Escape.");
      }
    }
    if (blockedRequests.length) throw new Error(`STOP: Gov.ca.gov blocked requests: ${blockedRequests.join(", ")}`);
    if (trackingRequests.length) {
      throw new Error(`Tracking requests were attempted: ${trackingRequests.join(", ")}; initiators: ${trackingInitiators.join(", ")}`);
    }
    if (scriptErrors.length) throw new Error(`Page script errors: ${scriptErrors.join("; ")}`);
    if (failedResources.length) throw new Error(`Scripts or stylesheets failed: ${failedResources.join("; ")}`);
    const status = pageType === "wordpress-embed"
      ? "automatic embed sharing and known-tracker checks passed; visual and page-specific review pending"
      : "automatic checks passed; visual and page-specific review pending";
    return { status, resources: [...resources].sort() };
  } catch (error) {
    if (blockedRequests.length) throw new Error(`STOP: Gov.ca.gov blocked requests: ${blockedRequests.join(", ")}`);
    throw error;
  } finally {
    await context.close();
  }
}

async function addAssets(urls, rewriteImages) {
  const current = await readFile(assetFile, "utf8");
  const all = new Set(current.split(/\r?\n/).filter(Boolean));
  for (const url of await outstandingAssetUrls(urls)) {
    const parsed = new URL(url);
    if (["gov.ca.gov", "www.gov.ca.gov"].includes(parsed.hostname) && rewriteImages(url) === url && !tracking.test(url) &&
        !/\/(?:caweb-core\.min|gov-manual|siteimprove)\.js(?:[?#]|$)/i.test(url)) all.add(url);
  }
  await atomicWrite(assetFile, [...all].sort().join("\n") + "\n");
}

async function capture(browser, url, record) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const blockedRequests = [];
  page.on("response", response => {
    if ([403, 429].includes(response.status()) &&
        ["gov.ca.gov", "www.gov.ca.gov"].includes(new URL(response.url()).hostname)) {
      blockedRequests.push(`${response.status()} ${response.url()}`);
    }
  });
  await page.route("**/*", route => tracking.test(route.request().url()) ? route.abort() : route.continue());
  try {
    const response = await page.goto(url, { waitUntil: "load", timeout: 30000 });
    const status = response.status();
    if (status === 403 || status === 429) {
      throw new Error(`STOP: ${url} returned HTTP ${status}.`);
    }
    if (status < 200 || status >= 300) throw new Error(`${url} returned HTTP ${status}.`);
    if (page.url() !== url) throw new Error(`Redirect requires review: ${url} -> ${page.url()}`);
    const type = response.headers()["content-type"] || "";
    if (!type.toLowerCase().includes("text/html")) throw new Error(`Not an HTML page: ${url} (${type}).`);
    await page.waitForTimeout(1000);
    if (blockedRequests.length) throw new Error(`STOP: Gov.ca.gov blocked requests: ${blockedRequests.join(", ")}`);
    const html = await page.content();
    const target = path.join(root, record.capturePath);
    if (await existingBytes(target)) throw new Error(`Capture already exists without matching metadata: ${target}`);
    await atomicWrite(target, html);
    record.finalUrl = page.url();
    record.captureDate = new Date().toISOString();
    record.captureStatus = "captured";
    record.captureSha256 = sha256(html);
    record.title = await page.title();
    return html;
  } catch (error) {
    if (/net::ERR_|Timeout/.test(error.message)) throw new Error(`STOP: capture failed for ${url}: ${error.message}`);
    throw error;
  } finally {
    await context.close();
  }
}

async function main() {
  const config = options(process.argv.slice(2));
  const urls = (await readFile(path.join(root, "gov-ca-gov-links.txt"), "utf8"))
    .split(/\r?\n/).filter(Boolean);
  const allowed = new Set(urls);
  for (const url of config.include) {
    if (!allowed.has(url)) throw new Error(`Included URL is not in the page list: ${url}`);
  }
  const prototype = urls.filter(url => !/^\/(?:20|category\/|tag\/|newsroom\/page\/)/.test(new URL(url).pathname));
  const batch = config.limit === null ? [] : prototype.slice(config.offset, config.offset + config.limit);
  let selected = [...new Set([...batch, ...config.include])];
  const allowedPaths = [...new Set(urls.map(url => new URL(url).pathname))];
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  if (manifest.version !== 1 || !Array.isArray(manifest.pages)) throw new Error("Unsupported pilot manifest.");
  const redirectTable = JSON.parse(await readFile(redirectFile, "utf8"));
  if (redirectTable.version !== 1 || !Array.isArray(redirectTable.linkRedirects)) {
    throw new Error("Unsupported redirect table.");
  }
  const linkRedirects = redirectTable.linkRedirects;
  const cssAssetTable = JSON.parse(await readFile(cssAssetFile, "utf8"));
  if (cssAssetTable.version !== 1 || !Array.isArray(cssAssetTable.stylesheets)) {
    throw new Error("Unsupported CSS asset table.");
  }
  const localStylesheets = cssAssetTable.stylesheets;
  let scriptAssetTable;
  try {
    scriptAssetTable = JSON.parse(await readFile(scriptAssetFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    scriptAssetTable = { version: 1, scripts: [] };
  }
  if (scriptAssetTable.version !== 1 || !Array.isArray(scriptAssetTable.scripts)) {
    throw new Error("Unsupported script asset table.");
  }
  const localScripts = scriptAssetTable.scripts;
  const archivedImages = config.captureOnly ? [] : await loadArchivedImages(root);
  const rewriteImages = createArchivedImageRewriter(archivedImages);
  const webpReport = await loadWebpReport();
  const duplicateAliases = config.captureOnly ? new Map() : await loadDuplicateAliases(root, "gov40");
  if (config.captureOnly) {
    selected = selectCaptureBatch(manifest, urls, config.limit);
  }
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  let preview;
  let failed = false;
  try {
    const transformer = config.captureOnly ? null : await browser.newPage();
    if (config.crawlHomepage) {
      const crawl = await selectCrawlBatch(manifest, urls, config.limit, async record => {
        const captured = await readFile(path.join(root, record.capturePath));
        if (!record.captureSha256 || sha256(captured) !== record.captureSha256) {
          throw new Error(`Capture differs from manifest: ${record.capturePath}`);
        }
        return (await flattenCapture(transformer, captured.toString("utf8"), record.finalUrl || record.sourceUrl,
          allowedPaths, linkRedirects, localStylesheets, localScripts, archivedImages)).linkedPaths;
      });
      selected = crawl.selected;
      if (crawl.skipped.length) console.warn(`Skipped pages requiring review: ${crawl.skipped.join(", ")}`);
    }
    if (!selected.length) throw new Error("No eligible pages selected.");
    console.log(`Selected ${selected.length} page(s):\n${selected.join("\n")}`);
    if (!config.captureOnly) {
      await prepareSharedScripts(manifest);
      preview = await previewServer();
    }
    for (const url of selected) {
      const relative = outputPathForUrl(url);
      let record = manifest.pages.find(page => page.sourceUrl === url);
      if (!record) {
        record = { sourceUrl: url, capturePath: `gov-ca-gov-captures/${relative}`,
          outputPath: `docs/${relative}`, captureStatus: "pending", outputStatus: "pending",
          headerVariant: null, footerVariant: null, transformations: [], verification: "not performed" };
        manifest.pages.push(record);
      }
      const captureDirectory = path.posix.dirname(`gov-ca-gov-captures/${relative}`);
      if (typeof record.capturePath !== "string" ||
          path.posix.dirname(record.capturePath) !== captureDirectory ||
          !record.capturePath.endsWith(".html") || record.capturePath.includes("\\") ||
          record.outputPath !== `docs/${relative}`) {
        throw new Error(`Manifest paths do not match the page URL: ${url}`);
      }
      try {
        if (config.captureOnly) {
          const existingCapture = await existingBytes(path.join(root, record.capturePath));
          if (existingCapture) {
            throw new Error(`Unrecorded or incomplete capture already exists: ${record.capturePath}`);
          }
          if (record.captureSha256) throw new Error(`Recorded capture is missing: ${record.capturePath}`);
          await capture(browser, url, record);
          await saveManifest(manifest);
          console.log(`Captured ${record.capturePath}; output not generated.`);
          continue;
        }
        const outputFile = path.join(site, relative);
        const existing = await existingBytes(outputFile);
        assertOutputMayChange(record, existing, config.overwrite);

        let captured = await existingBytes(path.join(root, record.capturePath));
        if (captured) {
          if (!record.captureSha256 || sha256(captured) !== record.captureSha256) {
            throw new Error(`Capture differs from manifest: ${record.capturePath}`);
          }
          captured = captured.toString("utf8");
        } else {
          captured = await capture(browser, url, record);
          await saveManifest(manifest);
        }
        const result = await flattenCapture(transformer, captured, record.finalUrl || url,
          allowedPaths, linkRedirects, localStylesheets, localScripts, archivedImages);
        const webp = webpReport.pages.find(page => page.sourceUrl === url);
        const webpImages = [...(webpReport.images || []), ...(webp?.images || [])];
        const originalHtml = result.html;
        if (webpImages.length) {
          const legacy = webpImages.filter(image => !image.displayOnly);
          const modern = webpImages.filter(image => image.displayOnly);
          const safeLegacy = processDisplayHtml(result.html, record.finalUrl || url, new Set(legacy.map(image => image.path))).text;
          if (safeLegacy !== rewriteWebpUrls(result.html, legacy)) {
            throw new Error("Legacy WebP mappings affect non-display references; audit and restore them before regenerating this page.");
          }
          result.html = processDisplayHtml(safeLegacy, record.finalUrl || url, new Set(modern.map(image => image.path))).text;
        }
        result.html = rewriteLocalWpIncludes(result.html, relative);
        const beforeAliases = result.html;
        result.html = applyDuplicateAliases(result.html, relative, "gov40", duplicateAliases);
        const verification = await verifyCandidate(browser, preview, url, result.html, result.pageType);
        const latest = await existingBytes(outputFile);
        if ((latest === null) !== (existing === null) ||
            (latest && sha256(latest) !== sha256(existing))) {
          throw new Error(`Output changed during processing: ${record.outputPath}`);
        }
        await atomicWrite(outputFile, result.html);
        record.outputSha256 = sha256(result.html);
        record.outputStatus = "generated";
        record.pageType = result.pageType;
        record.transformations = [transformationVersion];
        if (result.html !== beforeAliases) {
          record.transformations.push("duplicate-binary-consolidation-1");
          record.duplicateVerification = "Recorded duplicate asset mappings reapplied; visual review pending";
        } else delete record.duplicateVerification;
        if (result.archivedImagesApplied) record.transformations.push("archive-shared-images-1");
        if (webp || result.html !== originalHtml) {
          record.transformations.push("upload-webp-1");
          record.webpVerification = "Recorded local WebP mappings reapplied; remote targets not verified";
        }
        record.verification = verification.status;
        record.removedTracking = result.removedTracking;
        if (result.externalDependencies.length) record.externalDependencies = result.externalDependencies;
        else delete record.externalDependencies;
        record.unlistedLinksForReview = result.discoveries;
        delete record.error;
        const remainingAssets = filterAssetsRewrittenToWebp(result.assets, result.html, webpImages);
        await addAssets([...remainingAssets, ...verification.resources].filter(url => !isLocalWpIncludesAsset(url)), rewriteImages);
        await saveManifest(manifest);
        console.log(`Generated ${record.outputPath}; ${result.discoveries.length} unlisted links need review.`);
      } catch (error) {
        failed = true;
        record.error = error.message;
        await saveManifest(manifest);
        console.error(`${url}: ${error.message}`);
        if (error.message.startsWith("STOP:")) break;
      }
    }
  } finally {
    if (preview) await preview.close();
    await browser.close();
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
