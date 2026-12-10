import { createHash } from "node:crypto";

const expectedHashes = {
  core: "4648e6c72a5cc99371d65663b73b0061be61d85dc217c9a9cad63d0be6620b64",
  manual: "22a3571e85079396a909ddb7036f615ee9c9a3b66e0e7a1455f4ab8571a66f53",
};

export function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

export function cleanSharedScripts(core, manual) {
  if (sha256(core) !== expectedHashes.core || sha256(manual) !== expectedHashes.manual) {
    throw new Error("Captured shared scripts changed; review their tracking code before continuing.");
  }

  const start = core.indexOf(",4945(){");
  const end = core.indexOf(",t={};function a(n)", start);
  if (start < 0 || end < 0 || !core.includes("a(9632),a(4945),")) {
    throw new Error("Could not locate the expected analytics module in the shared script.");
  }
  const cleanCore = (core.slice(0, start) + "}" + core.slice(end))
    .replace("a(9632),a(4945),", "a(9632),")
    .replace(/\n\/\/# sourceMappingURL=.*$/, "");
  const marker = "// Accessibility fixes";
  const manualStart = manual.indexOf(marker);
  if (manualStart < 0 || !manual.slice(0, manualStart).includes("siteimproveanalytics.com")) {
    throw new Error("Could not locate the expected tracking initializer in the manual script.");
  }
  return {
    core: cleanCore,
    manual: manual.slice(manualStart),
  };
}
