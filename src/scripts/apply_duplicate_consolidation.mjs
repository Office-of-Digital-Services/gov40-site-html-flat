import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { filesUnder, isBinary } from "./find_duplicate_binaries.mjs";
import { createReferenceRewriter, loadDuplicateAliases } from "./duplicate_binary_references.mjs";
import { safeFile } from "./verify_uploads.mjs";

const execFileAsync = promisify(execFile);
const digest = value => createHash("sha256").update(value).digest("hex");

async function optionalFile(file) {
  try { return await readFile(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function replaceFile(file, before, after) {
  const current = await optionalFile(file);
  if ((current === null) !== (before === null) || (current && digest(current) !== digest(before))) {
    throw new Error(`File changed before writing: ${file}`);
  }
  if (before === null) {
    await writeFile(file, after, { flag: "wx" });
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, after, { flag: "wx", mode: (await lstat(file)).mode & 0o777 });
    if (digest(await readFile(file)) !== digest(before)) throw new Error(`File changed before replacement: ${file}`);
    await rename(temporary, file);
  } finally {
    try { await unlink(temporary); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

async function requireGitBackup(repository, files) {
  const relatives = [...new Set(files.map(file => path.relative(repository, file)))];
  if (!relatives.length) return;
  if (relatives.some(file => !file || file.startsWith(`..${path.sep}`) || path.isAbsolute(file))) {
    throw new Error(`Path outside repository: ${repository}`);
  }
  const args = ["--literal-pathspecs", "-C", repository];
  for (let offset = 0; offset < relatives.length; offset += 150) {
    const batch = relatives.slice(offset, offset + 150);
    const { stdout: status } = await execFileAsync("git", [...args, "status", "--porcelain", "-z", "--", ...batch],
      { maxBuffer: 16 * 1024 * 1024 });
    if (status) throw new Error(`Existing changes in files to be consolidated in ${repository}.`);
    const { stdout } = await execFileAsync("git", [...args, "ls-files", "-z", "--", ...batch],
      { maxBuffer: 16 * 1024 * 1024 });
    const tracked = new Set(stdout.split("\0").filter(Boolean));
    for (const relative of batch) {
      if (!tracked.has(relative.split(path.sep).join("/"))) throw new Error(`File is not tracked by Git: ${relative}`);
    }
  }
}

function updatedMetadata(workRoot, archive, plan, beforeMap, input) {
  const table = beforeMap ? JSON.parse(beforeMap.toString("utf8")) : { version: 1, archives: {} };
  const existing = table.archives[archive] || [];
  const aliases = new Map(existing.map(entry => [entry.from, entry]));
  for (const entry of plan.aliases) {
    const old = aliases.get(entry.from);
    if (old && (old.to !== entry.to || old.sha256 !== entry.sha256)) {
      throw new Error(`Conflicting duplicate mapping: ${entry.from}`);
    }
    aliases.set(entry.from, { from: entry.from, to: entry.to, sha256: entry.sha256 });
  }
  for (const entry of aliases.values()) {
    const seen = new Set([entry.from]);
    while (aliases.has(entry.to)) {
      if (seen.has(entry.to)) throw new Error(`Cyclic duplicate mapping: ${entry.from}`);
      seen.add(entry.to);
      entry.to = aliases.get(entry.to).to;
    }
  }
  table.archives[archive] = [...aliases.values()].sort((a, b) => a.from.localeCompare(b.from, "en"));
  const output = [{ path: path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json"),
    before: beforeMap, after: Buffer.from(JSON.stringify(table, null, 2) + "\n") }];
  const changedDocs = plan.files.filter(file => file.scope === "docs");
  if (archive !== "gov40") return output;
  const files = new Map(changedDocs.map(file => [`docs/${file.path}`, file]));
  const manifest = JSON.parse(input.manifest.toString("utf8"));
  const pages = new Map(manifest.pages.map(page => [page.outputPath, page]));
  for (const [name, file] of files) {
    if (!name.endsWith(".html")) continue;
    const page = pages.get(name);
    if (!page || page.outputSha256 !== file.beforeSha256 || !Array.isArray(page.transformations)) {
      throw new Error(`Generated page differs from its manifest: ${name}`);
    }
    page.outputSha256 = file.afterSha256;
    if (!page.transformations.includes("duplicate-binary-consolidation-1")) {
      page.transformations.push("duplicate-binary-consolidation-1");
    }
    page.duplicateVerification = "Local SHA-256-identical assets checked; visual and page-specific review pending";
  }
  output.push({ path: path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-manifest.json"),
    before: input.manifest, after: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") });
  const webp = JSON.parse(input.webp.toString("utf8"));
  for (const page of webp.pages) {
    const file = files.get(page.outputPath);
    if (file && page.outputSha256 === file.beforeSha256) page.outputSha256 = file.afterSha256;
  }
  output.push({ path: path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-webp.json"),
    before: input.webp, after: Buffer.from(JSON.stringify(webp, null, 2) + "\n") });
  const css = JSON.parse(input.css.toString("utf8"));
  for (const item of css.stylesheets) {
    const file = files.get(`docs/${item.localPath}`);
    if (!file) continue;
    if (item.outputSha256 !== file.beforeSha256) throw new Error(`Stylesheet provenance differs: ${item.localPath}`);
    item.outputSha256 = file.afterSha256;
  }
  output.push({ path: path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-css-assets.json"),
    before: input.css, after: Buffer.from(JSON.stringify(css, null, 2) + "\n") });
  const verification = JSON.parse(input.verification.toString("utf8"));
  verification.staleAfterDuplicateConsolidation = {
    mapping: "gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json",
    reason: "Duplicate assets and their references changed; rerun upload verification.",
  };
  output.push({ path: path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-upload-verification.json"),
    before: input.verification, after: Buffer.from(JSON.stringify(verification, null, 2) + "\n") });
  return output;
}

async function assertNoCrossReferences(archive, scopes, aliases, rewrite) {
  for (const scope of scopes) {
    for (const file of await filesUnder(scope.directory)) {
      if (await isBinary(file.absolute)) continue;
      const result = rewrite(await readFile(file.absolute, "utf8"), file.relative, new Map(), scope.archive);
      if (result.references.some(value => aliases.has(value)) || result.ambiguous.some(value => aliases.has(value))) {
        throw new Error(`Cross-archive duplicate reference needs review: ${scope.name}/${file.relative}`);
      }
    }
  }
}

async function assertNoReferences(archive, scopes, aliases, rewrite) {
  for (const scope of scopes) {
    for (const file of await filesUnder(scope.directory)) {
      if (await isBinary(file.absolute)) continue;
      const result = rewrite(await readFile(file.absolute, "utf8"), file.relative, new Map(), scope.archive || archive);
      if (result.references.some(value => aliases.has(value)) || result.ambiguous.some(value => aliases.has(value))) {
        throw new Error(`Remaining duplicate reference; files were not deleted: ${scope.name}/${file.relative}`);
      }
    }
  }
}

async function deleteVerifiedBinaries(files) {
  for (const file of files) {
    if (digest(await readFile(file.old)) !== file.sha256 || digest(await readFile(file.keep)) !== file.sha256) {
      throw new Error(`Duplicate changed before deletion: ${file.old}`);
    }
    await unlink(file.old);
  }
}

export async function applyConsolidation(workRoot, archive, scopes, plan, { crossScopes = [] } = {}) {
  if (plan.archive !== archive || !Array.isArray(plan.aliases) || !Array.isArray(plan.files) || !plan.aliases.length) {
    throw new Error("Invalid or empty consolidation plan.");
  }
  if (plan.aliases.some(entry => entry.blockedBy.length)) throw new Error("Unresolved references block consolidation.");
  const aliases = new Map(plan.aliases.map(entry => [entry.from, entry.to]));
  if (aliases.size !== plan.aliases.length || [...aliases.values()].some(value => aliases.has(value))) {
    throw new Error("Invalid or chained consolidation plan.");
  }
  const rewrite = createReferenceRewriter(archive, [...aliases.keys(), ...aliases.values()]);
  const byScope = new Map(scopes.map(scope => [scope.name, scope]));
  if (byScope.size !== scopes.length || !byScope.has("site") || !byScope.has("legacy")) {
    throw new Error("Expected distinct site and Legacy Archive scopes.");
  }
  await loadDuplicateAliases(workRoot, archive);
  console.error(`Checking ${archive} cross-archive references and backups.`);
  await assertNoCrossReferences(archive, crossScopes, aliases, rewrite);
  const gitFiles = new Map(), binaryFiles = [];
  const addGit = (scope, file) => {
    if (!gitFiles.has(scope.repository)) gitFiles.set(scope.repository, []);
    gitFiles.get(scope.repository).push(file);
  };
  for (const entry of plan.aliases) {
    if (!/^[a-f0-9]{64}$/.test(entry.sha256) || entry.from === entry.to) throw new Error("Invalid duplicate hash.");
    for (const scope of scopes) {
      const old = await safeFile(scope.directory, entry.from);
      const keep = await safeFile(scope.directory, entry.to);
      if (scope.name === "docs" && !old) continue;
      if (!old || !keep || digest(await readFile(old)) !== entry.sha256 || digest(await readFile(keep)) !== entry.sha256) {
        throw new Error(`Duplicate or keeper missing or changed: ${scope.name}/${entry.from}`);
      }
      addGit(scope, old);
      addGit(scope, keep);
      binaryFiles.push({ old, keep, sha256: entry.sha256 });
    }
  }
  const changes = [];
  for (const file of plan.files) {
    if (typeof file.path !== "string" || path.posix.isAbsolute(file.path) ||
        file.path.split("/").some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part))) {
      throw new Error(`Invalid reference path: ${file.path}`);
    }
    const scope = byScope.get(file.scope);
    if (!scope) throw new Error(`Unknown scope: ${file.scope}`);
    const target = await safeFile(scope.directory, file.path);
    if (!target) throw new Error(`Reference file missing: ${file.scope}/${file.path}`);
    const before = await readFile(target);
    if (digest(before) !== file.beforeSha256) throw new Error(`Reference file changed: ${file.scope}/${file.path}`);
    const result = rewrite(before.toString("utf8"), file.path, aliases, scope.archive || archive);
    const after = Buffer.from(result.text);
    if (digest(after) !== file.afterSha256 || result.ambiguous.some(value => aliases.has(value))) {
      throw new Error(`Reference plan changed or became ambiguous: ${file.scope}/${file.path}`);
    }
    changes.push({ path: target, file, scope });
    addGit(scope, target);
  }
  for (const relative of new Set(plan.files.map(file => file.path))) {
    const copies = [];
    for (const scope of scopes) {
      const file = await safeFile(scope.directory, relative);
      if (file) copies.push({ scope, file, bytes: await readFile(file) });
    }
    if (copies.some(copy => !copy.bytes.equals(copies[0].bytes))) {
      throw new Error(`Archive output copies differ: ${relative}`);
    }
  }
  const mapPath = path.join(workRoot, "gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json");
  const beforeMap = await optionalFile(mapPath);
  const data = {};
  if (archive === "gov40") {
    for (const [name, filename] of Object.entries({
      manifest: "gov-ca-gov-manifest.json", webp: "gov-ca-gov-webp.json",
      css: "gov-ca-gov-css-assets.json", verification: "gov-ca-gov-upload-verification.json",
    })) {
      const file = path.join(workRoot, "gov-ca-gov-data", filename);
      data[name] = await readFile(file);
      if (!gitFiles.has(workRoot)) gitFiles.set(workRoot, []);
      gitFiles.get(workRoot).push(file);
    }
  }
  const metadata = updatedMetadata(workRoot, archive, plan, beforeMap, data);
  for (const [repository, files] of gitFiles) await requireGitBackup(repository, files);
  const checkpoint = path.join(workRoot, ".gov-ca-gov-duplicates-pending.json");
  await writeFile(checkpoint, JSON.stringify({
    version: 1, archive, plan,
    metadata: metadata.map(file => ({ path: path.relative(workRoot, file.path),
      beforeSha256: file.before && digest(file.before), afterSha256: digest(file.after) })),
  }, null, 2) + "\n", { flag: "wx" });
  let finished = false;
  try {
    console.error(`Rewriting ${changes.length} ${archive} text file copies.`);
    for (const change of changes) {
      const before = await readFile(change.path);
      if (digest(before) !== change.file.beforeSha256) throw new Error(`Reference file changed: ${change.path}`);
      const result = rewrite(before.toString("utf8"), change.file.path, aliases, change.scope.archive || archive);
      const after = Buffer.from(result.text);
      if (digest(after) !== change.file.afterSha256 || result.ambiguous.some(value => aliases.has(value))) {
        throw new Error(`Reference plan changed: ${change.path}`);
      }
      await replaceFile(change.path, before, after);
    }
    for (const change of metadata) await replaceFile(change.path, change.before, change.after);
    console.error(`Verifying ${archive} references before deleting duplicates.`);
    await assertNoReferences(archive, scopes, aliases, rewrite);
    await assertNoCrossReferences(archive, crossScopes, aliases, rewrite);
    await deleteVerifiedBinaries(binaryFiles);
    finished = true;
  } catch (error) {
    throw new Error(`Consolidation stopped; review ${checkpoint}: ${error.message}`, { cause: error });
  } finally {
    if (finished) await unlink(checkpoint);
  }
  return { aliases: aliases.size, rewrittenFiles: changes.length, deletedFiles: binaryFiles.length };
}

