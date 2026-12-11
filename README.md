# Gov.ca.gov flat HTML archive

This repository continues the Gov.ca.gov archiving work started in
`cagovportal`. Eleventy builds the site from the captured HTML, keeping the
URL discovery and validation artifacts alongside the source pages.

## Contents

- `gov-ca-gov-links.txt` — the current filtered, sorted list of Gov.ca.gov page
  URLs. It excludes URLs under `/wp-content/` and `/wp-includes/`.
- `gov-ca-gov-external-assets.txt` — Gov.ca.gov assets referenced by archived
  pages that have not yet been copied locally. The pilot has expanded this
  inventory, but nested and runtime dependencies still need further inspection.
- `gov-ca-gov-no-trailing-slash.txt` — URLs from the list that do not end in a
  slash; some are truncated or otherwise need manual review.
- `gov-ca-gov-validation/` — resumable validation results and URL lists grouped
  by HTTP status. `results.json` retains redirect destinations and final
  statuses.
- `docs/` — the existing checked-in pilot output, retained for the batch runner.
  This is a sample, not the full archive.
- `gov-ca-gov-captures/` — Eleventy's source pages, including original rendered
  captures and the manifest's explicitly recorded edited capture. These are not
  ready to serve directly and can contain production tracking code.
- `eleventy.config.js` — builds approved capture records to `docs/` using the
  existing link rewriting and tracking removal. Test and spec files are
  excluded from Eleventy input.
- `gov-ca-gov-manifest.json` — pilot capture and output provenance, verification
  status, and exceptions; the manifest format is not yet finalized.
- `src/scripts/validate_gov_links.mjs` — resumable HEAD-request validator.
- `src/scripts/validate_gov_links.test.mjs` — focused tests using a local curl
  stub; tests do not make network requests.

## Flatten a prototype batch

Install Node.js dependencies with `npm ci` and have Microsoft Edge installed.
The runner uses Edge through Playwright without opening a browser prompt for
each page. Set `FLATTEN_BROWSER_CHANNEL` to another installed Playwright
Chromium channel if needed. Internet access is required for captures and
remote assets.

```sh
npm run flatten -- --offset 10 --limit 10
```

The offset is zero-based in the current sorted prototype list: paths beginning
with `/20`, `/category/`, `/tag/`, or `/newsroom/page/` are excluded. Because
the list can change, check the selected URLs and the manifest between batches.
Add `--include https://www.gov.ca.gov/priorities-and-progress/` to include a
specific listed page. To process only explicitly selected listed pages, omit
`--offset` and `--limit` and supply one or more `--include` options. To
regenerate existing output, add `--overwrite-recorded`;
the runner still refuses to replace output whose hash has changed.

The runner reuses hash-verified captures and checkpoints the manifest after
each page. It stops capturing on HTTP 403, 429, or connection errors. Other
failures are recorded and cause a nonzero exit; inspect the manifest and
resolve exceptions before proceeding. Captures and outputs with unexpected
changes are never overwritten. The runner records unlisted links for review;
it does **not** yet investigate redirects or add discovered pages to the
allowlist automatically.

Automated checks cover the restored search controls, skip-link presence,
common script errors, and a short network check for known trackers. They do
not replace visual, page-specific, accessibility, or comprehensive tracking
review. WordPress embeds receive separate sharing-dialog checks. The pilot
uses locally cleaned, hash-pinned copies of two scripts that combine
accessibility behavior with analytics; changes to their source require review
before updating the cleaner. Search, translation, and other external
dependencies remain. YouTube videos use privacy-enhanced embeds, but the
provider may still send its own telemetry.

Run the script tests with `npm test`. Review generated files, manifest changes,
and the asset inventory after each batch.

### Capture listed pages first

```sh
npm run flatten -- --capture-only --limit 30
```

Capture-only mode selects uncaptured URLs in list order, including articles and
archives, and checkpoints each rendered HTML capture without creating output.
Repeat with a suitable limit to continue. Existing captures and recorded
exceptions are skipped; failures are recorded, and HTTP 403, 429, and
connection errors stop the batch. Captures are not reviewed or ready to serve:
link discovery, asset inventory, tracking removal, and output verification
happen when pages are processed later.

### Crawl outward from the homepage

```sh
npm run flatten -- --crawl-homepage
```

This selects up to ten not-yet-generated, allowlisted pages by following links
breadth-first through hash-verified captures, starting at the homepage. Use
`--limit 5` to change the batch size. Repeat the command to continue from
the recorded captures and manifest; it does not overwrite existing output.
Previously failed pages, contest galleries, and feeds are skipped for manual
review. A batch stops on Gov.ca.gov HTTP 403 or 429 responses or capture
connection errors. Unlisted links still require investigation; they are not
automatically added to the allowlist. The automated checks do not replace
visual, page-specific, or accessibility review.

## Validate links

Requires Node.js and `curl`.

```sh
node --test src/scripts/validate_gov_links.test.mjs
node src/scripts/validate_gov_links.mjs --limit 100
```

Omit `--limit 100` to process all pending URLs. The validator checkpoints each
request, skips completed 2xx/3xx, 404, and 410 results, and retries other
statuses. It stops on 403, 429, or a connection error; wait before resuming.
301/302 source URLs are removed from the main list only when their successful
destination is also in the list. The redirect mapping remains in the
validation results.

Run only one validator at a time. Review `git diff` after a run because it may
update the URL list and validation files.

## Build and preview with Eleventy

Install Node.js dependencies with `npm ci` and Microsoft Edge, then run:

```sh
npm run build
npm start
```

The build writes to `docs/`; `npm start` serves it with live reload and skips
building captures in the 2019–2025 year folders for faster review. Other
years and pages are still built. Existing files in `docs/` are not removed,
so older pages from a previous build may still be served without being updated.
Eleventy overwrites generated files without checking their recorded hashes;
review local edits before running it. Use `npm run build` to build all approved
pages, including those years. Use
`FLATTEN_BROWSER_CHANNEL` to select another installed Playwright Chromium
channel. For example, install Playwright's browser with
`npx playwright-core install chromium` and set `FLATTEN_BROWSER_CHANNEL=chromium`.
The browser runs the DOM-based cleaner; it does not capture pages or contact
Gov.ca.gov during the build.

Only manifest records with `outputStatus: "generated"` are published. The
contest galleries and feed remain excluded pending their documented issues.
Eleventy inserts the shared header and footer from `src/includes/` at build
time without changing captures. The homepage already uses includes; the
Priorities page keeps its existing header and search, and WordPress embeds
retain their original layout. The batch runner does not apply these includes.
For new captures, use the batch runner and restart Eleventy after updating the
manifest. The existing VS Code preview task continues to serve the legacy `docs/` output.

## Publish with GitHub Pages

In the repository's **Settings → Pages**, set **Build and deployment → Source**
to **GitHub Actions**. The Pages workflow builds and publishes `docs/` on
pushes to `main` and can also be started manually from the **Actions** tab.
It publishes only the generated site, not the original captures.

The deployed archive is a public static site. Listed pages not yet captured
will be unavailable, and forms and other dynamic features may require services
that GitHub Pages does not provide. Some retained functionality and assets
still depend on external sites.

## Flattening rules

`gov-ca-gov-links.txt` is the allowlist for rewriting Gov.ca.gov page links.
List membership decides whether a link becomes local, even when that page has
not yet been captured; links may therefore point to pages that will be added
later.

- Rewrite listed page links in `<a href>` only. Do not make asset references
  such as stylesheet, script, image, or font URLs local until they are copied.
- Match `gov.ca.gov` and `www.gov.ca.gov` URLs by path, treating HTTP and HTTPS
  as the same site and ignoring query strings and fragments for the lookup.
  If an extensionless path has no trailing slash and is not an exact match,
  also try it with a trailing slash. Paths with a file extension are not
  changed for matching.
- For a listed page, use a relative route to the matching page under
  `docs/`. Map `/` to `index.html` and `/section/page/` to
  `section/page/index.html`; omit `index.html` from links. Preserve the
  original query string and fragment in the rewritten link.
- If a Gov.ca.gov page link is not in the list, keep it as an absolute URL on
  `https://www.gov.ca.gov`. This includes redirect sources removed from the
  list; the validator's redirect results do not implicitly add rewrite rules.
- Leave links to other domains and non-HTTP schemes unchanged.
- Divi AJAX pagination controls become ordinary links; their query strings and
  fragments are preserved.

When flattening reveals an unlisted Gov.ca.gov HTML page, check the redirect
records in `gov-ca-gov-validation/results.json` and investigate its final
target. Add confirmed new pages to the sorted, deduplicated page list; retain
the redirect records for future checks. Redirect records alone do not add
unlisted sources to the allowlist.

Record Gov.ca.gov asset URLs in `gov-ca-gov-external-assets.txt` for eventual
copying. Until then, resolve relative asset references against their source
document or stylesheet URL so they point to the live site; preserve queries
and fragments. This includes linked documents, `srcset`, and CSS `url()`
references. Keep original captures unchanged.

Keep original rendered captures separate from rewritten output so rewriting
can be repeated without losing the source. The batch runner is a pilot rather
than a general-purpose exporter.

## Archive status

The prototype list currently has 61 URLs. Fifty have generated output and
separate captures. Ten additional homepage-linked articles have also been
captured and generated, along with ten category and tag listings selected by
the homepage crawl. Automated checks passed; visual and page-specific
review remains pending. Ten contest-gallery pages have captures but no output: their
interactive plugin removes initialization data from the rendered DOM, so
replaying those captures fails. The remaining URL, `/feed/`, serves RSS rather
than HTML and needs a separate archival approach.

Most pages and assets are not yet archived, and listed links can point to pages
not yet captured. Checking a newly discovered link returned HTTP 403, so
further discovery checks were stopped. The manifest records unlisted links for
follow-up.
