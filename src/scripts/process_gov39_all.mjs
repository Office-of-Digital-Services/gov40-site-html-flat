import { spawn } from "node:child_process";
import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function latestReport(workRoot, year, galleryLinks) {
  const directory = path.join(workRoot, "gov-ca-gov-data");
  const prefix = `gov-ca-gov-webp-gov39-${galleryLinks ? "gallery-" : ""}${year}`;
  const names = await readdir(directory);
  const numbered = names.map(name => new RegExp(`^${prefix}-batch-(\\d{4})\\.json$`).exec(name))
    .filter(Boolean).map(match => Number(match[1]));
  const number = numbered.length ? Math.max(...numbered) : 1;
  const file = path.join(directory, number === 1 ? `${prefix}.json` :
    `${prefix}-batch-${String(number).padStart(4, "0")}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && number === 1) return null;
    throw error;
  }
}

function runChild(year, nextBatch, galleryLinks) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(root, "src/scripts/process_gov39_webp.mjs"),
      "--year", year, ...(nextBatch ? ["--next-batch"] : []), ...(galleryLinks ? ["--gallery"] : []),
    ], { cwd: root, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Gov39 ${year} batch failed (${signal ? `signal ${signal}` : `exit ${code}`}).`));
    });
  });
}

export async function runAllGov39Years({
  workRoot = root,
  uploads = path.resolve(root, "../archive-gov-ca-gov-site/archive/gov39/wp-content/uploads"),
  runBatch = runChild, galleryLinks = false,
} = {}) {
  const lock = path.join(workRoot, ".gov-ca-gov-webp-gov39-all.lock");
  await writeFile(lock, `${JSON.stringify({ pid: process.pid })}\n`, { flag: "wx" });
  try {
    const entries = await readdir(uploads, { withFileTypes: true });
    const yearEntries = entries.filter(entry => /^\d{4}$/.test(entry.name));
    if (yearEntries.some(entry => !entry.isDirectory())) throw new Error("A Gov39 year is not a regular directory.");
    const years = yearEntries.map(entry => entry.name).sort();
    if (!years.length) throw new Error("No Gov39 upload year directories found.");
    for (const year of years) {
      for (;;) {
        const report = await latestReport(workRoot, year, galleryLinks);
        if (report && (report.profile !== "gov39" || report.year !== year ||
            typeof report.phase !== "string" || typeof report.status !== "string")) {
          throw new Error(`Invalid Gov39 ${year} checkpoint; review before continuing.`);
        }
        if (report?.phase === "complete") {
          if (!Number.isSafeInteger(report.summary?.failed) || report.summary.failed < 0) {
            throw new Error(`Gov39 ${year} has no valid failure summary; review its report.`);
          }
          if (report.summary?.failed) throw new Error(`Gov39 ${year} has failed images; review its report.`);
          if (["completed", "completed-with-exceptions"].includes(report.status)) {
            console.log(`Gov39 ${year}: complete.`);
            break;
          }
          if (report.status !== "paused-at-limit") {
            throw new Error(`Gov39 ${year} has an incomplete final checkpoint; review its report.`);
          }
        }
        console.log(`Gov39 ${year}: ${report?.status === "paused-at-limit" ? "continuing next batch" : "starting or resuming"}.`);
        await runBatch(year, report?.status === "paused-at-limit", galleryLinks);
        const updated = await latestReport(workRoot, year, galleryLinks);
        if (!updated || (updated.phase !== "complete" && updated.status !== "failed")) {
          throw new Error(`Gov39 ${year} did not finish its batch; review its report.`);
        }
        if (JSON.stringify(updated) === JSON.stringify(report)) {
          throw new Error(`Gov39 ${year} made no checkpoint progress; review its report.`);
        }
        if (updated.status === "failed" || updated.summary?.failed) {
          throw new Error(`Gov39 ${year} reported failures; review its report.`);
        }
      }
    }
    console.log(`Finished Gov39 upload years: ${years.join(", ")}.`);
    return years;
  } finally {
    await unlink(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== "--gallery")) {
    console.error("Usage: npm run webp-gov39-all -- [--gallery]");
    process.exitCode = 1;
  } else {
    runAllGov39Years({ galleryLinks: process.argv[2] === "--gallery" }).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
