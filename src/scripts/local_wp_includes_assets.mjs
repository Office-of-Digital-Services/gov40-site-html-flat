import path from "node:path";

const source = "https://www.gov.ca.gov/";
const archive = "https://www.archive.gov.ca.gov/archive/gov40/";
const localPaths = [
  "wp-includes/fonts/dashicons.eot",
  "wp-includes/fonts/dashicons.ttf",
  "wp-includes/js/wp-emoji-release.min.js",
];
const archivePaths = [
  "wp-includes/images/w-logo-gray-white-bg.svg",
  "wp-includes/js/mediaelement/mejs-controls.svg",
  "wp-includes/js/thickbox/loadingAnimation.gif",
];
const paths = new Set([...localPaths, ...archivePaths]);
const pattern = new RegExp(
  `https://www\\.gov\\.ca\\.gov/(?:${[...paths].map(value =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[?#\\s"'<>),;])`, "g");

export function rewriteLocalWpIncludes(text, outputPath) {
  return text.replace(pattern, url => {
    const asset = url.slice(source.length);
    if (archivePaths.includes(asset)) return `${archive}${asset}`;
    return path.posix.relative(path.posix.dirname(outputPath), asset);
  });
}

export function isLocalWpIncludesAsset(value) {
  const url = new URL(value);
  return url.origin === "https://www.gov.ca.gov" && paths.has(url.pathname.slice(1));
}
