import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { archiveUploadsRoot, safeFile, uploadPath } from "./verify_uploads.mjs";
import { convertImage, imageReferences, rewriteWebpUrls, webpOptions } from "./convert_uploads_webp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const textExtension = /\.(?:html|css|js|mjs|json|svg)$/i;
const validRelativePath = value => typeof value === "string" && !path.isAbsolute(value) &&
  !value.includes("\\") && value.split("/").every(segment => segment && segment !== "." && segment !== "..");

function validateReport(report, year) {
  if (report.version !== 1 || report.year !== year || report.uploadsRoot !== archiveUploadsRoot ||
      JSON.stringify(report.options) !== JSON.stringify(webpOptions) ||
      !["converting", "rewriting", "deleting", "complete"].includes(report.phase) ||
      !Array.isArray(report.images) || !Array.isArray(report.files) || !Array.isArray(report.scannedFiles) ||
      !report.metadata || typeof report.metadata !== "object") {
    throw new Error("Batch report or options differ; review before resuming.");
  }
  for (const image of report.images) {
    if (!validRelativePath(image.path) || !image.path.startsWith(`${year}/`) || !/\.(?:jpe?g|png)$/i.test(image.path)) {
      throw new Error(`Invalid batch image path: ${image.path}`);
    }
  }
  for (const file of [...report.files, ...report.scannedFiles]) {
    if (!["docs", "archive"].includes(file.scope) || !validRelativePath(file.path) || !textExtension.test(file.path)) {
      throw new Error(`Invalid batch reference path: ${file.path}`);
    }
  }
}

async function listFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink needs review: ${file}`);
    if (entry.isDirectory()) files.push(...await listFiles(file));
    else if (entry.isFile()) files.push(file);
    else throw new Error(`Unsupported filesystem entry: ${file}`);
  }

  return files.sort();
}

export async function referenceFiles(site = path.join(root, "docs"), uploads = archiveUploadsRoot) {
  return [
    ...(await listFiles(site)).filter(file => textExtension.test(file))
      .map(file => ({ scope: "docs", path: path.relative(site, file).split(path.sep).join("/") })),
    ...(await listFiles(uploads)).filter(file => /\.(?:css|js|mjs|json|svg)$/i.test(file))
      .map(file => ({ scope: "archive", path: path.relative(uploads, file).split(path.sep).join("/") })),
  ];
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

export function rewriteBatchReferences(text, images, stylesheetUrl) {
  let result = rewriteWebpUrls(text, images);
  if (stylesheetUrl) {
    result = result.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
      (whole, double, single, bare) => {
        const value = (double ?? single ?? bare).trim();
        if (!value || value.startsWith("data:") || value.startsWith("#")) return whole;
        const url = new URL(value, stylesheetUrl).href;
        const rewritten = rewriteWebpUrls(url, images);
        return rewritten === url ? whole : `url("${rewritten.replaceAll('"', "%22")}")`;
      });
  }
  return result;
}

export function remainingOriginalReferences(text, images) {
  if (!images.length) return [];
  const paths = new Map(images.map(image => [image.path.toLowerCase(), image.path]));
  const references = new Set();
  for (const value of imageReferences(text)) {
    const upload = uploadPath(value.replaceAll("&amp;", "&"), "https://www.gov.ca.gov/");
    if (!upload) continue;
    const original = paths.get(upload.path.toLowerCase());
    if (original) references.add(original);
    text = text.replaceAll(value, " ");
  }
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
  const decoded = normalize(text.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent)
    .replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))));
  for (const match of decoded.matchAll(pattern)) {
    for (const original of byName.get(match[0].toLowerCase())) references.add(original);
  }
  return [...references];
}

export async function deleteConvertedOriginal(uploads, image, year) {
  if (!image.path.startsWith(`${year}/`) || !/\.(?:jpe?g|png)$/i.test(image.path) ||
      image.path.split("/").some(segment => !segment || segment === "." || segment === ".." || segment.includes("\\"))) {
    throw new Error(`Unsafe deletion path: ${image.path}`);
  }
  if (!image.backupBlobHash || !(image.webpBytes < image.sourceBytes)) {
    throw new Error(`Original is not backed up or WebP is not smaller: ${image.path}`);
  }
  const target = await safeFile(uploads, `${image.path}.webp`);
  if (!target || hash(await readFile(target)) !== image.webpSha256) {
    throw new Error(`WebP missing or changed: ${image.path}.webp`);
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

async function backupHashes(year) {
  const archive = path.resolve(archiveUploadsRoot, "../../../..");
  const { stdout } = await execFileAsync("git", ["-C", archive, "ls-tree", "-rz", "HEAD", "--",
    `archive/gov40/wp-content/uploads/${year}`], { maxBuffer: 16 * 1024 * 1024 });
  const hashes = new Map();
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const [metadata, file] = entry.split("\t");
    const [mode, type, blob] = metadata.split(" ");
    if (type === "blob" && ["100644", "100755"].includes(mode)) {
      hashes.set(file.replace(/^archive\/gov40\/wp-content\/uploads\//, ""), blob);
    }
  }
  return hashes;
}

export async function runYearBatch(year) {
  if (!/^\d{4}$/.test(year)) throw new Error("--year must be a four-digit upload year.");
  if (!(await lstat(path.join(archiveUploadsRoot, year))).isDirectory()) {
    throw new Error(`Missing archive upload year: ${year}`);
  }
  const reportFile = path.join(root, `gov-ca-gov-webp-${year}.json`);
  const lock = path.join(root, ".gov-ca-gov-webp.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, year }) + "\n", { flag: "wx" });
  let report;
  const save = async () => atomicWrite(reportFile, JSON.stringify(report, null, 2) + "\n");
  try {
    try {
      report = JSON.parse(await readFile(reportFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      report = {
        version: 1, year, startedAt: new Date().toISOString(), uploadsRoot: archiveUploadsRoot,
        options: webpOptions, phase: "converting", status: "running", images: [],
        files: [], scannedFiles: [], metadata: {},
        limitations: [
          "Offline only; remote archive targets are not verified",
          "Original captures stay unchanged; external/runtime dependency coverage is not comprehensive",
          "Originals with unresolved literal filename references are retained",
          "Files absent from or different from the archive's HEAD Git backup are retained",
        ],
      };
      for (const file of await listFiles(path.join(archiveUploadsRoot, year))) {
        if (/\.(?:jpe?g|png)$/i.test(file)) {
          report.images.push({ path: path.relative(archiveUploadsRoot, file).split(path.sep).join("/"), status: "pending" });
        }
      }
    }
    validateReport(report, year);
    report.pid = process.pid;
    report.status = "running";
    delete report.error;
    await save();
    const backups = await backupHashes(year);
    console.log(`${year}: ${report.images.length} originals; phase ${report.phase}; PID ${process.pid}`);
    if (report.phase === "converting") {
      for (const image of report.images) {
        if (image.status !== "pending") continue;
        try {
          const source = await safeFile(archiveUploadsRoot, image.path);
          if (!source) throw new Error(`Missing original: ${image.path}`);
          const bytes = await readFile(source);
          const backup = backups.get(image.path);
          const blob = backup && createHash(backup.length === 64 ? "sha256" : "sha1")
            .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
          if (!backup || blob !== backup) {
            image.status = "not-backed-up";
            console.error(`Keeping original not matching HEAD: ${image.path}`);
          } else {
            const result = await convertImage(source, `${source}.webp`, { onlySmaller: true });
            Object.assign(image, result, { backupBlobHash: backup,
              status: result.skipped ? "not-smaller" : "converted" });
            console.log(`${image.status}: ${image.path} (${result.sourceBytes} -> ${result.webpBytes})`);
          }
        } catch (error) {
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
    const resolveFile = file => path.join(file.scope === "docs" ? path.join(root, "docs") : archiveUploadsRoot, file.path);
    const cssTable = JSON.parse(await readFile(path.join(root, "gov-ca-gov-css-assets.json"), "utf8"));
    const stylesheetUrl = file => !file.path.endsWith(".css") ? undefined :
      file.scope === "docs" ? cssTable.stylesheets.find(item => item.localPath === file.path)?.sourceUrl ||
        new URL(file.path, "https://www.gov.ca.gov/").href :
        new URL(`wp-content/uploads/${file.path}`, "https://www.gov.ca.gov/").href;
    if (report.phase === "rewriting") {
      if (!report.scannedFiles.length) {
        const inputs = await referenceFiles();
        const scannedFiles = [], files = [];
        const manifest = JSON.parse(await readFile(path.join(root, "gov-ca-gov-manifest.json"), "utf8"));
        const records = new Map(manifest.pages.map(page => [page.outputPath, page]));
        for (const input of inputs) {
          const text = await readFile(resolveFile(input), "utf8");
          const rewritten = rewriteBatchReferences(text, images, stylesheetUrl(input));
          scannedFiles.push({ ...input, sha256: hash(text) });
          if (rewritten === text) continue;
          if (input.scope === "docs" && input.path.endsWith(".html") &&
              records.get(`docs/${input.path}`)?.outputSha256 !== hash(text)) {
            throw new Error(`Edited or unrecorded generated page: docs/${input.path}`);
          }
          files.push({ ...input, beforeSha256: hash(text), afterSha256: hash(rewritten), status: "pending" });
        }
        report.scannedFiles = scannedFiles;
        report.files = files;
        await save();
      }
      for (const file of report.files) {
        const target = resolveFile(file);
        const text = await readFile(target, "utf8");
        if (hash(text) !== file.afterSha256) {
          if (hash(text) !== file.beforeSha256) throw new Error(`Reference file changed: ${target}`);
          const rewritten = rewriteBatchReferences(text, images, stylesheetUrl(file));
          if (hash(rewritten) !== file.afterSha256) throw new Error(`Rewrite plan changed: ${target}`);
          await atomicWrite(target, rewritten, file.beforeSha256);
        }
        file.status = "rewritten";
        await save();
      }
      const metadata = async (name, transform) => {
        const file = path.join(root, name);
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
      await metadata("gov-ca-gov-webp.json", text => {
        const table = JSON.parse(text);
        const byPath = new Map((table.images || []).map(image => [image.path, image]));
        for (const image of images) {
          const existing = byPath.get(image.path);
          if (existing && existing.webpSha256 !== image.webpSha256) throw new Error(`WebP mapping conflict: ${image.path}`);
          const { status, backupBlobHash, ...details } = image;
          byPath.set(image.path, details);
        }
        table.images = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        for (const page of table.pages) {
          const file = report.files.find(file => file.scope === "docs" && page.outputPath === `docs/${file.path}`);
          if (file) page.outputSha256 = file.afterSha256;
        }
        table.batchReports = [...new Set([...(table.batchReports || []), path.basename(reportFile)])].sort();
        return JSON.stringify(table, null, 2) + "\n";
      });
      await metadata("gov-ca-gov-manifest.json", text => {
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
      await metadata("gov-ca-gov-css-assets.json", text => {
        const table = JSON.parse(text);
        for (const file of report.files.filter(file => file.scope === "docs" && file.path.endsWith(".css"))) {
          for (const item of table.stylesheets.filter(item => item.localPath === file.path)) {
            if (![file.beforeSha256, file.afterSha256].includes(item.outputSha256)) throw new Error(`CSS provenance changed: ${file.path}`);
            item.outputSha256 = file.afterSha256;
          }
        }
        return JSON.stringify(table, null, 2) + "\n";
      });
      await metadata("gov-ca-gov-external-assets.txt", text =>
        [...new Set(rewriteWebpUrls(text, images).split(/\r?\n/).filter(Boolean))].sort().join("\n") + "\n");
      await metadata("gov-ca-gov-upload-verification.json", text => {
        const verification = JSON.parse(text);
        verification.staleAfterWebpBatch = { year, reportPath: path.basename(reportFile),
          reason: "Upload references and binaries changed; rerun verify_uploads.mjs for a fresh inventory" };
        return JSON.stringify(verification, null, 2) + "\n";
      });
      report.phase = "deleting";
      await save();
    }
    if (report.phase === "deleting") {
      const currentFiles = await referenceFiles();
      const expectedFiles = new Set(report.scannedFiles.map(file => `${file.scope}/${file.path}`));
      if (currentFiles.length !== expectedFiles.size ||
          currentFiles.some(file => !expectedFiles.has(`${file.scope}/${file.path}`))) {
        throw new Error("Reference files were added or removed before deletion; review the batch.");
      }
      const changed = new Map(report.files.map(file => [`${file.scope}/${file.path}`, file.afterSha256]));
      const remaining = new Map();
      for (const file of report.scannedFiles) {
        const text = await readFile(resolveFile(file), "utf8");
        if (hash(text) !== (changed.get(`${file.scope}/${file.path}`) || file.sha256)) {
          throw new Error(`Scanned dependency changed before deletion: ${file.path}`);
        }
        for (const original of remainingOriginalReferences(text, images)) {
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
          await deleteConvertedOriginal(archiveUploadsRoot, image, year);
          image.status = "deleted";
          delete image.remainingReferences;
          console.log(`Deleted verified original: ${image.path}`);
        }
        await save();
      }
      report.phase = "complete";
      await save();
    }
    report.status = report.images.every(image => image.status === "deleted") ? "completed" : "completed-with-exceptions";
    report.finishedAt = new Date().toISOString();
    report.summary = {
      total: report.images.length,
      deleted: report.images.filter(image => image.status === "deleted").length,
      notSmaller: report.images.filter(image => image.status === "not-smaller").length,
      failed: report.images.filter(image => image.status === "failed").length,
      retained: report.images.filter(image => image.status !== "deleted").length,
      referencesUpdated: report.files.length,
      bytesBefore: images.reduce((sum, image) => sum + image.sourceBytes, 0),
      bytesAfter: images.reduce((sum, image) => sum + image.webpBytes, 0),
    };
    await save();
    console.log(JSON.stringify(report.summary, null, 2));
    if (report.summary.failed) process.exitCode = 1;
  } catch (error) {
    if (report) {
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
  if (args.length !== 2 || args[0] !== "--year") {
    console.error("Usage: npm run webp-year -- --year 2019");
    process.exitCode = 1;
  } else {
    runYearBatch(args[1]).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
