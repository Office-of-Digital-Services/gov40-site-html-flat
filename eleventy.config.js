import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { cleanSharedScripts } from "./src/scripts/flatten_gov_scripts.mjs";
import { flattenCapture } from "./src/scripts/flatten_gov_transform.mjs";

async function localImagePaths(directory = "src/images") {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) return localImagePaths(filename);
      if (!entry.isFile()) return [];
      return [
        `/images/${path.relative("src/images", filename).split(path.sep).join("/")}`,
      ];
    }),
  );
  return paths.flat();
}

export default async function (eleventyConfig) {
  const manifest = JSON.parse(
    await readFile("gov-ca-gov-manifest.json", "utf8"),
  );
  const pages = new Map(
    manifest.pages
      .filter(
        (record) => record.outputStatus === "generated" && record.capturePath,
      )
      .map((record) => [
        path.resolve(record.editedCapturePath || record.capturePath),
        record,
      ]),
  );
  for (const record of manifest.pages) {
    if (record.capturePath && record.outputStatus !== "generated") {
      eleventyConfig.ignores.add(record.capturePath);
    }
  }
  if (process.env.ELEVENTY_RUN_MODE === "serve") {
    for (let year = 2019; year <= 2025; year++) {
      eleventyConfig.ignores.add(`gov-ca-gov-captures/${year}/**`);
    }
  }
  eleventyConfig.ignores.add("**/*.test.*");
  eleventyConfig.ignores.add("**/*.spec.*");
  eleventyConfig.ignores.add("gov-ca-gov-captures/**/original-rendered.html");
  eleventyConfig.addPassthroughCopy({ "src/images": "images" });
  eleventyConfig.addWatchTarget("src/includes/");

  let browser;
  let page;
  let allowedPaths;
  let localAssets;
  let sharedParts;
  let renderQueue;
  let buildFailure;
  eleventyConfig.on("eleventy.before", async ({ directories }) => {
    renderQueue = Promise.resolve();
    buildFailure = undefined;
    localAssets = await localImagePaths();
    const [header, footer] = await Promise.all([
      readFile("src/includes/header.html", "utf8"),
      readFile("src/includes/footer.html", "utf8"),
    ]);
    sharedParts = { header, footer };
    const links = await readFile("gov-ca-gov-links.txt", "utf8");
    allowedPaths = links
      .split(/\r?\n/)
      .filter(Boolean)
      .map((url) => new URL(url).pathname);
    const core = await readFile(
      "gov-ca-gov-captures/assets/caweb-core.min.js",
      "utf8",
    );
    const manual = await readFile(
      "gov-ca-gov-captures/assets/gov-manual.js",
      "utf8",
    );
    const cleaned = cleanSharedScripts(core, manual);
    const assetsDirectory = path.join(directories.output, "assets");
    await mkdir(assetsDirectory, { recursive: true });
    await Promise.all([
      writeFile(path.join(assetsDirectory, "caweb-core.min.js"), cleaned.core),
      writeFile(path.join(assetsDirectory, "gov-manual.js"), cleaned.manual),
    ]);
    browser = await chromium.launch({
      channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge",
      headless: true,
    });
    page = await browser.newPage();
  });
  eleventyConfig.addTransform("flatten-capture", async function (content) {
    const inputPath = this.page.inputPath;
    const homepagePath = path.resolve("gov-ca-gov-captures/index.html");
    if (
      path.resolve(inputPath) === homepagePath &&
      pages.get(homepagePath)?.sourceUrl === "https://www.gov.ca.gov/"
    ) {
      return content;
    }
    const result = renderQueue.then(async () => {
      if (buildFailure) throw buildFailure;
      try {
        const record = pages.get(path.resolve(inputPath));
        if (!record)
          throw new Error(
            `Capture is not approved in the manifest: ${inputPath}`,
          );
        return (
          await flattenCapture(
            page,
            content,
            record.sourceUrl,
            allowedPaths,
            localAssets,
            sharedParts,
          )
        ).html;
      } catch (error) {
        buildFailure = new Error(
          `Failed to transform ${inputPath}: ${error.message}`,
          { cause: error },
        );
        await browser?.close();
        throw buildFailure;
      }
    });
    renderQueue = result.catch(() => {});
    return result;
  });
  eleventyConfig.on("eleventy.after", async () => {
    await browser?.close();
  });

  return {
    dir: {
      input: "gov-ca-gov-captures",
      includes: "../src/includes",
      output: "docs",
    },
    templateFormats: ["html"],
    htmlTemplateEngine: false,
  };
}
