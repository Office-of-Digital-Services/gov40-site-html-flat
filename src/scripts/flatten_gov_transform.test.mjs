import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { flattenCapture, outputPathForUrl, rewriteUploadUrls } from "./flatten_gov_transform.mjs";
import { cleanSharedScripts, sha256 } from "./flatten_gov_scripts.mjs";
import { rewriteCss } from "./vendor_gov_css.mjs";
import { assertOutputMayChange, options, selectCaptureBatch, selectCrawlBatch } from "./flatten_gov_site.mjs";

test("supports explicitly selected pages without a prototype batch", () => {
  const url = "https://www.gov.ca.gov/2026/01/01/example/";
  assert.deepEqual(options(["--include", url]).include, [url]);
  assert.equal(options(["--include", url]).limit, null);
  assert.throws(() => options([]), /--limit or one or more --include/);
  assert.throws(() => options(["--include", url, "--limit", "0"]), /positive batch size/);
  assert.throws(() => options(["--include", url, "--offset", "1"]), /--offset requires --limit/);
});

test("selects uncaptured listed pages in order and preserves recorded exceptions", () => {
  const urls = ["https://www.gov.ca.gov/a/", "https://www.gov.ca.gov/b/",
    "https://www.gov.ca.gov/c/", "https://www.gov.ca.gov/d/"];
  const manifest = { pages: [
    { sourceUrl: urls[0], captureStatus: "captured" },
    { sourceUrl: urls[1], captureStatus: "pending", error: "Needs review" },
    { sourceUrl: urls[2], captureStatus: "pending" },
  ] };
  assert.deepEqual(selectCaptureBatch(manifest, urls, 1), [urls[2]]);
  assert.deepEqual(selectCaptureBatch(manifest, urls, 2), [urls[2], urls[3]]);
  assert.equal(options(["--capture-only", "--limit", "3"]).captureOnly, true);
  assert.throws(() => options(["--capture-only", "--include", urls[0]]), /cannot be combined/);
  assert.throws(() => options(["--capture-only", "--crawl-homepage"]), /cannot be combined/);
});

test("selects homepage crawl pages breadth-first and skips recorded exceptions", async () => {
  const origin = "https://www.gov.ca.gov";
  const urls = ["/", "/a/", "/b/", "/new/", "/deeper/", "/feed/", "/contest-galleries/", "/failed/", "/retry/"]
    .map(path => origin + path);
  const records = ["/", "/a/", "/b/"].map(path => ({ sourceUrl: origin + path, outputStatus: "generated" }));
  records.push({ sourceUrl: origin + "/failed/", error: "Needs review" });
  records.push({ sourceUrl: origin + "/retry/", error: "STOP: HTTP 403" });
  const links = {
    [origin + "/"]: ["/a/", "/b/", "/new/", "/feed/", "/contest-galleries/", "/failed/", "/retry/"],
    [origin + "/a/"]: ["/deeper/", "/new/"],
    [origin + "/b/"]: ["/deeper/"],
  };
  const result = await selectCrawlBatch({ pages: records }, urls, 3, record => links[record.sourceUrl]);
  assert.deepEqual(result.selected, [origin + "/new/", origin + "/retry/", origin + "/deeper/"]);
  assert.deepEqual(result.skipped, [origin + "/feed/", origin + "/contest-galleries/", origin + "/failed/"]);
  assert.equal(options(["--crawl-homepage"]).limit, 10);
  assert.equal(options(["--crawl-homepage", "--limit", "3"]).limit, 3);
  assert.throws(() => options(["--crawl-homepage", "--include", urls[0]]), /cannot be combined/);
  await assert.rejects(selectCrawlBatch({ pages: [] }, urls, 1, () => []), /generated homepage/);
});

test("refuses to overwrite edited or unapproved output", () => {
  const original = Buffer.from("original");
  const record = { outputPath: "page/index.html", outputSha256: sha256(original) };
  assert.doesNotThrow(() => assertOutputMayChange(record, original, true));
  assert.throws(() => assertOutputMayChange(record, original, false), /unapproved/);
  assert.throws(() => assertOutputMayChange(record, Buffer.from("edited"), true), /changed/);
  assert.throws(() => assertOutputMayChange(record, null, true), /missing/);
  assert.throws(() => assertOutputMayChange({ outputPath: "page/index.html" }, original, true), /unapproved/);
});

test("cleans only the pinned mixed-purpose scripts", async () => {
  const core = await readFile("gov-ca-gov-captures/assets/caweb-core.min.js", "utf8");
  const manual = await readFile("gov-ca-gov-captures/assets/gov-manual.js", "utf8");
  const cleaned = cleanSharedScripts(core, manual);
  assert.doesNotMatch(cleaned.core, /dataLayer/);
  assert.doesNotMatch(cleaned.manual, /siteimproveanalytics\.com/);
  assert.match(cleaned.core, /aria-expanded/);
  assert.match(cleaned.manual, /Accessibility fixes/);
  assert.doesNotThrow(() => new Function(cleaned.core));
  assert.doesNotThrow(() => new Function(cleaned.manual));
  assert.throws(() => cleanSharedScripts(core + " ", manual), /changed/);
});

test("maps paths safely", () => {
  assert.equal(outputPathForUrl("https://www.gov.ca.gov/about/cabinet/"), "about/cabinet/index.html");
  assert.throws(() => outputPathForUrl("https://www.gov.ca.gov/%2fetc/"), /Unsafe/);
  assert.throws(() => outputPathForUrl("https://example.com/"), /Unsupported/);
});

test("rewrites the exact upload URL prefix without changing the suffix", () => {
  assert.equal(rewriteUploadUrls('https://www.gov.ca.gov/wp-content/uploads/a%20b.jpg?q=1#x //www.gov.ca.gov/wp-content/uploads/a.jpg'),
    'https://www.gov40.archive.gov.ca.gov/wp-content/uploads/a%20b.jpg?q=1#x //www.gov.ca.gov/wp-content/uploads/a.jpg');
});

test("rewrites copied CSS imports to root-relative paths and resolves other Gov assets live", () => {
  const text = '@import "base.css?ver=2"; @font-face{src:url("fonts/CaGov.woff")} .image{background:url("/wp-content/uploads/a.png?q=1#x")}';
  const localByUrl = new Map([
    ["https://www.gov.ca.gov/wp-content/themes/CAWeb/build/base.css?ver=2",
      "wp-content/themes/CAWeb/build/base.css"],
  ]);
  assert.equal(rewriteCss(text,
    "https://www.gov.ca.gov/wp-content/themes/CAWeb/build/style.css",
    localByUrl),
  '@import "/wp-content/themes/CAWeb/build/base.css?ver=2"; @font-face{src:url("https://www.gov.ca.gov/wp-content/themes/CAWeb/build/fonts/CaGov.woff")} .image{background:url("https://www.gov40.archive.gov.ca.gov/wp-content/uploads/a.png?q=1#x")}');
});

test("preserves SVG data URLs containing escaped quotes", () => {
  const css = String.raw`.icon{background:url("data:image/svg+xml,<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M0 0\"/></svg>")}`;
  assert.equal(rewriteCss(css, "https://www.gov.ca.gov/style.css", new Map()), css);
});

test("rewrites mapped scripts to root-relative links in generated pages", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const scriptUrl = "https://www.gov.ca.gov/wp-content/plugins/site.js?ver=2";
  const source = `<html><head><link rel="preload" as="script" href="${scriptUrl}">
    <script src="${scriptUrl}"></script></head><body><header><button class="nav-toggle"></button>
    <div class="navigation"></div><input id="search-box"><button id="close_search"></button></header></body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/2026/example/",
    ["/2026/example/"], [], [], [{ sourceUrl: scriptUrl, localPath: "wp-content/plugins/site.js" }]);
  assert.equal((result.html.match(/src="\/wp-content\/plugins\/site\.js\?ver=2"/g) || []).length, 1);
  assert.equal((result.html.match(/href="\/wp-content\/plugins\/site\.js\?ver=2"/g) || []).length, 1);
});

test("localizes listed date dropdown options and omits the retired CAWeb stylesheet", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const css = "https://www.gov.ca.gov/wp-content/themes/CAWeb/style.css?ver=4.27.9";
  const source = `<html><head><link rel="stylesheet" href="${css}">
    <link rel="stylesheet" href="https://www.gov.ca.gov/wp-content/themes/CAWeb/style.css?ver=future"></head><body>
    <header><button class="nav-toggle"></button><div class="navigation"></div>
    <input id="search-box"><button id="close_search"></button></header>
    <select name="archive-dropdown"><option value="">Select</option>
    <option value="https://www.gov.ca.gov/2019/01/?a=1#top">January</option>
    <option value="https://www.gov.ca.gov/2019/02/">February</option></select></body></html>`;
  const stylesheets = [{ sourceUrl: css, localPath: "wp-content/themes/CAWeb/style.css",
    sourceSha256: "0c214d9f0f04e6fe183ae7c22eae24db04f35ef1489581c08668374576c20e86" }];
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/2019/", ["/2019/01/"], [], stylesheets);
  const actual = await page.evaluate(html => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return { stylesheets: [...doc.querySelectorAll('link[rel="stylesheet"]')].map(link => link.getAttribute("href")),
      values: [...doc.querySelectorAll("option")].map(option => option.value) };
  }, result.html);
  assert.deepEqual(actual.stylesheets, ["https://www.gov.ca.gov/wp-content/themes/CAWeb/style.css?ver=future"]);
  assert.deepEqual(actual.values, ["", "/2019/01/?a=1#top", "https://www.gov.ca.gov/2019/02/"]);
});

test("localizes listed date pagination metadata without changing canonicals", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const source = `<html><head>
    <link rel="next" href="https://www.gov.ca.gov/2019/page/2/?a=1#top">
    <link rel="prev" href="https://www.gov.ca.gov/2019/page/3/">
    <link rel="canonical prev" href="https://www.gov.ca.gov/2019/">
    </head><body><header><button class="nav-toggle"></button><div class="navigation"></div>
    <input id="search-box"><button id="close_search"></button></header></body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/2019/",
    ["/2019/", "/2019/page/2/"]);
  const hrefs = await page.evaluate(html =>
    [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("link")]
      .map(link => link.getAttribute("href")), result.html);
  assert.deepEqual(hrefs, ["/2019/page/2/?a=1#top", "https://www.gov.ca.gov/2019/page/3/",
    "https://www.gov40.archive.gov.ca.gov/2019/"]);
});

test("recognizes WordPress embeds without requiring a site header", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const source = `<html><head><script src="/wp-includes/js/wp-emoji-release.min.js?ver=1"></script>
    <script id="wp-emoji-settings" type="application/json">{}</script>
    <script type="module">document.querySelector("script#wp-emoji-settings");</script></head>
    <body><div class="wp-embed-heading"><a href="/contact/">Contact</a></div>
    <button class="wp-embed-share-dialog-open">Share</button>
    <div class="wp-embed-share-dialog"></div>
    <img src="/wp-content/uploads/a.jpg?q=1#x"></body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/contact/embed/", ["/contact/"]);
  assert.equal(result.pageType, "wordpress-embed");
  assert.match(result.html, /href="\/contact\/"/);
  assert.match(result.html, /https:\/\/www\.gov40\.archive\.gov\.ca\.gov\/wp-content\/uploads\/a\.jpg\?q=1#x/);
  assert.doesNotMatch(result.html, /<script src="[^"]*wp-emoji-release/);
  await assert.rejects(
    flattenCapture(page, source, "https://www.gov.ca.gov/contact/", ["/contact/"]),
    /Shared navigation or search is missing/,
  );
});

test("preserves captured archive initialization without replaying it", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const source = `<html><body class="archive category"><header><button class="nav-toggle"></button>
    <div class="navigation"></div><input id="search-box"><button id="close_search"></button></header>
    <div id="et-main-area"><div class="category-title"><h1>Featured</h1></div></div>
    <aside id="caweb-sidebar"><a class="active-sidebar" href="/category/featured/">Featured</a></aside>
    <script src="/wp-content/uploads/caweb-ext/js/gov-category-archives.js?ver=1"></script></body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/category/featured/", ["/category/featured/"]);
  assert.match(result.html, /class="category-title"/);
  assert.match(result.html, /class="active-sidebar"/);
  assert.doesNotMatch(result.html, /<script[^>]+gov-category-archives\.js/);
  await assert.rejects(flattenCapture(page, source.replace('class="category-title"', 'class="other"'),
    "https://www.gov.ca.gov/category/featured/", []), /archive heading needs manual review/);
});

test("turns Divi AJAX pagination into ordinary links", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const source = `<html><body><header><button class="nav-toggle"></button>
    <div class="navigation"></div><input id="search-box"><button id="close_search"></button></header>
    <div id="paged" class="et_pb_ajax_pagination_container other"><div class="pagination">
      <a href="/newsroom/page/2/?et_blog#stories">Older Entries</a></div></div>
    <div id="pagenavi" class="et_pb_ajax_pagination_container"><div class="wp-pagenavi">
      <a href="/newsroom/?et_blog">Next Entries</a></div></div>
    <div id="unpaged" class="et_pb_ajax_pagination_container"></div></body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/newsroom/", ["/newsroom/", "/newsroom/page/2/"]);
  const actual = await page.evaluate(html => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return {
      pagedClass: doc.querySelector("#paged").className,
      pagenaviClass: doc.querySelector("#pagenavi").className,
      nextHref: doc.querySelector("#pagenavi a").getAttribute("href"),
      unpagedClass: doc.querySelector("#unpaged").className,
      href: doc.querySelector("#paged a").getAttribute("href"),
    };
  }, result.html);
  assert.equal(actual.pagedClass, "other");
  assert.equal(actual.pagenaviClass, "");
  assert.equal(actual.nextHref, "/newsroom/?et_blog");
  assert.equal(actual.unpagedClass, "et_pb_ajax_pagination_container");
  assert.equal(actual.href, "/newsroom/page/2/?et_blog#stories");
});

test("rewrites listed pages and live asset URLs while removing tracking", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const redirectSource = "https://www.gov.ca.gov/safety-and-accountability-for-californias-energy-future-status-update/";
  const redirectTarget = "https://www.gov.ca.gov/wp-content/uploads/2019/06/Strike-Force-Progress-Report-6-21-19.pdf";
  const localCssUrl = "https://www.gov.ca.gov/wp-content/et-cache/test.css?ver=1#top";
  const sharedImage = "https://www.gov.ca.gov/wp-content/themes/CAWeb/src/images/system/apple-touch-icon.png";
  const archivedImage = "https://www.gov40.archive.gov.ca.gov/wp-content/themes/CAWeb/src/images/system/apple-touch-icon.png";
  const source = `<!doctype html><html><head>
    <link rel="preconnect" href="https://www.googletagmanager.com">
    <link rel="dns-prefetch" href="//alert.cdt.ca.gov">
    <link rel="canonical" href="https://gov.ca.gov/about/cabinet/">
    <link rel="alternate canonical" href="//gov.ca.gov/about/?a=1#top">
    <link rel="canonical" href="https://example.com/other/">
    <meta property="og:url" content="http://gov.ca.gov/about/cabinet/?q=1#top">
    <meta property="og:url" content="https://example.com/other/">
    <link rel="stylesheet" href="//gov.ca.gov/wp-content/theme.css?v=2#top">
    <link rel="stylesheet" href="${localCssUrl}">
    <meta property="og:image" content="http://gov.ca.gov/wp-content/social.png?q=1#image">
    <link rel="apple-touch-icon" href="${sharedImage}?ver=1#icon">
    <meta name="description" content="Visit http://leginfo.legislature.ca.gov for details">
    <style>@import "http://www.gov.ca.gov/wp-content/theme.css?v=1#top"; .x { background: url('http://gov.ca.gov/wp-content/a.png?x=1#y') } .y { background: url('http://images.example.ca.gov/a.png?x=1#y') }</style>
    </head><body><a class="skip-link" href="#main-content">Skip to content</a><header>
    <button class="nav-toggle"></button><div class="navigation"><a href="/about/">About</a></div>
    <form><button id="close_search"></button><input id="search-box"></form>
    </header>
    <a id="local" href="/about/?q=1#top">Local</a>
    <a id="no-slash" href="http://gov.ca.gov/translate?q=hello#top">Translate</a>
    <a id="dotted-parent" href="/version.2/page">Dotted parent</a>
    <a id="file-extension" href="/other.html">HTML file</a>
    <a id="unknown-no-slash" href="/unlisted">Unlisted</a>
    <a id="external-no-slash" href="https://example.com/translate">External</a>
    <a id="unknown" href="/other/">Unknown</a>
    <a id="redirect" href="${redirectSource}">Redirected document</a>
    <a id="pdf" title="http://www.gov.ca.gov/wp-content/doc.pdf" href="http://www.gov.ca.gov/wp-content/doc.pdf">PDF</a>
    <a id="third-party-query" href="https://example.com/?next=http://gov.ca.gov/path">Other</a>
    <a id="state" href="http://ready.ca.gov/page?q=1#top">Ready</a>
    <a id="state-relative" href="//ready.ca.gov/page?q=1#top">Ready shorthand</a>
    <a id="gov-relative-local" href="//www.gov.ca.gov/translate?q=2#top">Local shorthand</a>
    <a id="gov-relative-unlisted" href="//gov.ca.gov/unlisted-other?q=3#top">Unlisted shorthand</a>
    <a id="gov-relative-asset" href="//gov.ca.gov/wp-content/doc.pdf?q=4#top">Asset shorthand</a>
    <a id="root-state" href="http://ca.gov/path">California</a>
    <a id="state-query" href="http://agency.ca.gov/?next=http://other.ca.gov/path">Query</a>
    <a id="not-state" href="http://agency.ca.gov.example/path">Not state</a>
    <p id="text-url">Visit http://gov.ca.gov/about/?a=1#top</p>
    <img src="https://gov.ca.gov/wp-content/a.png" srcset="http://gov.ca.gov/wp-content/a.png?resize=1280,960 1x, http://www.gov.ca.gov/wp-content/b.png 2x, //images.example.ca.gov/c.png 3x">
    <iframe src="https://www.youtube.com/embed/example?rel=0#video" title="Video"></iframe>
    <script src="https://www.google-analytics.com/analytics.js"></script>
    <script src="/wp-content/plugins/wpforms/assets/js/frontend/analytics.min.js?v=1"></script>
    <script src="https://www.gov.ca.gov/wp-content/plugins/wpforms/assets/pro/js/frontend/analytics-pro.min.js?v=1"></script>
    <script src="/wp-content/uploads/caweb-ext/js/siteimprove.js"></script>
    <script src="/wp-content/themes/CAWeb/build/caweb-core.min.js?ver=1"></script>
    <script>function skipTo(target) {} skipTo('#main-content');</script>
    <script>const govAsset = "https://gov.ca.gov/wp-content/x.png?q=1#x"; const other = "https://example.com/?url=http://gov.ca.gov/x"; const state = "http://agency.ca.gov/path";</script>
    <script>new google.translate.TranslateElement({pageLanguage:"en", gaTrack: true});</script>
    <footer><p>Copyright <script>document.write(new Date().getFullYear())</script>2026</p></footer>
    <noscript><iframe src="https://www.googletagmanager.com/ns.html"></iframe></noscript>
    </body></html>`;
  const result = await flattenCapture(page, source, "https://www.gov.ca.gov/about/cabinet/",
    ["/about/", "/translate/", "/version.2/page/", "/other.html/"],
    [{ sourceUrl: redirectSource, targetUrl: redirectTarget }],
    [{ sourceUrl: "https://www.gov.ca.gov/wp-content/et-cache/test.css?ver=1",
      localPath: "wp-content/et-cache/test.css" },
    { sourceUrl: "https://www.gov.ca.gov/wp-content/theme.css?v=2",
      localPath: "wp-content/theme.css" }], [],
    [{ sourceUrl: sharedImage, archiveUrl: archivedImage, sha256: "a".repeat(64) }]);
  assert.ok(result.archivedImagesApplied);
  assert.match(result.html, new RegExp(`${archivedImage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\?ver=1#icon`));
  assert.ok(!result.assets.some(url => url.startsWith(sharedImage)));
  assert.deepEqual(result.linkedPaths, ["/about/", "/translate/", "/version.2/page/"]);
  const doc = await page.evaluate(html => {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    return {
      local: parsed.querySelector("#local").getAttribute("href"),
      noSlash: parsed.querySelector("#no-slash").getAttribute("href"),
      dottedParent: parsed.querySelector("#dotted-parent").getAttribute("href"),
      fileExtension: parsed.querySelector("#file-extension").getAttribute("href"),
      unknownNoSlash: parsed.querySelector("#unknown-no-slash").getAttribute("href"),
      externalNoSlash: parsed.querySelector("#external-no-slash").getAttribute("href"),
      unknown: parsed.querySelector("#unknown").getAttribute("href"),
      redirect: parsed.querySelector("#redirect").getAttribute("href"),
      pdf: parsed.querySelector("#pdf").getAttribute("href"),
      pdfTitle: parsed.querySelector("#pdf").getAttribute("title"),
      canonical: parsed.querySelector('link[rel="canonical"]').getAttribute("href"),
      ogUrl: parsed.querySelector('meta[property="og:url"]').getAttribute("content"),
      otherCanonicals: [...parsed.querySelectorAll('link[rel~="canonical"]')].slice(1).map(link => link.getAttribute("href")),
      otherOgUrl: parsed.querySelectorAll('meta[property="og:url"]')[1].getAttribute("content"),
      socialImage: parsed.querySelector('meta[property="og:image"]').getAttribute("content"),
      description: parsed.querySelector('meta[name="description"]').getAttribute("content"),
      thirdPartyQuery: parsed.querySelector("#third-party-query").getAttribute("href"),
      state: parsed.querySelector("#state").getAttribute("href"),
      stateRelative: parsed.querySelector("#state-relative").getAttribute("href"),
      govRelativeLocal: parsed.querySelector("#gov-relative-local").getAttribute("href"),
      govRelativeUnlisted: parsed.querySelector("#gov-relative-unlisted").getAttribute("href"),
      govRelativeAsset: parsed.querySelector("#gov-relative-asset").getAttribute("href"),
      stylesheetRelative: parsed.querySelector('link[rel="stylesheet"]').getAttribute("href"),
      localCss: parsed.querySelector('link[href*="test.css"]').getAttribute("href"),
      rootState: parsed.querySelector("#root-state").getAttribute("href"),
      stateQuery: parsed.querySelector("#state-query").getAttribute("href"),
      notState: parsed.querySelector("#not-state").getAttribute("href"),
      prefetch: parsed.querySelector('link[rel="dns-prefetch"]').getAttribute("href"),
      textUrl: parsed.querySelector("#text-url").textContent,
      scriptUrls: [...parsed.scripts].find(script => script.textContent.includes("const govAsset")).textContent,
      image: parsed.querySelector("img").getAttribute("src"),
      srcset: parsed.querySelector("img").getAttribute("srcset"),
      video: parsed.querySelector('iframe[title="Video"]').getAttribute("src"),
      core: parsed.querySelector('script[src*="caweb-core"]').getAttribute("src"),
      style: parsed.querySelector("style").textContent,
      tracking: parsed.querySelectorAll('script[src*="analytics"],script[src*="siteimprove"],noscript,link[rel="preconnect"]').length,
      skipScript: [...parsed.scripts].find(script => script.textContent.includes("function skipTo")).textContent,
      translateScript: [...parsed.scripts].find(script => script.textContent.includes("google.translate.TranslateElement")).textContent,
      yearScript: [...parsed.scripts].some(script => script.textContent.includes("document.write")),
    };
  }, result.html);
  assert.equal(doc.local, "/about/?q=1#top");
  assert.equal(doc.noSlash, "/translate/?q=hello#top");
  assert.equal(doc.dottedParent, "/version.2/page/");
  assert.equal(doc.fileExtension, "https://www.gov.ca.gov/other.html");
  assert.equal(doc.unknownNoSlash, "https://www.gov.ca.gov/unlisted");
  assert.equal(doc.externalNoSlash, "https://example.com/translate");
  assert.equal(doc.unknown, "https://www.gov.ca.gov/other/");
  assert.equal(doc.redirect, rewriteUploadUrls(redirectTarget));
  assert.equal(doc.pdf, "https://www.gov.ca.gov/wp-content/doc.pdf");
  assert.equal(doc.pdfTitle, "https://www.gov.ca.gov/wp-content/doc.pdf");
  assert.equal(doc.canonical, "https://www.gov40.archive.gov.ca.gov/about/cabinet/");
  assert.equal(doc.ogUrl, "https://www.gov40.archive.gov.ca.gov/about/cabinet/?q=1#top");
  assert.deepEqual(doc.otherCanonicals, [
    "https://www.gov40.archive.gov.ca.gov/about/?a=1#top",
    "https://example.com/other/",
  ]);
  assert.equal(doc.otherOgUrl, "https://example.com/other/");
  assert.equal(doc.socialImage, "https://www.gov.ca.gov/wp-content/social.png?q=1#image");
  assert.equal(doc.description, "Visit https://leginfo.legislature.ca.gov for details");
  assert.equal(doc.thirdPartyQuery, "https://example.com/?next=http://gov.ca.gov/path");
  assert.equal(doc.state, "https://ready.ca.gov/page?q=1#top");
  assert.equal(doc.stateRelative, "//ready.ca.gov/page?q=1#top");
  assert.equal(doc.govRelativeLocal, "/translate/?q=2#top");
  assert.equal(doc.govRelativeUnlisted, "//gov.ca.gov/unlisted-other?q=3#top");
  assert.equal(doc.govRelativeAsset, "//gov.ca.gov/wp-content/doc.pdf?q=4#top");
  assert.equal(doc.stylesheetRelative, "/wp-content/theme.css?v=2#top");
  assert.equal(doc.localCss, "/wp-content/et-cache/test.css?ver=1#top");
  assert.equal(doc.rootState, "https://ca.gov/path");
  assert.equal(doc.stateQuery, "https://agency.ca.gov/?next=http://other.ca.gov/path");
  assert.equal(doc.notState, "http://agency.ca.gov.example/path");
  assert.equal(doc.prefetch, "//alert.cdt.ca.gov");
  assert.equal(doc.textUrl, "Visit https://www.gov.ca.gov/about/?a=1#top");
  assert.match(doc.scriptUrls, /"https:\/\/www\.gov\.ca\.gov\/wp-content\/x\.png\?q=1#x"/);
  assert.match(doc.scriptUrls, /"https:\/\/example\.com\/\?url=http:\/\/gov\.ca\.gov\/x"/);
  assert.match(doc.scriptUrls, /"https:\/\/agency\.ca\.gov\/path"/);
  assert.equal(doc.image, "https://www.gov.ca.gov/wp-content/a.png");
  assert.equal(doc.srcset, "https://www.gov.ca.gov/wp-content/a.png?resize=1280,960 1x, https://www.gov.ca.gov/wp-content/b.png 2x, https://images.example.ca.gov/c.png 3x");
  assert.equal(doc.video, "https://www.youtube-nocookie.com/embed/example?rel=0#video");
  assert.equal(doc.core, "/assets/caweb-core.min.js");
  assert.match(doc.style, /https:\/\/www\.gov\.ca\.gov\/wp-content\/a\.png\?x=1#y/);
  assert.match(doc.style, /@import "https:\/\/www\.gov\.ca\.gov\/wp-content\/theme\.css\?v=1#top"/);
  assert.match(doc.style, /https:\/\/images\.example\.ca\.gov\/a\.png\?x=1#y/);
  assert.equal(doc.tracking, 0);
  assert.doesNotMatch(doc.skipScript, /skipTo\('#main-content'\)/);
  assert.match(doc.translateScript, /gaTrack: false/);
  assert.ok(result.removedTracking.includes("google-translate:gaTrack"));
  assert.ok(result.removedTracking.includes("youtube:privacy-enhanced-embed"));
  assert.ok(result.externalDependencies.some(item => item.includes("provider telemetry")));
  assert.equal(doc.yearScript, false);
  assert.ok(!result.assets.includes("https://www.gov.ca.gov/about/cabinet/"));
  assert.ok(result.assets.includes("https://www.gov.ca.gov/wp-content/a.png?resize=1280,960"));
  assert.ok(result.assets.includes("https://www.gov.ca.gov/wp-content/theme.css?v=1#top"));
  assert.ok(!result.assets.includes("https://www.gov.ca.gov/wp-content/theme.css?v=2#top"));
  assert.ok(!result.assets.includes(localCssUrl));
  assert.ok(result.assets.includes(redirectTarget));
  assert.ok(result.assets.includes("https://www.gov.ca.gov/wp-content/doc.pdf?q=4#top"));
  assert.ok(!result.assets.some(url => url.endsWith("/960")));
  assert.deepEqual(result.discoveries, [
    "https://www.gov.ca.gov/other.html",
    "https://www.gov.ca.gov/other/",
    "https://www.gov.ca.gov/unlisted",
    "https://www.gov.ca.gov/unlisted-other",
  ]);
});

test("rewrites explicitly mapped page redirects only to allowlisted pages", async t => {
  const browser = await chromium.launch({ channel: process.env.FLATTEN_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const redirects = [{ sourceUrl: "https://www.gov.ca.gov/old/", targetUrl: "https://www.gov.ca.gov/new/" }];
  const html = `<a class="skip-link" href="#main-content">Skip</a><header>
    <button class="nav-toggle"></button><div class="navigation"></div>
    <form><button id="close_search"></button><input id="search-box"></form>
    </header><a href="/old/">Moved</a><a href="/old/#section">Section</a>`;
  const result = await flattenCapture(page, html, "https://www.gov.ca.gov/article/", ["/new/"], redirects);
  const hrefs = await page.evaluate(value => [...new DOMParser().parseFromString(value, "text/html").querySelectorAll('a[href^="/new/"], a[href^="https://www.gov.ca.gov/old/"]')]
    .map(anchor => anchor.getAttribute("href")), result.html);
  assert.deepEqual(hrefs, ["/new/", "https://www.gov.ca.gov/old/#section"]);
  assert.deepEqual(result.linkedPaths, ["/new/"]);
  await assert.rejects(flattenCapture(page, html, "https://www.gov.ca.gov/article/", [], redirects),
    /Redirect target is not an allowlisted page/);
});
