# Gov.ca.gov flat HTML archive

Repository:
[https://github.com/Office-of-Digital-Services/gov40-site-html-flat](https://github.com/Office-of-Digital-Services/gov40-site-html-flat)

This repository continues the Gov.ca.gov archiving work started in
`cagovportal`. It keeps the URL discovery and validation artifacts alongside
the rendered HTML pages, separate from the Eleventy source repository.

## Separate archive repositories

Gov39 and Gov40 publishing now use separate repositories:

- Gov39: [archive-gov39 README](/Users/cartermedlin/Documents/GitHub.nosync/archive-gov39/README.md)
- Gov40: [archive-gov40 README](/Users/cartermedlin/Documents/GitHub.nosync/archive-gov40/README.md)

Their deployable sites are in `_site/` in each repository.

## Contents

- `gov-ca-gov-links.txt` — the current filtered, sorted list of Gov.ca.gov page
  URLs. It excludes URLs under `/wp-content/` and `/wp-includes/`.
- `gov-ca-gov-external-assets.txt` — candidate Gov.ca.gov assets still to
  download, recorded by source URL. Locally present `wp-content` and
  `wp-includes` assets without query strings and archive-host URLs are excluded.
  Query-bearing URLs and unresolved candidates need review; nested and runtime
  dependencies are incomplete. Local presence does not mean all live links
  have been rewritten. Originals replaced by verified WebPs are omitted when
  no remaining local reference was found; referenced or ambiguous originals
  are retained.
- `gov-ca-gov-data/` — generated JSON manifests, redirect and CSS mappings,
  archived-image mappings, upload verification, and WebP provenance/checkpoints.
  These records are separate from the published pages and HTTP validation results.
- `gov-ca-gov-validation/` — resumable validation results and URL lists grouped
  by HTTP status. `results.json` retains redirect destinations and final
  statuses.
- `docs/` — generated HTML and cleaned shared scripts, kept here for quick
  GitHub Pages publishing. Copy its contents into the archive deployment tree
  as described below. The archive is incomplete.
- `gov-ca-gov-captures/` — original rendered captures,
  kept separate from the rewritten site. These are not ready-to-serve pages
  and can contain the source site's production tracking code.
- `src/scripts/flatten_gov_site.mjs` — pilot capture, rewriting, and
  automated verification runner.
- `src/scripts/validate_gov_links.mjs` — resumable HEAD-request validator.
- `src/scripts/validate_gov_links.test.mjs` — focused tests using a local curl
  stub; tests do not make network requests.

## Flatten a batch

Install Node.js dependencies with `npm ci` and have Microsoft Edge installed.
The runner uses Edge through Playwright without opening a browser prompt for
each page. Set `FLATTEN_BROWSER_CHANNEL` to another installed Playwright
Chromium channel if needed. Internet access is required for captures and
remote assets.

```sh
npm run flatten -- --offset 10 --limit 10
```

For offset-based batches, paths beginning with `/20`, `/category/`, `/tag/`, or
`/newsroom/page/` are excluded. The offset is zero-based in the remaining
sorted list. Because the list can change, check the selected URLs and the
manifest between batches.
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

Run the script tests with `npm test`. GitHub Actions also runs them on pull
requests and pushes to `main`. Review generated files, manifest changes, and
the asset inventory after each batch.

### Vendor Gov.ca.gov CSS

Use the CSS vendor to copy stylesheet links from one generated page, follow
Gov.ca.gov CSS imports, and rewrite that page to relative local stylesheet
links. The page must already be generated. For example:

```sh
npm run vendor-css -- --page https://www.gov.ca.gov/
```

Copied CSS is stored under `docs/wp-content/`; original downloads are retained
under `gov-ca-gov-captures/assets/css/`. Relative
non-CSS URLs inside stylesheets are resolved to their live absolute URLs and
are recorded as inventory candidates unless already present locally. External
stylesheets such as Google Search are not copied.

### Vendor linked JS and CSS in batches

The batch vendor scans generated HTML, captures Gov.ca.gov-hosted scripts and
stylesheets, follows Gov.ca.gov CSS imports, and rewrites their HTML/CSS
references to relative local paths. It leaves third-party scripts and
stylesheets external. CSS images, fonts, and other non-code dependencies are
not copied; Gov.ca.gov dependencies found in stylesheets remain absolute live
URLs and are added to the external-assets inventory when still outstanding.
The six localized WordPress includes listed in
`gov-ca-gov-data/gov-ca-gov-local-wp-includes.json` are exceptions: fonts and
the emoji script use relative paths, while the three images use archive URLs.
The emoji script may still load emoji images from external providers.

```sh
npm run vendor-assets -- --limit 100
```

Pass `--type js` or `--type css` to select one asset type. Remote requests are
spaced at least two seconds apart to reduce load on the source site.
For CSS only, use the batch shortcut:

```sh
npm run vendor-css-batch -- --limit 100 --refresh
```

CSS links and imports retain their query strings and fragments when rewritten
to relative paths. Query variants of the same source path share one local
file. If their downloaded or rewritten contents differ, or existing mappings
disagree, the batch stops for review rather than creating multiple versions
or overwriting one. Existing hash-named CSS paths are reused when compatible;
they are not renamed. The batch scans linked CSS in generated pages and CSS
imports, not every candidate in the external-assets inventory.

The first run scans the current `docs/` pages and checkpoints references in
`gov-ca-gov-data/gov-ca-gov-assets-manifest.json`; later batches reuse that
inventory. Pass `--refresh` to rebuild it after adding or changing generated
pages. Repeat the command until `remainingDirectAssets` is zero. Review
`unresolvedAssets` and `gov-ca-gov-data/gov-ca-gov-assets-report.json` for
Gov.ca.gov assets that return 404; these stay external for manual follow-up.
Use `--retry-unavailable` to retry previously recorded 404s; `--offset` skips
that many eligible assets before applying `--limit`. Retried results retain
the previous 404 records in `unavailableHistory`. Offsets apply to the current
pending list, which can change after each batch.
HTTP 403/429 and connection failures stop a batch and are recorded under
`failures` as historical events. `currentFailures` lists URLs still needing
attention; `inactiveFailures` identifies historical failures now localized or
recorded as unavailable. These summaries are refreshed on the next batch; old
batch summaries remain historical. Each batch preserves
the original downloads under `gov-ca-gov-captures/assets/`, writes transformed
assets under `docs/wp-content/`, and copies the exact same asset and HTML
output bytes to the matching paths in the archive repository. The archive is
checked before replacement, and conflicting edits stop the batch. CSS/script
mappings are recorded for later page generation.
Review the changed pages and assets before publishing. The batch covers direct
HTML links and CSS imports; it does not discover JavaScript runtime-loaded
resources or prove that third-party dependencies are unnecessary.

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

## Upload verification and WebP processing

The sibling archive repository is the binary source. Run offline verification
after updating pages or uploads:

```sh
node src/scripts/verify_uploads.mjs
```

See the [uploads guide](guides/uploads.md) for verification, safe WebP
batches, and offline dependency audits.

## Find duplicate binaries

```sh
npm run duplicates
npm run --silent duplicates -- --json
```

The read-only checker scans the sibling Gov39 and Gov40 `_site/` trees
separately. It groups files with the same size and SHA-256, including WebP
images, and reports paths and potential savings. It ignores known text files,
classifies other files using a sample, and stops on symlinks or unhydrated Git
LFS pointers.

To preview a consolidation plan for either archive:

```sh
npm run --silent consolidate-duplicates -- --archive gov39
```

Replace `gov39` with `gov40` as needed. After reviewing the plan, add `--apply`
to rewrite supported local references in the new and Legacy archives (and
`docs/` for Gov40), record mappings and page hashes, and delete verified
duplicates. The command keeps the most-referenced path, checks tracked Git
backups and matching copies, and stops for differing extensions or ambiguous or cross-archive
references. It shares the WebP and asset batch locks. Captures and historical WebP reports
remain unchanged; the mapping in `gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json`
is reapplied to regenerated pages, vendored CSS and WebP batches. A WebP batch
reuses an existing mapped keeper rather than recreating the duplicate; it
retains the original and reports an error if the keeper is missing, outside
the batch root, or differs from the newly encoded image.

This is a static text scan: dynamically constructed URLs, encoded references,
and references inside binaries or external sites may be missed. Removed URLs
are not redirected and existing direct links may break. Review the plan and
affected pages before publishing; the command does not commit, push or deploy.
If a run fails after rewriting files, review the worktrees, mapping and
`.gov-ca-gov-duplicates-pending.json` checkpoint before retrying; the command
does not automatically resume and refuses to overwrite uncommitted changes.

## Preview locally

With Python 3 installed, open the VS Code Command Palette and choose
**Tasks: Run Task**, then **Serve Gov.ca.gov flat site**. The server serves
`docs/` at [http://localhost:8000](http://localhost:8000). Stop it
from the VS Code terminal with Ctrl+C.

You can also press F5 and select **Preview Gov.ca.gov flat site** under
**Run and Debug**. This starts the same server and opens the site in Microsoft Edge.

The same preview can be started from a terminal:

```sh
python3 -m http.server 8000 --directory docs
```

## Generate the sitemap

```sh
npm run sitemap
```

The offline generator reads the manifest and verifies each generated HTML
page's recorded hash. It lists absolute archive URLs in alphabetical order,
excluding pages marked `noindex` for robots or Googlebot and pages whose
canonical URL points elsewhere. Pending pages are not included. It does not
add modification dates or verify deployed URLs.

The output is `docs/sitemap.xml`. If the site exceeds 50,000 URLs or 50 MiB
per sitemap, the same file becomes an index of numbered sitemaps in `docs/`.
Generated sitemap files are managed by the command; do not edit them manually.
If a later run reports stale numbered files, review and remove those files
from both repositories separately; the archive sync does not prune files.
After syncing and publishing, advertise
`https://www.archive.gov.ca.gov/archive/gov40/sitemap.xml` in the archive
site's `robots.txt` or submit it to search engines.

## Sync the archive deployment tree

The deployable archive site lives in the sibling repository at
`../archive-gov40/_site/`. After changing generated pages or
WebP references, copy the contents of `docs/` there:

```sh
npm run sync-archive
```

This is a non-destructive overlay, not a pruning mirror. Matching files are
updated, but destination-only files remain, especially the archive's binary
`wp-content/uploads/`. It does not create a nested `docs/` directory, delete
archive-only pages, or touch other archive versions. The command rejects
symlink conflicts and verifies every copied file's SHA-256 against an unchanged
source snapshot. It makes no remote requests and does not commit, push or deploy.
Review and publish the changes from the archive repository.

## Publish with GitHub Pages

The archive is currently deployed at
[https://office-of-digital-services.github.io/gov40-site-html-flat/](https://office-of-digital-services.github.io/gov40-site-html-flat/).

In the repository's **Settings → Pages**, set **Build and deployment → Source**
to **GitHub Actions**. The Pages workflow publishes `docs/` on
pushes to `main` and can also be started manually from the **Actions** tab.
It publishes only the generated site, not the original captures.

The deployed archive is a public static site. Listed pages not yet captured
will be unavailable, and forms and other dynamic features may require services
that GitHub Pages does not provide. Some retained functionality and assets
still depend on external sites.

## Flattening rules

See the [flattening rules](guides/flattening-rules.md) for link rewriting,
asset inventories, and redirect handling.

## Archive status

The current allowlist contains 6100 URLs. The manifest records 6042 generated
pages, 6062 captures, and 49 recorded page-processing errors. Ten contest-gallery
pages have captures but no output: their rendered DOM loses interactive plugin
initialization data, so replaying those captures fails. `/feed/` remains
uncaptured because it serves RSS rather than HTML and needs a separate archival
approach.

The archive remains incomplete, and listed links can point to pages not yet
captured. The manifest records unlisted links for follow-up.
