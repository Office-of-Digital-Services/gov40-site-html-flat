import test from "node:test";
import assert from "node:assert/strict";
import { isLocalWpIncludesAsset, rewriteLocalWpIncludes } from "./local_wp_includes_assets.mjs";

test("rewrites localized WordPress assets while preserving queries and fragments", () => {
  const html = [
    "https://www.gov.ca.gov/wp-includes/js/wp-emoji-release.min.js?ver=7.1.5",
    "https://www.gov.ca.gov/wp-includes/js/thickbox/loadingAnimation.gif",
    "https://www.gov.ca.gov/wp-includes/js/wp-emoji-release.min.js.map",
  ].join(" ");
  assert.equal(rewriteLocalWpIncludes(html, "clemency/embed/index.html"), [
    "../../wp-includes/js/wp-emoji-release.min.js?ver=7.1.5",
    "https://www.archive.gov.ca.gov/archive/gov40/wp-includes/js/thickbox/loadingAnimation.gif",
    "https://www.gov.ca.gov/wp-includes/js/wp-emoji-release.min.js.map",
  ].join(" "));
  assert.equal(rewriteLocalWpIncludes(
    "https://www.gov.ca.gov/wp-includes/fonts/dashicons.eot?v=1#iefix",
    "wp-includes/css/dashicons.min.css"), "../fonts/dashicons.eot?v=1#iefix");
  assert.equal(isLocalWpIncludesAsset("https://www.gov.ca.gov/wp-includes/fonts/dashicons.eot?v=1#iefix"), true);
  assert.equal(isLocalWpIncludesAsset("https://other.example/wp-includes/fonts/dashicons.eot"), false);
});
