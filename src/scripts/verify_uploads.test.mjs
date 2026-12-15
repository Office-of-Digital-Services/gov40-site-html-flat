import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { cssReferences, extractDocumentReferences, uploadPath } from "./verify_uploads.mjs";

test("maps upload URLs without losing filename encoding or allowing separators", () => {
  assert.deepEqual(uploadPath("/wp-content/uploads/a%20b.jpg?resize=1,2#x", "https://www.gov.ca.gov/"),
    { path: "a b.jpg", url: "https://www.gov.ca.gov/wp-content/uploads/a%20b.jpg?resize=1,2#x" });
  assert.deepEqual(uploadPath("https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%20b.jpg?resize=1,2#x", "https://www.gov.ca.gov/"),
    { path: "a b.jpg", url: "https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%20b.jpg?resize=1,2#x" });
  assert.equal(uploadPath("https://www.archive.gov.ca.gov/wp-content/uploads/a.jpg", "https://www.gov.ca.gov/"), null);
  assert.equal(uploadPath("https://example.com/wp-content/uploads/a.jpg", "https://www.gov.ca.gov/"), null);
  assert.throws(() => uploadPath("/wp-content/uploads/a%2fb.jpg", "https://www.gov.ca.gov/"), /Unsafe/);
  assert.throws(() => uploadPath("https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/a%2fb.jpg", "https://www.gov.ca.gov/"), /Unsafe/);
});

test("finds responsive, lazy, document and inline CSS references", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const result = await page.evaluate(extractDocumentReferences, {
    sourceUrl: "https://www.gov.ca.gov/example/",
    html: `<meta property="og:image" content="/wp-content/uploads/social.jpg">
      <img src="/wp-content/uploads/a.jpg" srcset="/wp-content/uploads/a-150x150.jpg 150w, /wp-content/uploads/a.jpg?resize=300,200 300w" data-lazy-src="/wp-content/uploads/lazy.png">
      <a href="/wp-content/uploads/document.pdf">Document</a>
      <div style="background:url('/wp-content/uploads/bg.jpg')"></div>`,
  });
  assert.deepEqual(result.refs, [
    "https://www.gov.ca.gov/wp-content/uploads/a.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/lazy.png",
    "https://www.gov.ca.gov/wp-content/uploads/a-150x150.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/a.jpg?resize=300,200",
    "https://www.gov.ca.gov/wp-content/uploads/document.pdf",
    "https://www.gov.ca.gov/wp-content/uploads/bg.jpg",
    "https://www.gov.ca.gov/wp-content/uploads/social.jpg",
  ]);
});

test("resolves stylesheet references against the stylesheet URL", () => {
  assert.deepEqual(cssReferences(`@import "../other.css"; a{background:url("../img/a.png?x=1#y")}`, "https://www.gov.ca.gov/wp-content/uploads/css/main.css"), [
    { url: "https://www.gov.ca.gov/wp-content/uploads/other.css", imported: true },
    { url: "https://www.gov.ca.gov/wp-content/uploads/img/a.png?x=1#y", imported: false },
  ]);
});
