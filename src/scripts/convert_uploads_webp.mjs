import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { uploadPath } from "./verify_uploads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const reportFile = path.join(root, "gov-ca-gov-data", "gov-ca-gov-webp.json");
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

export async function convertImage(source, destination, { onlySmaller = false, beforeCreate } = {}) {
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
  try {
    const existing = await readFile(destination);
    if (hash(existing) !== hash(converted)) {
      throw new Error(`Refusing to overwrite a different WebP: ${destination}`);
    }
    return details;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (beforeCreate && !await beforeCreate(details)) {
    return { ...details, skipped: "batch-limit" };
  }
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await writeFile(destination, converted, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (beforeCreate) throw new Error(`WebP appeared during conversion; review batch accounting: ${destination}`);
    if (hash(await readFile(destination)) !== hash(converted)) {
      throw new Error(`Refusing to overwrite a different WebP: ${destination}`);
    }
  }
  return details;
}

async function main() {
  throw new Error("The page WebP pilot is disabled pending display-only safeguards; use the year batch after reviewing existing conversions.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
