import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const textExtensions = new Set([
  ".css", ".csv", ".htm", ".html", ".js", ".json", ".map", ".md", ".mjs",
  ".php", ".shtml", ".svg", ".txt", ".webmanifest", ".xml", ".xsl",
]);
const binaryExtensions = new Set([
  ".avif", ".bmp", ".doc", ".docx", ".eot", ".gif", ".ico", ".jpe", ".jpeg",
  ".jpg", ".mp3", ".mp4", ".otf", ".pdf", ".png", ".ppt", ".pptx", ".ttf",
  ".wav", ".webm", ".webp", ".woff", ".woff2", ".xls", ".xlsx", ".zip",
]);

export async function filesUnder(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const relative = path.posix.join(prefix, entry.name);
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink needs review: ${absolute}`);
    if (entry.isDirectory()) files.push(...await filesUnder(absolute, relative));
    else if (entry.isFile()) files.push({ absolute, relative });
    else throw new Error(`Unsupported filesystem entry: ${absolute}`);
  }
  return files;
}

export async function isBinary(file) {
  const extension = path.extname(file).toLowerCase();
  if (textExtensions.has(extension)) return false;
  const handle = await open(file, "r");
  let bytes;
  try {
    const sample = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
    bytes = sample.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  if (bytes.subarray(0, 42).toString("ascii").startsWith("version https://git-lfs.github.com/spec/")) {
    throw new Error(`Git LFS content is not checked out: ${file}`);
  }
  if (binaryExtensions.has(extension)) return true;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text);
  } catch (error) {
    if (error instanceof TypeError) return true;
    throw error;
  }
}

async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function sameFileState(first, second) {
  return second.isFile() && !second.isSymbolicLink() && first.dev === second.dev &&
    first.ino === second.ino && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

export async function findDuplicateBinaries(site) {
  if (!(await lstat(site)).isDirectory()) throw new Error(`Not a directory: ${site}`);
  const sizes = new Map();
  let binaryFiles = 0;
  for (const file of await filesUnder(site)) {
    if (!await isBinary(file.absolute)) continue;
    const stat = await lstat(file.absolute);
    binaryFiles++;
    if (!sizes.has(stat.size)) sizes.set(stat.size, []);
    sizes.get(stat.size).push({ ...file, stat });
  }
  const hashes = new Map();
  for (const [size, files] of sizes) {
    if (files.length < 2) continue;
    for (const file of files) {
      if (!sameFileState(file.stat, await lstat(file.absolute))) {
        throw new Error(`File changed during scan: ${file.absolute}`);
      }
      const digest = await hashFile(file.absolute);
      if (!sameFileState(file.stat, await lstat(file.absolute))) {
        throw new Error(`File changed during scan: ${file.absolute}`);
      }
      const key = `${size}:${digest}`;
      if (!hashes.has(key)) hashes.set(key, { bytes: size, sha256: digest, paths: [] });
      hashes.get(key).paths.push(file.relative);
    }
  }
  const groups = [...hashes.values()].filter(group => group.paths.length > 1);
  for (const group of groups) group.paths.sort();
  groups.sort((a, b) => a.paths[0].localeCompare(b.paths[0], "en"));
  return {
    site: path.resolve(site),
    binaryFiles,
    duplicateGroups: groups.length,
    duplicateFiles: groups.reduce((sum, group) => sum + group.paths.length - 1, 0),
    duplicateBytes: groups.reduce((sum, group) => sum + group.bytes * (group.paths.length - 1), 0),
    groups,
  };
}

async function main(args) {
  if (args.some(arg => arg !== "--json") || args.length > 1) {
    throw new Error("Usage: npm run duplicates -- [--json]");
  }
  const reports = [];
  for (const name of ["gov39", "gov40"]) {
    reports.push({ archive: name,
      ...await findDuplicateBinaries(path.resolve(root, `../archive-${name}/_site`)) });
  }
  if (args.includes("--json")) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const { archive, binaryFiles, duplicateGroups, duplicateFiles, duplicateBytes, groups } of reports) {
      console.log(`${archive}: ${duplicateGroups} groups, ${duplicateFiles} extra files, ` +
        `${duplicateBytes} duplicate bytes (${binaryFiles} binary files scanned)`);
      for (const group of groups) console.log(`  ${group.sha256} (${group.bytes} bytes)\n    ${group.paths.join("\n    ")}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
