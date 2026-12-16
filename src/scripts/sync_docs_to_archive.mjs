import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { safeFile } from "./verify_uploads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function sourceFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Source symlink needs review: ${relative}`);
    if (entry.isDirectory()) files.push(...await sourceFiles(path.join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
    else throw new Error(`Unsupported source entry: ${relative}`);
  }
  return files.sort();
}

export async function syncDocs({
  source = path.join(root, "docs"),
  destination = path.resolve(root, "../archive-gov-ca-gov-site/archive/gov40"),
} = {}) {
  for (const directory of [source, destination]) {
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Not a regular directory: ${directory}`);
  }
  if (source === destination || destination.startsWith(`${source}${path.sep}`) ||
      source.startsWith(`${destination}${path.sep}`)) {
    throw new Error("Source and destination must be separate directories.");
  }
  const files = await sourceFiles(source);
  if (!files.length) throw new Error("Generated docs are empty; nothing copied.");
  const hashes = new Map();
  for (const relative of files) {
    await safeFile(destination, relative);
    hashes.set(relative, sha256(await readFile(path.join(source, relative))));
  }
  // No --delete: the archive owns destination-only uploads and other files.
  const { stdout } = await execFileAsync("rsync", [
    "--archive", "--checksum", "--itemize-changes", "--",
    `${source}${path.sep}`, `${destination}${path.sep}`,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const latestFiles = await sourceFiles(source);
  if (latestFiles.length !== files.length || latestFiles.some((file, index) => file !== files[index])) {
    throw new Error("Generated docs changed during synchronization; rerun after review.");
  }
  for (const relative of files) {
    const expected = hashes.get(relative);
    if (sha256(await readFile(path.join(source, relative))) !== expected) {
      throw new Error(`Source changed during synchronization: ${relative}`);
    }
    const copied = await safeFile(destination, relative);
    if (!copied || sha256(await readFile(copied)) !== expected) {
      throw new Error(`Archive copy differs: ${relative}`);
    }
  }
  return {
    source, destination, verifiedFiles: files.length,
    updatedFiles: stdout.split(/\r?\n/).filter(line => line.startsWith(">f")).length,
    destinationOnlyFiles: "Retained; no deletion or pruning performed",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) {
    console.error("Usage: npm run sync-archive");
    process.exitCode = 1;
  } else {
    syncDocs().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
