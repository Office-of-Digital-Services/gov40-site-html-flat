import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { archiveUploadsRoot, uploadPath, safeFile } from "./verify_uploads.mjs";
import { outputPathForUrl } from "./flatten_gov_transform.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const reportFile = path.join(root, "gov-ca-gov-webp.json");
export const webpOptions = {
  quality: 50,
  effort: 6,
  alphaQuality: 50,
  lossless: false,
  nearLossless: false,
  smartSubsample: false,
  force: true,
};
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// Match URL tokens without reserializing HTML or changing responsive descriptors.
const imageUrls = /(?<![\w/:.-])(?:(?:https?:)?\/\/(?:www\.)?gov\.ca\.gov\/wp-content\/uploads\/|(?:https?:)?\/\/www\.archive\.gov\.ca\.gov\/archive\/gov40\/wp-content\/uploads\/|\/wp-content\/uploads\/)[^\s"'<>()[\]{}\\]+?\.(?:jpe?g|png)(?=[?#\s"'<>()[\]{}\\,;]|$)(?:\?[^\s"'<>()[\]{}\\]*)?(?:#[^\s"'<>()[\]{}\\]*)?/gi;

export function imageReferences(html) {
  return [...new Set(html.match(imageUrls) || [])];
}

export function rewriteWebpUrls(html, images) {
  const converted = new Set(images.map(image => image.path));
  return html.replace(imageUrls, value => {
    const upload = uploadPath(value.replaceAll("&amp;", "&"), "https://www.gov.ca.gov/");
    if (!upload || !converted.has(upload.path)) return value;
    return value.replace(/\.(jpe?g|png)(?=[?#]|$)/i, ".$1.webp");
  });
}

export async function loadWebpReport() {
  try {
    const report = JSON.parse(await readFile(reportFile, "utf8"));
    if (report.version !== 1 || !Array.isArray(report.pages)) {
      throw new Error("Unsupported WebP report.");
    }
    return report;
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, pages: [] };
    throw error;
  }
}

export async function convertImage(source, destination, { onlySmaller = false } = {}) {
  const { default: sharp } = await import("sharp");
  const original = await readFile(source);
  const input = await sharp(original, { animated: true }).metadata();
  if (!["jpeg", "png"].includes(input.format)) {
    throw new Error(`Expected JPEG or PNG: ${source} (${input.format})`);
  }
  const converted = await sharp(original, { animated: true }).autoOrient().webp(webpOptions).toBuffer();
  const output = await sharp(converted, { animated: true }).metadata();
  const inputOpaque = (await sharp(original, { animated: true }).stats()).isOpaque;
  const outputOpaque = (await sharp(converted, { animated: true }).stats()).isOpaque;
  const rotated = input.orientation >= 5;
  if (output.format !== "webp" || output.width !== (rotated ? input.height : input.width) ||
      output.height !== (rotated ? input.width : input.height) || inputOpaque !== outputOpaque ||
      (output.pages || 1) !== (input.pages || 1)) {
    throw new Error(`WebP dimensions, transparency, or frame count changed: ${source}`);
  }
  await sharp(converted, { animated: true }).raw().toBuffer();
  if (hash(await readFile(source)) !== hash(original)) {
    throw new Error(`Source changed during conversion: ${source}`);
  }
  const details = {
    sourceSha256: hash(original),
    webpSha256: hash(converted),
    sourceBytes: original.length,
    webpBytes: converted.length,
    width: output.width,
    height: output.height,
    hasAlpha: output.hasAlpha,
    sourceHasAlpha: input.hasAlpha,
    opaque: outputOpaque,
    frames: output.pages || 1,
  };
  if (onlySmaller && converted.length >= original.length) {
    return { ...details, skipped: "not-smaller" };
  }
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await writeFile(destination, converted, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (hash(await readFile(destination)) !== hash(converted)) {
      throw new Error(`Refusing to overwrite a different WebP: ${destination}`);
    }
  }
  return details;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--page") {
    throw new Error("Usage: npm run webp -- --page https://www.gov.ca.gov/");
  }
  const sourceUrl = args[1];
  const relative = outputPathForUrl(sourceUrl);
  const file = path.join(root, "docs", relative);
  const html = await readFile(file, "utf8");
  const manifestFile = path.join(root, "gov-ca-gov-manifest.json");
  const manifestBytes = await readFile(manifestFile);
  const manifest = JSON.parse(manifestBytes);
  const record = manifest.pages.find(page => page.sourceUrl === sourceUrl);
  if (!record || record.outputSha256 !== hash(html)) {
    throw new Error(`Output differs from recorded hash: docs/${relative}`);
  }
  const report = await loadWebpReport();
  const previous = report.pages.find(page => page.sourceUrl === sourceUrl);
  const paths = [...new Set(imageReferences(html).map(value =>
    uploadPath(value.replaceAll("&amp;", "&"), sourceUrl).path))].sort();
  if (!paths.length) {
    if (!previous || previous.outputSha256 !== hash(html)) {
      throw new Error(`No JPG/PNG upload references found: docs/${relative}`);
    }
    const uploads = archiveUploadsRoot;
    for (const image of previous.images) {
      const target = await safeFile(uploads, `${image.path}.webp`);
      if (!target || hash(await readFile(target)) !== image.webpSha256) {
        throw new Error(`Recorded WebP missing or changed: ${image.path}.webp`);
      }
    }
    console.log(`Already converted; verified ${previous.images.length} local WebP files.`);
    return;
  }
  const uploads = archiveUploadsRoot;
  const sources = [];
  for (const relativePath of paths) {
    const source = await safeFile(uploads, relativePath);
    if (!source) throw new Error(`Missing local upload: ${relativePath}`);
    await safeFile(uploads, `${relativePath}.webp`);
    sources.push({ path: relativePath, source });
  }
  const images = [];
  for (const source of sources) {
    const result = await convertImage(source.source, `${source.source}.webp`);
    images.push({ path: source.path, ...result });
  }
  const rewritten = rewriteWebpUrls(html, images);
  if (imageReferences(rewritten).length) throw new Error("Unconverted upload references remain.");
  if (hash(await readFile(file)) !== hash(html) ||
      hash(await readFile(manifestFile)) !== hash(manifestBytes)) {
    throw new Error("Homepage or manifest changed during conversion.");
  }
  const entry = {
    sourceUrl, outputPath: `docs/${relative}`, inputSha256: hash(html),
    outputSha256: hash(rewritten), options: webpOptions, images,
    verification: "Local decode, oriented dimensions, transparency and frame counts checked; remote targets not verified",
  };
  report.pages = report.pages.filter(page => page.sourceUrl !== sourceUrl);
  report.pages.push(entry);
  await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n");
  await writeFile(file, rewritten);
  const inventoryFile = path.join(root, "gov-ca-gov-external-assets.txt");
  const inventory = (await readFile(inventoryFile, "utf8")).split(/\r?\n/).filter(Boolean);
  const convertedUrls = imageReferences(html).map(value =>
    new URL(rewriteWebpUrls(value, images).replaceAll("&amp;", "&"), sourceUrl).href);
  await writeFile(inventoryFile, [...new Set([...inventory, ...convertedUrls])].sort().join("\n") + "\n");
  record.outputSha256 = hash(rewritten);
  if (!record.transformations.includes("upload-webp-1")) record.transformations.push("upload-webp-1");
  record.webpVerification = entry.verification;
  await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  const before = images.reduce((sum, image) => sum + image.sourceBytes, 0);
  const after = images.reduce((sum, image) => sum + image.webpBytes, 0);
  console.log(`Converted ${images.length} uploads: ${before} -> ${after} bytes (${(100 * (1 - after / before)).toFixed(1)}% smaller).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
