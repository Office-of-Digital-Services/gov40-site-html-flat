import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { safeFile } from "./verify_uploads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function sourceFiles(directory, prefix = "", directories = []) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    if (entry.name === ".git") throw new Error(`Git metadata inside site needs review: ${directory}`);
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Source symlink needs review: ${relative}`);
    if (entry.isDirectory()) {
      directories.push(relative);
      files.push(...await sourceFiles(path.join(directory, entry.name), relative, directories));
    }
    else if (entry.isFile()) files.push(relative);
    else throw new Error(`Unsupported source entry: ${relative}`);
  }
  return files.sort();
}

export async function syncArchive({
  source = path.resolve(root, "../archive-gov40/_site"),
  destination = path.resolve(root, "../archive-gov-ca-gov-site/archive/gov40"),
  dryRun = false,
} = {}) {
  source = path.resolve(source);
  destination = path.resolve(destination);
  for (const directory of [source, destination]) {
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Not a regular directory: ${directory}`);
  }
  source = await realpath(source);
  destination = await realpath(destination);
  if (source === destination || destination.startsWith(`${source}${path.sep}`) ||
      source.startsWith(`${destination}${path.sep}`)) {
    throw new Error("Source and destination must be separate directories.");
  }
  const sourceDirectories = [], destinationDirectories = [];
  const files = await sourceFiles(source, "", sourceDirectories);
  if (!files.includes("index.html")) throw new Error("Source site has no index.html; nothing copied.");
  const destinationFiles = await sourceFiles(destination, "", destinationDirectories);
  const sourceSet = new Set(files);
  const destinationSet = new Set(destinationFiles);
  const hashes = new Map();
  const changed = [];
  for (const relative of files) {
    const target = await safeFile(destination, relative);
    const expected = sha256(await readFile(path.join(source, relative)));
    hashes.set(relative, expected);
    if (target && sha256(await readFile(target)) !== expected) changed.push(relative);
  }
  const deleted = destinationFiles.filter(file => !sourceSet.has(file));
  const sourceDirectorySet = new Set(sourceDirectories);
  const extraDirectories = destinationDirectories.filter(directory => !sourceDirectorySet.has(directory)).sort();
  const { stdout: repositoryOutput } = await execFileAsync("git", ["-C", destination, "rev-parse", "--show-toplevel"]);
  const repository = repositoryOutput.trim();
  if (destination === repository || repository.startsWith(`${destination}${path.sep}`)) {
    throw new Error("Destination must not contain its Git repository.");
  }
  const affected = [...changed, ...deleted].map(file => path.relative(repository, path.join(destination, file)));
  if (affected.some(file => !file || file.startsWith(`..${path.sep}`) || path.isAbsolute(file))) {
    throw new Error("Destination is outside its Git repository.");
  }
  for (let offset = 0; offset < affected.length; offset += 150) {
    const batch = affected.slice(offset, offset + 150);
    const args = ["--literal-pathspecs", "-C", repository];
    const { stdout: status } = await execFileAsync("git", [...args, "status", "--porcelain", "-z", "--", ...batch],
      { maxBuffer: 16 * 1024 * 1024 });
    if (status) throw new Error("Legacy Archive contains uncommitted changes in files to update or delete.");
    const { stdout: trackedOutput } = await execFileAsync("git", [...args, "ls-files", "-z", "--", ...batch],
      { maxBuffer: 16 * 1024 * 1024 });
    const tracked = new Set(trackedOutput.split("\0").filter(Boolean));
    for (const file of batch) {
      if (!tracked.has(file.split(path.sep).join("/"))) {
        throw new Error(`Legacy Archive file is not tracked by Git: ${file}`);
      }
    }
  }
  if (dryRun) {
    return { source, destination, dryRun: true, updatedFiles: changed,
      newFiles: files.filter(file => !destinationSet.has(file)), deletedFiles: deleted, extraDirectories };
  }
  const { stdout } = await execFileAsync("rsync", [
    "--archive", "--checksum", "--delete", "--exclude=.DS_Store", "--itemize-changes", "--",
    `${source}${path.sep}`, `${destination}${path.sep}`,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const latestFiles = await sourceFiles(source);
  if (latestFiles.length !== files.length || latestFiles.some((file, index) => file !== files[index])) {
    throw new Error("Source site changed during synchronization; rerun after review.");
  }
  const latestDestination = await sourceFiles(destination);
  if (latestDestination.length !== files.length || latestDestination.some((file, index) => file !== files[index])) {
    throw new Error("Legacy Archive files differ after synchronization.");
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
    deletedFiles: deleted.length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== "--dry-run")) {
    console.error("Usage: npm run sync-archive -- [--dry-run]");
    process.exitCode = 1;
  } else {
    syncArchive({ dryRun: process.argv[2] === "--dry-run" }).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
