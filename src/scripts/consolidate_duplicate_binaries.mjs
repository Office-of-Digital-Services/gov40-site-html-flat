import { createHash } from "node:crypto";
import { lstat, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filesUnder, findDuplicateBinaries, isBinary } from "./find_duplicate_binaries.mjs";
import { createReferenceRewriter } from "./duplicate_binary_references.mjs";
import { applyConsolidation } from "./apply_duplicate_consolidation.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const hash = value => createHash("sha256").update(value).digest("hex");

export function chooseAliases(groups, counts = new Map()) {
  const aliases = new Map(), hashes = new Map();
  for (const group of groups) {
    if (group.paths.some(value => !value.startsWith("wp-content/"))) {
      throw new Error(`Duplicate outside wp-content requires review: ${group.paths.join(", ")}`);
    }
    if (new Set(group.paths.map(value => path.posix.extname(value).toLowerCase())).size !== 1) {
      throw new Error(`Duplicate with different extensions requires review: ${group.paths.join(", ")}`);
    }
    const ordered = [...group.paths].sort((a, b) =>
      (counts.get(b) || 0) - (counts.get(a) || 0) ||
      path.posix.basename(a).length - path.posix.basename(b).length ||
      a.length - b.length || a.localeCompare(b, "en"));
    for (const old of ordered.slice(1)) {
      aliases.set(old, ordered[0]);
      hashes.set(old, group.sha256);
    }
  }
  return { aliases, hashes };
}

export async function planConsolidation(archive, scopes, groups) {
  const rewriter = createReferenceRewriter(archive, groups.flatMap(group => group.paths));
  const counts = new Map(), ambiguous = new Map(), scanned = [], files = [];
  for (const scope of scopes) {
    for (const file of await filesUnder(scope.directory)) {
      if (await isBinary(file.absolute)) continue;
      const bytes = await readFile(file.absolute);
      const text = bytes.toString("utf8");
      const result = rewriter(text, file.relative, new Map(), scope.archive || archive);
      for (const candidate of result.ambiguous) {
        if (!ambiguous.has(candidate)) ambiguous.set(candidate, []);
        if (ambiguous.get(candidate).length < 10) ambiguous.get(candidate).push(`${scope.name}/${file.relative}`);
      }
      for (const candidate of result.references) {
        counts.set(candidate, (counts.get(candidate) || 0) + 1);
      }
      if (result.references.length) {
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch (error) {
          if (error instanceof TypeError) throw new Error(`Non-UTF-8 reference file needs review: ${file.absolute}`);
          throw error;
        }
        scanned.push({ scope, file, beforeSha256: hash(bytes), references: result.references });
      }
    }
  }
  const { aliases, hashes } = chooseAliases(groups, counts);
  for (const record of scanned) {
    if (!record.references.some(ref => aliases.has(ref))) continue;
    const bytes = await readFile(record.file.absolute);
    if (hash(bytes) !== record.beforeSha256) throw new Error(`Reference file changed during scan: ${record.file.absolute}`);
    const result = rewriter(bytes.toString("utf8"), record.file.relative, aliases, record.scope.archive || archive);
    if (result.text !== bytes.toString("utf8")) {
      files.push({ scope: record.scope.name, path: record.file.relative, beforeSha256: record.beforeSha256,
        afterSha256: hash(Buffer.from(result.text)), references: result.references.filter(ref => aliases.has(ref)) });
    }
  }
  return {
    archive,
    aliases: [...aliases].map(([from, to]) => ({
      from, to, sha256: hashes.get(from), blockedBy: ambiguous.get(from) || [],
    })),
    files,
  };
}

async function main(args) {
  if (![2, 3].includes(args.length) || args[0] !== "--archive" ||
      !["gov39", "gov40"].includes(args[1]) || (args.length === 3 && args[2] !== "--apply")) {
    throw new Error("Usage: node src/scripts/consolidate_duplicate_binaries.mjs --archive gov39|gov40 [--apply]");
  }
  const archive = args[1];
  const source = path.resolve(root, `../archive-${archive}/_site`);
  const scopes = [
    { name: "site", directory: source, repository: path.resolve(source, ".."), archive },
    { name: "legacy", directory: path.resolve(root, `../archive-gov-ca-gov-site/archive/${archive}`),
      repository: path.resolve(root, "../archive-gov-ca-gov-site"), archive },
  ];
  if (archive === "gov40") scopes.push({ name: "docs", directory: path.join(root, "docs"), repository: root, archive });
  const other = archive === "gov39" ? "gov40" : "gov39";
  const crossScopes = [
    { name: `${other}-site`, directory: path.resolve(root, `../archive-${other}/_site`), archive: other },
    { name: `${other}-legacy`, directory: path.resolve(root, `../archive-gov-ca-gov-site/archive/${other}`), archive: other },
  ];
  if (other === "gov40") crossScopes.push({ name: "docs", directory: path.join(root, "docs"), archive: other });
  const acquired = [];
  try {
    if (args.includes("--apply")) {
      const pending = path.join(root, ".gov-ca-gov-duplicates-pending.json");
      try {
        await lstat(pending);
        throw new Error(`A previous consolidation needs review: ${pending}`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      for (const name of [".gov-ca-gov-webp.lock", ".gov-ca-gov-assets.lock"]) {
        const lock = path.join(root, name);
        await writeFile(lock, JSON.stringify({ pid: process.pid, archive }) + "\n", { flag: "wx" });
        acquired.push(lock);
      }
    }
    if (args.includes("--apply")) console.error(`Scanning ${archive} duplicates and references.`);
    const duplicateReport = await findDuplicateBinaries(source);
    const plan = await planConsolidation(archive, scopes, duplicateReport.groups);
    if (args.includes("--apply")) {
      const result = plan.aliases.length ?
        await applyConsolidation(root, archive, scopes, plan, { crossScopes }) :
        { aliases: 0, rewrittenFiles: 0, deletedFiles: 0 };
      console.log(JSON.stringify(result, null, 2));
    } else console.log(JSON.stringify(plan, null, 2));
  } finally {
    for (const lock of acquired.reverse()) await unlink(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
