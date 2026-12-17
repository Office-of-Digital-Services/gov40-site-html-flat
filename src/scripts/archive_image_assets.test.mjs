import test from "node:test";
import assert from "node:assert/strict";
import { createArchivedImageRewriter } from "./archive_image_assets.mjs";

const sourceUrl = "https://www.gov.ca.gov/wp-content/plugins/design-system-wordpress//build/fonts/share-facebook.svg";
const archiveUrl = "https://www.archive.gov.ca.gov/archive/gov40/wp-content/plugins/design-system-wordpress/build/fonts/share-facebook.svg";
const image = { sourceUrl, archiveUrl, sha256: "a".repeat(64) };

test("rewrites only recorded image paths and preserves suffixes", () => {
  const rewrite = createArchivedImageRewriter([image]);
  assert.equal(rewrite(`<img src="${sourceUrl}?v=1#top"><a href="${sourceUrl}.bak">`),
    `<img src="${archiveUrl}?v=1#top"><a href="${sourceUrl}.bak">`);
  assert.equal(rewrite("https://www.gov.ca.gov/wp-content/plugins/design-system-wordpress/other.svg"),
    "https://www.gov.ca.gov/wp-content/plugins/design-system-wordpress/other.svg");
});

test("rejects unsafe and conflicting image mappings", () => {
  assert.throws(() => createArchivedImageRewriter([{ ...image, archiveUrl: "https://example.com/image.svg" }]), /Invalid/);
  assert.throws(() => createArchivedImageRewriter([image, image]), /Invalid/);
  assert.throws(() => createArchivedImageRewriter([{ ...image, sha256: "bad" }]), /Invalid/);
});
