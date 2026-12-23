import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { archiveUploadsRoot, cssReferences, safeFile, uploadPath } from "./verify_uploads.mjs";
import { convertImage, imageReferences, webpOptions } from "./convert_uploads_webp.mjs";
import { processDisplayCss, processDisplayHtml } from "./display_images.mjs";
import { applyDuplicateAliases, loadDuplicateAliases } from "./duplicate_binary_references.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const textExtension = /\.(?:html|css|js|mjs|json|svg)$/i;
export const batchByteLimit = 1_000_000_000;
const validRelativePath = value => typeof value === "string" && !path.isAbsolute(value) &&
  !value.includes("\\") && value.split("/").every(segment => segment && segment !== "." && segment !== "..");

function validateReport(report, year, uploadsRoot, directories, allowDifferentRoot = false) {
  if (report.version !== 1 || report.year !== year || typeof report.uploadsRoot !== "string" ||
      (!allowDifferentRoot && report.uploadsRoot !== uploadsRoot) ||
      JSON.stringify(report.options) !== JSON.stringify(webpOptions) ||
      JSON.stringify(report.directories || [year]) !== JSON.stringify(directories) ||
      !["converting", "rewriting", "deleting", "complete"].includes(report.phase) ||
      !Array.isArray(report.images) || !Array.isArray(report.files) || !Array.isArray(report.scannedFiles) ||
      !report.metadata || typeof report.metadata !== "object") {
    throw new Error("Batch report or options differ; review before resuming.");
  }
  for (const image of report.images) {
    if (!validRelativePath(image.path) || !directories.some(directory => image.path.startsWith(`${directory}/`)) ||
        !/\.(?:jpe?g|png)$/i.test(image.path) ||
        (image.webpPath !== undefined && (!validRelativePath(image.webpPath) || !/\.webp$/i.test(image.webpPath)))) {
      throw new Error(`Invalid batch image path: ${image.path}`);
    }
  }
  for (const file of [...report.files, ...report.scannedFiles]) {
    if (!["docs", "archive", "deployment"].includes(file.scope) || !validRelativePath(file.path) || !textExtension.test(file.path)) {
      throw new Error(`Invalid batch reference path: ${file.path}`);
    }
  }
}

async function verifyRelocatedBatch(report, siteRoot, uploadsRoot) {
  for (const image of report.images) {
    if (["writing", "converted", "blocked-references", "deleted", "not-smaller"].includes(image.status) &&
        !image.sourceSha256) {
      throw new Error(`Missing recorded original hash: ${image.path}`);
    }
    if (image.sourceSha256) {
      const source = await safeFile(uploadsRoot, image.path);
      if ((!source && image.status !== "deleted") ||
          (source && hash(await readFile(source)) !== image.sourceSha256)) {
        throw new Error(`Relocated original missing or changed: ${image.path}`);
      }
    }
    if (["writing", "converted", "blocked-references", "deleted"].includes(image.status)) {
      if (!image.webpSha256) throw new Error(`Missing recorded WebP hash: ${image.path}`);
      const webp = await safeFile(uploadsRoot, image.webpPath || `${image.path}.webp`);
      if ((!webp && image.status !== "writing") ||
          (webp && hash(await readFile(webp)) !== image.webpSha256)) {
        throw new Error(`Relocated WebP missing or changed: ${image.path}`);
      }
    }
  }
  if (!report.scannedFiles.length) return;
  const deploymentRoot = path.resolve(uploadsRoot, "../..");
  const current = await referenceFiles(siteRoot, uploadsRoot, deploymentRoot);
  const expected = new Set(report.scannedFiles.map(file => `${file.scope}/${file.path}`));
  if (current.length !== expected.size || current.some(file => !expected.has(`${file.scope}/${file.path}`))) {
    throw new Error("Relocated reference files differ from the checkpoint.");
  }
  const changed = new Map(report.files.map(file => [`${file.scope}/${file.path}`, file]));
  for (const file of report.scannedFiles) {
    const root = file.scope === "docs" ? siteRoot :
      file.scope === "deployment" ? deploymentRoot : uploadsRoot;
    const target = await safeFile(root, file.path);
    if (!target) throw new Error(`Relocated reference file missing: ${file.path}`);
    const update = changed.get(`${file.scope}/${file.path}`) ||
      (file.scope === "deployment" ? changed.get(`docs/${file.path}`) : null) ||
      (file.scope === "archive" ? changed.get(`docs/wp-content/uploads/${file.path}`) : null);
    if (![file.sha256, update?.beforeSha256, update?.afterSha256].includes(hash(await readFile(target)))) {
      throw new Error(`Relocated reference file changed: ${file.path}`);
    }
  }
}

async function listFiles(directory, excludedDirectory = null) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink needs review: ${file}`);
    if (entry.isDirectory() && path.resolve(file) === excludedDirectory) continue;
    if (entry.isDirectory()) files.push(...await listFiles(file, excludedDirectory));
    else if (entry.isFile()) files.push(file);
    else throw new Error(`Unsupported filesystem entry: ${file}`);
  }

  return files.sort();
}

export async function referenceFiles(site = path.resolve(root, "../archive-gov40/_site"), uploads = archiveUploadsRoot, deployment = null) {
  return [
    ...(await listFiles(site)).filter(file => textExtension.test(file))
      .map(file => ({ scope: "docs", path: path.relative(site, file).split(path.sep).join("/") })),
    ...(await listFiles(uploads)).filter(file => /\.(?:css|js|mjs|json|svg)$/i.test(file))
      .map(file => ({ scope: "archive", path: path.relative(uploads, file).split(path.sep).join("/") })),
    ...(deployment ? (await listFiles(deployment, path.resolve(uploads))).filter(file => textExtension.test(file))
      .map(file => ({ scope: "deployment", path: path.relative(deployment, file).split(path.sep).join("/") })) : []),
  ];
}

export async function collectDisplayedImages(site, uploads, cssTable, {
  baseUrl = "https://www.gov.ca.gov/", resolveUpload = uploadPath, galleryLinks = false,
} = {}) {
  const found = new Set(), icons = new Set(), queue = new Set(), manifests = new Set(), unresolved = new Set();
  const siteBase = new URL(baseUrl);
  const siteFile = async parsed => {
    const sameOrigin = parsed.origin === siteBase.origin ||
      (baseUrl === "https://www.gov.ca.gov/" && ["http:", "https:"].includes(parsed.protocol) &&
        ["gov.ca.gov", "www.gov.ca.gov"].includes(parsed.hostname));
    if (!sameOrigin || !parsed.pathname.startsWith(siteBase.pathname)) return null;
    const parts = parsed.pathname.slice(siteBase.pathname.length).split("/").filter(Boolean).map(decodeURIComponent);
    if (!parts.length || parts.some(part => part === "." || part === ".." || /[\\/]/.test(part))) return null;
    return safeFile(site, parts.join("/"));
  };
  for (const file of await listFiles(site)) {
    if (!file.endsWith(".html")) continue;
    const relative = path.relative(site, file).split(path.sep).join("/");
    const url = new URL(relative.replace(/(^|\/)index\.html$/, "$1"), baseUrl).href;
    const result = processDisplayHtml(await readFile(file, "utf8"), url, new Set(), resolveUpload, { galleryLinks });
    for (const item of result.paths) found.add(item);
    for (const item of result.icons) icons.add(item);
    for (const item of result.stylesheets) queue.add(item);
    for (const item of result.manifests) manifests.add(item);
  }
  for (const url of manifests) {
    const parsed = new URL(url);
    const upload = resolveUpload(url, baseUrl);
    let file = upload && await safeFile(uploads, upload.path);
    if (!file) file = await siteFile(parsed);
    if (!file) throw new Error(`Cannot inspect linked web manifest icons offline: ${url}`);
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const visit = value => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (Array.isArray(value.icons)) {
        for (const icon of value.icons) {
          if (typeof icon?.src !== "string") throw new Error(`Invalid icon in web manifest: ${url}`);
          const item = resolveUpload(icon.src, url);
          if (item) icons.add(item.path);
        }
      }
      for (const [key, nested] of Object.entries(value)) if (key !== "icons") visit(nested);
    };
    visit(manifest);
  }
  for (const url of queue) {
    const parsed = new URL(url);
    const upload = resolveUpload(url, baseUrl);
    let file = upload && await safeFile(uploads, upload.path);
    if (!file) {
      parsed.hash = "";
      const mapping = cssTable.stylesheets.find(item => item.sourceUrl === parsed.href);
      if (mapping) file = await safeFile(site, mapping.localPath);
      else file = await siteFile(parsed);
    }
    if (!file) {
      unresolved.add(url);
      continue;
    }
    const text = await readFile(file, "utf8");
    const display = processDisplayCss(text, url, new Set(), resolveUpload);
    for (const item of display.paths) found.add(item);
    for (const ref of cssReferences(text, url)) {
      if (ref.imported) queue.add(ref.url);
    }
  }
  return { paths: [...found].sort(), icons: [...icons].sort(), unresolvedStylesheets: [...unresolved].sort() };
}

async function atomicWrite(file, content, expectedHash) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    if (expectedHash && hash(await readFile(file)) !== expectedHash) {
      throw new Error(`File changed during processing: ${file}`);
    }
    await rename(temporary, file);
  } finally {
    try {
      await unlink(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export function rewriteBatchReferences(text, images, sourceUrl, isCss = false, resolveUpload = uploadPath, { galleryLinks = false } = {}) {
  const paths = new Set(images.map(image => image.path));
  if (!sourceUrl) throw new Error("A source URL is required for display-image rewriting.");
  return isCss ? processDisplayCss(text, sourceUrl, paths, resolveUpload).text :
    processDisplayHtml(text, sourceUrl, paths, resolveUpload, { galleryLinks }).text;
}

export function createOriginalReferenceScanner(images) {
  if (!images.length) return () => [];
  const paths = new Map(images.map(image => [image.path.toLowerCase(), image.path]));
  const normalize = value => value.replace(/[\u202f\u00a0]/g, " ");
  const byName = new Map();
  for (const image of images) {
    const name = normalize(path.posix.basename(image.path)).toLowerCase();
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(image.path);
  }
  const escaped = [...byName.keys()].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\w.-])(?:${escaped.join("|")})(?!\\.webp)`, "gi");
  return text => {
    const references = new Set();
    for (const value of imageReferences(text)) {
      const upload = uploadPath(value.replaceAll("&amp;", "&"), "https://www.gov.ca.gov/");
      if (!upload) continue;
      const original = paths.get(upload.path.toLowerCase());
      if (original) references.add(original);
      text = text.replaceAll(value, " ");
    }
    let ambiguousEncoding = false;
    const decoded = normalize(text.replace(/(?:%[0-9a-f]{2})+/gi, value => {
      try {
        return decodeURIComponent(value);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        ambiguousEncoding = true;
        return Buffer.from(value.replaceAll("%", ""), "hex").toString("utf8");
      }
    })
      .replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))));
    for (const match of decoded.matchAll(pattern)) {
      for (const original of byName.get(match[0].toLowerCase())) references.add(original);
    }
    // Invalid byte sequences may conceal non-ASCII filenames.
    if (ambiguousEncoding) {
      for (const image of images) {
        if (/[^\x00-\x7f]/.test(path.posix.basename(image.path))) references.add(image.path);
      }
    }
    return [...references];
  };
}

export function remainingOriginalReferences(text, images) {
  return createOriginalReferenceScanner(images)(text);
}

export function filterAssetsRewrittenToWebp(urls, html, images) {
  const mapped = new Map(images.filter(image => image.displayOnly).map(image => [image.path, image]));
  const candidates = new Map();
  for (const url of urls) {
    const upload = uploadPath(url, "https://www.gov.ca.gov/");
    const image = upload && mapped.get(upload.path);
    if (!image) continue;
    const webpPath = image.webpPath || `${image.path}.webp`;
    const encoded = webpPath.split("/").map(encodeURIComponent).join("/");
    if (html.includes(webpPath) || html.includes(encoded)) {
      candidates.set(image.path, image);
    }
  }
  const referenced = new Set(remainingOriginalReferences(html, [...candidates.values()]));
  return urls.filter(url => {
    const upload = uploadPath(url, "https://www.gov.ca.gov/");
    return !upload || !candidates.has(upload.path) || referenced.has(upload.path);
  });
}

export async function deleteConvertedOriginal(uploads, image, directories) {
  const allowedDirectories = Array.isArray(directories) ? directories : [directories];
  if (!allowedDirectories.some(directory => image.path.startsWith(`${directory}/`)) ||
      !/\.(?:jpe?g|png)$/i.test(image.path) ||
      image.path.split("/").some(segment => !segment || segment === "." || segment === ".." || segment.includes("\\"))) {
    throw new Error(`Unsafe deletion path: ${image.path}`);
  }
  if (!image.backupBlobHash || !(image.webpBytes < image.sourceBytes)) {
    throw new Error(`Original is not backed up or WebP is not smaller: ${image.path}`);
  }
  const webpPath = image.webpPath || `${image.path}.webp`;
  if (!validRelativePath(webpPath) || !/\.webp$/i.test(webpPath)) {
    throw new Error(`Unsafe WebP path: ${webpPath}`);
  }
  const target = await safeFile(uploads, webpPath);
  if (!target || hash(await readFile(target)) !== image.webpSha256) {
    throw new Error(`WebP missing or changed: ${webpPath}`);
  }
  const source = await safeFile(uploads, image.path);
  if (!source) return;
  const bytes = await readFile(source);
  const blob = createHash(image.backupBlobHash.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (hash(bytes) !== image.sourceSha256 || blob !== image.backupBlobHash) {
    throw new Error(`Original differs from the verified Git backup: ${image.path}`);
  }
  await unlink(source);
}

async function backupHashes(directories, uploads, archive = path.resolve(uploads, "../../../..")) {
  const uploadsPath = path.relative(archive, uploads).split(path.sep).join("/");
  const { stdout } = await execFileAsync("git", ["-C", archive, "ls-tree", "-rz", "HEAD", "--",
    ...directories.map(directory => `${uploadsPath}/${directory}`)], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const hashes = new Map();
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    if (separator < 0) throw new Error("Invalid Git backup entry.");
    const metadata = entry.slice(0, separator), file = entry.slice(separator + 1);
    const [mode, type, blob] = metadata.split(" ");
    if (type === "blob" && ["100644", "100755"].includes(mode)) {
      if (!file.startsWith(`${uploadsPath}/`)) throw new Error(`Unexpected Git backup path: ${file}`);
      hashes.set(file.slice(uploadsPath.length + 1), blob);
    }
  }
  return hashes;
}

export function createGov39UploadResolver(externalImages = new Set(), otherLocalImages = new Set(), siteAssets = false) {
  const site = new URL("https://www.archive.gov.ca.gov/archive/gov39/");
  return (value, base) => {
    let url;
    try { url = new URL(value, base); } catch { return null; }
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const prefix = `${site.pathname}${siteAssets ? "wp-content/themes/" : "wp-content/uploads/"}`;
    if (url.protocol === "https:" && ["archive.gov.ca.gov", "www.archive.gov.ca.gov"].includes(url.hostname) &&
        url.pathname.startsWith(prefix)) {
      const decoded = url.pathname.slice(prefix.length).split("/").map(segment => decodeURIComponent(segment));
      if (decoded.some(segment => !segment || segment === "." || segment === ".." || /[\\/\0]/.test(segment))) {
        throw new Error(`Unsafe or invalid upload URL: ${url.href}`);
      }
      return { path: `${siteAssets ? "wp-content/themes/" : ""}${decoded.join("/")}`, url: url.href };
    }
    if (/\.(?:jpe?g|png)(?:[?#]|$)/i.test(url.href)) {
      if (url.protocol === "https:" && ["archive.gov.ca.gov", "www.archive.gov.ca.gov"].includes(url.hostname) &&
          url.pathname.startsWith(site.pathname)) otherLocalImages.add(url.href);
      else externalImages.add(url.href);
    }
    return null;
  };
}

export async function inspectGov39(site, uploads, year, { galleryLinks = false } = {}) {
  const siteAssets = year === "site-assets";
  if (!/^\d{4}$/.test(year) && !siteAssets) throw new Error("Gov39 inspection requires an upload year or site-assets.");
  const directory = siteAssets ? "wp-content/themes" : year;
  if (!(await lstat(path.join(uploads, directory))).isDirectory()) throw new Error(`Missing archive image directory: ${directory}`);
  const externalImages = new Set(), otherLocalImages = new Set();
  const baseUrl = "https://www.archive.gov.ca.gov/archive/gov39/";
  const selection = await collectDisplayedImages(site, uploads, { stylesheets: [] }, {
    baseUrl, resolveUpload: createGov39UploadResolver(externalImages, otherLocalImages, siteAssets), galleryLinks,
  });
  selection.externalImages = [...externalImages].sort();
  selection.otherLocalImages = [...otherLocalImages].sort();
  selection.missingImages = [];
  for (const imagePath of selection.paths.filter(value => value.startsWith(`${directory}/`))) {
    if (!await safeFile(uploads, imagePath)) selection.missingImages.push(imagePath);
  }
  return selection;
}

export async function runYearBatch(year, {
  nextBatch = false, root: workRoot = root, uploads: uploadsRoot = archiveUploadsRoot,
  site: siteOverride,
  maxBatchBytes = batchByteLimit, backups: backupOverride, directories: directoryOverride,
  rebindUploads = false, profile = "gov40", galleryLinks = false,
} = {}) {
  if (!["gov39", "gov40"].includes(profile)) throw new Error(`Unsupported archive profile: ${profile}`);
  if (galleryLinks && profile !== "gov39") throw new Error("Gallery batches are supported only for Gov39.");
  if (profile === "gov39" && rebindUploads) throw new Error("Gov39 batch relocation requires manual review.");
  const gov39 = profile === "gov39";
  const siteAssets = gov39 && year === "site-assets";
  if (galleryLinks && siteAssets) throw new Error("Gallery batches require an uploads year.");
  const selectionPolicy = galleryLinks ? "display-and-gallery-images-1" : "display-images-1";
  const siteRoot = gov39 ? (siteAssets ? uploadsRoot : path.resolve(uploadsRoot, "../..")) :
    (siteOverride || path.resolve(uploadsRoot, "../.."));
  const baseUrl = gov39 ? "https://www.archive.gov.ca.gov/archive/gov39/" : "https://www.gov.ca.gov/";
  const resolveUpload = gov39 ? createGov39UploadResolver(new Set(), new Set(), siteAssets) : uploadPath;
  const listReferences = async deployment => gov39 ?
    (await referenceFiles(siteRoot, uploadsRoot)).filter(file => file.scope === "docs") :
    referenceFiles(siteRoot, uploadsRoot, deployment);
  const directories = directoryOverride || (siteAssets ? ["wp-content/themes"] :
    year === "slider-assets" ? ["slider", "slider4"] : [year]);
  if ((!/^\d{4}$/.test(year) && !(year === "slider-assets" && !gov39) && !siteAssets) ||
      !directories.length || directories.some(directory =>
        !/^[a-zA-Z0-9_-]+$/.test(directory) && !(siteAssets && directory === "wp-content/themes"))) {
    throw new Error("--year must be a four-digit upload year or a supported asset group.");
  }
  if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 1 || maxBatchBytes > batchByteLimit) {
    throw new Error(`Batch limit must be between 1 and ${batchByteLimit} bytes.`);
  }
  for (const directory of directories) {
    if (!(await lstat(path.join(uploadsRoot, directory))).isDirectory()) {
      throw new Error(`Missing archive upload directory: ${directory}`);
    }
  }
  const metadataDirectory = path.join(workRoot, "gov-ca-gov-data");
  const duplicateAliases = await loadDuplicateAliases(workRoot, profile);
  await mkdir(metadataDirectory, { recursive: true });
  const lock = path.join(workRoot, ".gov-ca-gov-webp.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, year }) + "\n", { flag: "wx" });
  let report;
  let processing = false;
  let reportFile;
  const save = async () => atomicWrite(reportFile, JSON.stringify(report, null, 2) + "\n");
  try {
    const prefix = `gov-ca-gov-webp-${gov39 ? "gov39-" : ""}${galleryLinks ? "gallery-" : ""}${year}`;
    const names = await readdir(metadataDirectory);
    const numbered = names.map(name => new RegExp(`^${prefix}-batch-(\\d{4})\\.json$`).exec(name))
      .filter(Boolean).map(match => Number(match[1]));
    const batchNumber = numbered.length ? Math.max(...numbered) : 1;
    reportFile = path.join(metadataDirectory, batchNumber === 1 ? `${prefix}.json` :
      `${prefix}-batch-${String(batchNumber).padStart(4, "0")}.json`);
    if (nextBatch) {
      const previous = JSON.parse(await readFile(reportFile, "utf8"));
      validateReport(previous, year, uploadsRoot, directories, rebindUploads);
      if ((previous.profile || "gov40") !== profile) throw new Error("Batch archive profile differs.");
      if (previous.selectionPolicy !== selectionPolicy) throw new Error("Batch selection policy differs.");
      if (previous.phase !== "complete" || previous.status !== "paused-at-limit" ||
          !previous.images.some(image => image.status === "pending")) {
        throw new Error("No completed, paused batch with pending images; resume it without --next-batch.");
      }
      const next = batchNumber + 1;
      if (next > 9999) throw new Error("Batch number limit reached.");
      reportFile = path.join(metadataDirectory, `${prefix}-batch-${String(next).padStart(4, "0")}.json`);
      report = {
        version: 1, year, profile, batchNumber: next, startedAt: new Date().toISOString(),
        directories,
        uploadsRoot, options: webpOptions, maxBatchBytes, phase: "converting", status: "running",
        images: previous.images.filter(image => image.status === "pending").map(image => ({ path: image.path, status: "pending" })),
        files: [], scannedFiles: [], metadata: {}, limitations: previous.limitations,
        previousBatch: `gov-ca-gov-data/${path.basename(batchNumber === 1 ? `${prefix}.json` :
          `${prefix}-batch-${String(batchNumber).padStart(4, "0")}.json`)}`,
        selectionPolicy,
      };
      if (previous.uploadsRoot !== uploadsRoot) report.previousUploadsRoot = previous.uploadsRoot;
      await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    }
    try {
      report ??= JSON.parse(await readFile(reportFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      report = {
        version: 1, year, profile, batchNumber: 1, startedAt: new Date().toISOString(), directories, uploadsRoot,
        maxBatchBytes,
        selectionPolicy,
        options: webpOptions, phase: "converting", status: "running", images: [],
        files: [], scannedFiles: [], metadata: {},
        limitations: [
          "Offline only; remote archive targets are not verified",
          "Original captures stay unchanged; external/runtime dependency coverage is not comprehensive",
          "Originals with unresolved literal filename references are retained",
          "Files absent from or different from the archive's HEAD Git backup are retained",
        ],
      };
      for (const directory of directories) {
        for (const file of await listFiles(path.join(uploadsRoot, directory))) {
          if (/\.(?:jpe?g|png)$/i.test(file)) {
            report.images.push({ path: path.relative(uploadsRoot, file).split(path.sep).join("/"), status: "pending" });
          }
        }
      }
    }
    validateReport(report, year, uploadsRoot, directories, rebindUploads);
    if ((report.profile || "gov40") !== profile) throw new Error("Batch archive profile differs.");
    if (report.status === "paused-at-limit") {
      throw new Error("Batch is paused at its size limit. Commit/push as appropriate, then use --next-batch.");
    }
    if (report.phase === "complete") {
      console.log(`Batch already complete: ${reportFile}`);
      return;
    }
    if (report.selectionPolicy !== selectionPolicy) {
      throw new Error("Unfinished batch predates display-image safeguards; review before resuming.");
    }
    if (report.maxBatchBytes === undefined &&
        report.images.some(image => image.status !== "pending")) {
      throw new Error("Unfinished legacy batch has no size accounting; review it before resuming.");
    }
    if (report.maxBatchBytes !== undefined && report.maxBatchBytes !== maxBatchBytes) {
      throw new Error("Batch size limit changed; resume with the original limit.");
    }
    report.maxBatchBytes ??= maxBatchBytes;
    if (report.images.some(image => image.newWebpBytes !== undefined &&
        (!Number.isSafeInteger(image.newWebpBytes) || image.newWebpBytes < 0)) ||
        report.images.reduce((sum, image) => sum + (image.newWebpBytes || 0), 0) > maxBatchBytes) {
      throw new Error("Invalid or over-limit batch byte accounting; review before resuming.");
    }
    if (report.uploadsRoot !== uploadsRoot) {
      await verifyRelocatedBatch(report, siteRoot, uploadsRoot);
      report.uploadsRootHistory = [...(report.uploadsRootHistory || []), report.uploadsRoot];
      report.uploadsRoot = uploadsRoot;
    }
    report.pid = process.pid;
    report.status = "running";
    delete report.error;
    processing = true;
    await save();
    const backups = backupOverride ?? await backupHashes(directories, uploadsRoot,
      siteAssets ? path.resolve(siteRoot, "../..") : undefined);
    console.log(`${year}: ${report.images.length} originals; phase ${report.phase}; PID ${process.pid}`);
    if (report.phase === "converting") {
      if (!report.displaySelection) {
        if (report.images.some(image => image.status === "writing" || image.status === "converted")) {
          throw new Error("Cannot resume converted images without a recorded display-image selection.");
        }
        const css = gov39 ? null : JSON.parse(await readFile(path.join(metadataDirectory, "gov-ca-gov-css-assets.json"), "utf8"));
        report.displaySelection = gov39 ? await inspectGov39(siteRoot, uploadsRoot, year, { galleryLinks }) :
          await collectDisplayedImages(siteRoot, uploadsRoot, css, { baseUrl, resolveUpload });
        const displayed = new Set(report.displaySelection.paths);
        const icons = new Set(report.displaySelection.icons);
        for (const image of report.images) {
          if (image.status !== "pending") continue;
          if (icons.has(image.path) || /(?:^|\/)(?:apple-touch-icon|favicon|site-icon)(?:[.-]|$)/i.test(image.path)) {
            image.status = "protected-icon";
          } else if (!displayed.has(image.path)) image.status = "not-displayed";
        }
        await save();
      }
      for (const image of report.images) {
        if (!["pending", "writing"].includes(image.status)) continue;
        const used = report.images.reduce((sum, item) => sum + (item.newWebpBytes || 0), 0);
        if (image.status === "pending" && used >= maxBatchBytes) {
          report.limitReached = true;
          console.log(`Batch limit reached before ${image.path}; finishing this batch.`);
          break;
        }
        try {
          const source = await safeFile(uploadsRoot, image.path);
          if (!source) throw new Error(`Missing original: ${image.path}`);
          const assetPrefix = siteAssets ? "" : "wp-content/uploads/";
          const originalWebp = `${image.path}.webp`;
          const canonical = duplicateAliases.get(`${assetPrefix}${originalWebp}`);
          if (canonical && !canonical.startsWith(assetPrefix)) {
            throw new Error(`Duplicate WebP keeper is outside the batch root: ${canonical}`);
          }
          const webpPath = canonical ? canonical.slice(assetPrefix.length) : originalWebp;
          if (!validRelativePath(webpPath) || !/\.webp$/i.test(webpPath) ||
              (image.webpPath && image.webpPath !== webpPath)) {
            throw new Error(`Invalid or changed duplicate WebP keeper: ${webpPath}`);
          }
          const existingWebp = await safeFile(uploadsRoot, webpPath);
          if (canonical && !existingWebp) throw new Error(`Duplicate WebP keeper missing: ${canonical}`);
          if (canonical) image.webpPath = webpPath;
          const bytes = await readFile(source);
          const backup = backups.get(image.path);
          const blob = backup && createHash(backup.length === 64 ? "sha256" : "sha1")
            .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
          if (!backup || blob !== backup) {
            image.status = "not-backed-up";
            console.error(`Keeping original not matching HEAD: ${image.path}`);
          } else {
            const result = await convertImage(source, path.join(uploadsRoot, webpPath), {
              onlySmaller: true,
              beforeCreate: async details => {
                if (image.status === "writing") {
                  if (image.webpSha256 !== details.webpSha256 || image.newWebpBytes !== details.webpBytes) {
                    throw new Error(`Reserved WebP differs on resume: ${image.path}`);
                  }
                  return true;
                }
                const used = report.images.reduce((sum, item) => sum + (item.newWebpBytes || 0), 0);
                if (details.webpBytes > batchByteLimit) {
                  throw new Error(`Single WebP exceeds the 1 GB batch limit: ${image.path} (${details.webpBytes} bytes)`);
                }
                if (used + details.webpBytes > maxBatchBytes) return false;
                Object.assign(image, details, { status: "writing", newWebpBytes: details.webpBytes, backupBlobHash: backup });
                await save();
                return true;
              },
            });
            if (result.skipped === "batch-limit") {
              report.limitReached = true;
              console.log(`Batch limit reached before ${image.path}; finishing this batch.`);
              break;
            }
            Object.assign(image, result, { backupBlobHash: backup,
              status: result.skipped ? "not-smaller" : "converted" });
            image.newWebpBytes ??= 0;
            console.log(`${image.status}: ${image.path} (${result.sourceBytes} -> ${result.webpBytes})`);
          }
        } catch (error) {
          if (image.status === "writing") throw error;
          image.status = "failed";
          image.error = error.message;
          console.error(`${image.path}: ${error.message}`);
        }
        await save();
      }
      report.phase = "rewriting";
      await save();
    }
    const images = report.images.filter(image => ["converted", "blocked-references", "deleted"].includes(image.status));
    const deploymentRoot = path.resolve(uploadsRoot, "../..");
    const resolveFile = file => path.join(file.scope === "docs" ? siteRoot :
      file.scope === "deployment" ? deploymentRoot : uploadsRoot, file.path);
    const cssTable = gov39 ? { stylesheets: [] } :
      JSON.parse(await readFile(path.join(metadataDirectory, "gov-ca-gov-css-assets.json"), "utf8"));
    const manifest = gov39 ? { pages: [] } :
      JSON.parse(await readFile(path.join(metadataDirectory, "gov-ca-gov-manifest.json"), "utf8"));
    const records = new Map(manifest.pages.map(page => [page.outputPath, page]));
    const sourceUrl = file => file.scope === "docs" ?
      (file.path.endsWith(".css") ? cssTable.stylesheets.find(item => item.localPath === file.path)?.sourceUrl : null) ||
        new URL(file.path.replace(/(^|\/)index\.html$/, "$1"), baseUrl).href :
      new URL(`wp-content/uploads/${file.path}`, baseUrl).href;
    const rewrite = (text, file) => {
      if (file.scope === "deployment") return text;
      if (!file.path.endsWith(".html") && !file.path.endsWith(".css")) return text;
      if (!gov39 && file.scope === "docs" && file.path.endsWith(".html") &&
          !records.has(`docs/${file.path}`)) return text;
      let output = text;
      if (file.path.endsWith(".html")) output = rewriteBatchReferences(text, images, sourceUrl(file), false, resolveUpload, { galleryLinks });
      if (file.path.endsWith(".css")) output = rewriteBatchReferences(text, images, sourceUrl(file), true, resolveUpload);
      const documentPath = file.scope === "archive" ? `wp-content/uploads/${file.path}` : file.path;
      return applyDuplicateAliases(output, documentPath, profile, duplicateAliases);
    };
    if (report.phase === "rewriting") {
      if (!report.scannedFiles.length) {
        const inputs = await listReferences(deploymentRoot);
        const scannedFiles = [], files = [];
        for (const input of inputs) {
          const text = await readFile(resolveFile(input), "utf8");
          const rewritten = rewrite(text, input);
          scannedFiles.push({ ...input, sha256: hash(text) });
          if (input.scope === "archive") {
            const mirror = files.find(file => file.scope === "docs" && file.path === `wp-content/uploads/${input.path}`);
            if (mirror) {
              if (hash(text) !== mirror.beforeSha256) {
                throw new Error(`Archive copy differs from docs/${mirror.path}; review before resuming.`);
              }
              continue;
            }
          }
          if (rewritten === text) continue;
          if (!gov39 && input.scope === "docs" && input.path.endsWith(".html") &&
              records.get(`docs/${input.path}`)?.outputSha256 !== hash(text)) {
            throw new Error(`Edited or unrecorded generated page: docs/${input.path}`);
          }
          files.push({ ...input, beforeSha256: hash(text), afterSha256: hash(rewritten), status: "pending" });
        }
        const deployed = new Map(scannedFiles.filter(file => file.scope === "deployment" || file.scope === "archive")
          .map(file => [file.scope === "archive" ? `wp-content/uploads/${file.path}` : file.path, file.sha256]));
        for (const file of files.filter(file => !gov39 && file.scope === "docs")) {
          if (deployed.get(file.path) !== file.beforeSha256) {
            throw new Error(`Archive copy missing or differs from docs/${file.path}; review and synchronize it before resuming.`);
          }
        }
        report.scannedFiles = scannedFiles;
        report.files = files;
        report.deploymentScanVersion = 1;
        await save();
      }
      if (report.deploymentScanVersion !== 1) {
        throw new Error("Unfinished batch predates archive-copy safeguards; review before resuming.");
      }
      for (const file of report.files.filter(file => !gov39 && file.scope === "docs")) {
        const archive = await safeFile(deploymentRoot, file.path);
        if (!archive || ![file.beforeSha256, file.afterSha256].includes(hash(await readFile(archive)))) {
          throw new Error(`Archive copy missing or changed: ${file.path}`);
        }
      }
      for (const file of report.files) {
        const target = resolveFile(file);
        const text = await readFile(target, "utf8");
        if (![file.beforeSha256, file.afterSha256].includes(hash(text))) {
          throw new Error(`Reference file changed: ${target}`);
        }
        const rewritten = hash(text) === file.afterSha256 ? text : rewrite(text, file);
        if (hash(rewritten) !== file.afterSha256) throw new Error(`Rewrite plan changed: ${target}`);
        if (!gov39 && file.scope === "docs" && path.resolve(siteRoot) !== path.resolve(deploymentRoot)) {
          const archive = await safeFile(deploymentRoot, file.path);
          if (!archive) throw new Error(`Archive copy missing: ${file.path}`);
          const archiveHash = hash(await readFile(archive));
          if (archiveHash === file.beforeSha256) await atomicWrite(archive, rewritten, file.beforeSha256);
          else if (archiveHash !== file.afterSha256) throw new Error(`Archive copy changed: ${file.path}`);
        }
        if (hash(text) === file.beforeSha256) await atomicWrite(target, rewritten, file.beforeSha256);
        file.status = "rewritten";
        await save();
      }
      const metadata = async (name, transform) => {
        const file = path.join(name.endsWith(".json") ? metadataDirectory : workRoot, name);
        const bytes = await readFile(file);
        const state = report.metadata[name];
        if (state && hash(bytes) === state.afterSha256) return;
        if (state && hash(bytes) !== state.beforeSha256) throw new Error(`Metadata changed: ${name}`);
        const content = transform(bytes.toString("utf8"));
        if (state && hash(content) !== state.afterSha256) throw new Error(`Metadata plan changed: ${name}`);
        report.metadata[name] = { beforeSha256: hash(bytes), afterSha256: hash(content) };
        await save();
        await atomicWrite(file, content, hash(bytes));
      };
      if (!gov39) await metadata("gov-ca-gov-webp.json", text => {
        const table = JSON.parse(text);
        const byPath = new Map((table.images || []).map(image => [image.path, image]));
        for (const image of images) {
          const existing = byPath.get(image.path);
          if (existing && existing.webpSha256 !== image.webpSha256) throw new Error(`WebP mapping conflict: ${image.path}`);
          const { status, backupBlobHash, ...details } = image;
          byPath.set(image.path, { ...details, displayOnly: true });
        }
        table.images = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        for (const page of table.pages) {
          const file = report.files.find(file => file.scope === "docs" && page.outputPath === `docs/${file.path}`);
          if (file) page.outputSha256 = file.afterSha256;
        }
        const existingReports = (table.batchReports || []).map(item =>
          item.includes("/") ? item : `gov-ca-gov-data/${item}`);
        const currentReport = path.relative(workRoot, reportFile).split(path.sep).join("/");
        table.batchReports = [...new Set([...existingReports, currentReport])].sort();
        return JSON.stringify(table, null, 2) + "\n";
      });
      if (!gov39) await metadata("gov-ca-gov-manifest.json", text => {
        const manifest = JSON.parse(text);
        for (const file of report.files.filter(file => file.scope === "docs" && file.path.endsWith(".html"))) {
          const page = manifest.pages.find(page => page.outputPath === `docs/${file.path}`);
          if (!page || ![file.beforeSha256, file.afterSha256].includes(page.outputSha256)) {
            throw new Error(`Manifest page changed: ${file.path}`);
          }
          page.outputSha256 = file.afterSha256;
          if (!page.transformations.includes("upload-webp-1")) page.transformations.push("upload-webp-1");
          page.webpVerification = `Offline ${year} batch: local decode and smaller sizes checked; remote targets not verified`;
        }
        return JSON.stringify(manifest, null, 2) + "\n";
      });
      if (!gov39) await metadata("gov-ca-gov-css-assets.json", text => {
        const table = JSON.parse(text);
        for (const file of report.files.filter(file => file.scope === "docs" && file.path.endsWith(".css"))) {
          for (const item of table.stylesheets.filter(item => item.localPath === file.path)) {
            if (![file.beforeSha256, file.afterSha256].includes(item.outputSha256)) throw new Error(`CSS provenance changed: ${file.path}`);
            item.outputSha256 = file.afterSha256;
          }
        }
        return JSON.stringify(table, null, 2) + "\n";
      });
      if (!gov39) await metadata("gov-ca-gov-upload-verification.json", text => {
        const verification = JSON.parse(text);
        verification.staleAfterWebpBatch = { year,
          reportPath: path.relative(workRoot, reportFile).split(path.sep).join("/"),
          reason: "Upload references and binaries changed; rerun verify_uploads.mjs for a fresh inventory" };
        return JSON.stringify(verification, null, 2) + "\n";
      });
      report.phase = "deleting";
      await save();
    }
    if (report.phase === "deleting") {
      if (report.deploymentScanVersion !== 1) {
        throw new Error("Unfinished batch predates archive-copy safeguards; review before resuming.");
      }
      const currentFiles = await listReferences(deploymentRoot);
      const expectedFiles = new Set(report.scannedFiles.map(file => `${file.scope}/${file.path}`));
      if (currentFiles.length !== expectedFiles.size ||
          currentFiles.some(file => !expectedFiles.has(`${file.scope}/${file.path}`))) {
        throw new Error("Reference files were added or removed before deletion; review the batch.");
      }
      const changed = new Map(report.files.map(file => [`${file.scope}/${file.path}`, file.afterSha256]));
      const remaining = new Map();
      const scanReferences = createOriginalReferenceScanner(images);
      for (const file of report.scannedFiles) {
        const text = await readFile(resolveFile(file), "utf8");
        const expected = changed.get(`${file.scope}/${file.path}`) ||
          (file.scope === "deployment" ? changed.get(`docs/${file.path}`) : null) ||
          (file.scope === "archive" ? changed.get(`docs/wp-content/uploads/${file.path}`) : null) ||
          file.sha256;
        if (hash(text) !== expected) {
          throw new Error(`Scanned dependency changed before deletion: ${file.path}`);
        }
        for (const original of scanReferences(text)) {
          if (!remaining.has(original)) remaining.set(original, []);
          remaining.get(original).push(`${file.scope}/${file.path}`);
        }
      }
      for (const image of images) {
        if (remaining.has(image.path)) {
          image.status = "blocked-references";
          image.remainingReferences = remaining.get(image.path);
          console.error(`Keeping original with unresolved references: ${image.path}`);
        } else {
          if (backups.get(image.path) !== image.backupBlobHash) throw new Error(`Git backup changed: ${image.path}`);
          await deleteConvertedOriginal(uploadsRoot, image, directories);
          image.status = "deleted";
          delete image.remainingReferences;
          console.log(`Deleted verified original: ${image.path}`);
        }
        await save();
      }
      report.phase = "complete";
      await save();
    }
    report.status = report.images.some(image => image.status === "pending") ? "paused-at-limit" :
      report.images.every(image => image.status === "deleted") ? "completed" : "completed-with-exceptions";
    report.finishedAt = new Date().toISOString();
    report.summary = {
      total: report.images.length,
      deleted: report.images.filter(image => image.status === "deleted").length,
      notSmaller: report.images.filter(image => image.status === "not-smaller").length,
      notDisplayed: report.images.filter(image => image.status === "not-displayed").length,
      protectedIcons: report.images.filter(image => image.status === "protected-icon").length,
      failed: report.images.filter(image => image.status === "failed").length,
      retained: report.images.filter(image => image.status !== "deleted").length,
      referencesUpdated: report.files.length,
      bytesBefore: images.reduce((sum, image) => sum + image.sourceBytes, 0),
      bytesAfter: images.reduce((sum, image) => sum + image.webpBytes, 0),
      newWebpBytes: report.images.reduce((sum, image) => sum + (image.newWebpBytes || 0), 0),
      pending: report.images.filter(image => image.status === "pending").length,
      maxBatchBytes,
    };
    await save();
    console.log(JSON.stringify(report.summary, null, 2));
    if (report.summary.failed) process.exitCode = 1;
  } catch (error) {
    if (report && processing) {
      report.status = "failed";
      report.error = error.message;
      await save();
    }
    throw error;
  } finally {
    await unlink(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flags = args.slice(2);
  if (args.length < 2 || args[0] !== "--year" ||
      flags.some(flag => !["--next-batch", "--rebind-uploads"].includes(flag)) ||
      new Set(flags).size !== flags.length) {
    console.error("Usage: npm run webp-year -- --year 2019|slider-assets [--next-batch] [--rebind-uploads]");
    process.exitCode = 1;
  } else {
    runYearBatch(args[1], { nextBatch: flags.includes("--next-batch"), rebindUploads: flags.includes("--rebind-uploads") }).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
