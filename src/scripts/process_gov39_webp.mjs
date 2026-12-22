import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectGov39, runYearBatch } from "./process_uploads_webp_year.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flags = args.slice(2);
if (args.length < 2 || args[0] !== "--year" || (!/^\d{4}$/.test(args[1]) && args[1] !== "site-assets") ||
    flags.some(flag => !["--next-batch", "--inspect", "--gallery"].includes(flag)) ||
    new Set(flags).size !== flags.length || (flags.includes("--inspect") && flags.includes("--next-batch")) ||
    (args[1] === "site-assets" && flags.includes("--gallery"))) {
  console.error("Usage: npm run webp-gov39 -- --year 2017|site-assets [--gallery] [--inspect | --next-batch]");
  process.exitCode = 1;
} else {
  const site = path.resolve(root, "../archive-gov-ca-gov-site/archive/gov39");
  const uploads = args[1] === "site-assets" ? site : path.join(site, "wp-content/uploads");
  const galleryLinks = flags.includes("--gallery");
  const operation = flags.includes("--inspect") ? inspectGov39(site, uploads, args[1], { galleryLinks }).then(selection => {
    console.log(JSON.stringify(selection, null, 2));
  }) : runYearBatch(args[1], { profile: "gov39", uploads, galleryLinks, nextBatch: flags.includes("--next-batch") });
  operation.catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
