import { readFile } from "node:fs/promises";
import path from "node:path";

export function createArchivedImageRewriter(images) {
  const targets = new Map();
  for (const image of images) {
    const source = new URL(image.sourceUrl);
    const target = new URL(image.archiveUrl);
    const pathname = source.pathname.replace(/\/{2,}/g, "/");
    if (source.href !== image.sourceUrl || source.protocol !== "https:" || source.hostname !== "www.gov.ca.gov" ||
        source.search || source.hash ||
        !/^\/wp-content\/(?:themes\/CAWeb\/src\/images\/system\/|plugins\/design-system-wordpress\/)/.test(pathname) ||
        !/\.(?:png|svg)$/i.test(pathname) ||
        target.href !== new URL(pathname, "https://www.gov40.archive.gov.ca.gov/").href ||
        !/^[a-f0-9]{64}$/.test(image.sha256) || targets.has(image.sourceUrl)) {
      throw new Error(`Invalid archived image mapping: ${image.sourceUrl}`);
    }
    targets.set(image.sourceUrl, image.archiveUrl);
  }
  if (!targets.size) return text => text;
  const escaped = [...targets.keys()].map(url => url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?:${escaped.join("|")})(?=$|[?#\\s"'<>),;])`, "g");
  return text => text.replace(pattern, url => targets.get(url));
}

export async function loadArchivedImages(root) {
  const table = JSON.parse(await readFile(path.join(root, "gov-ca-gov-data/gov-ca-gov-archived-images.json"), "utf8"));
  if (table.version !== 1 || !Array.isArray(table.images)) throw new Error("Invalid archived image table.");
  createArchivedImageRewriter(table.images);
  return table.images;
}
