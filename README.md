# Gov.ca.gov flat HTML archive

Repository:
[https://github.com/Office-of-Digital-Services/gov40-site-html-flat](https://github.com/Office-of-Digital-Services/gov40-site-html-flat)

This repository continues the Gov.ca.gov archiving work started in
`cagovportal`. It keeps the URL discovery and validation artifacts alongside
the rendered HTML pages, separate from the Eleventy source repository.

## Contents

- `gov-ca-gov-links.txt` — the current filtered, sorted list of Gov.ca.gov page
  URLs. It excludes URLs under `/wp-content/` and `/wp-includes/`.
- `gov-ca-gov-external-assets.txt` — Gov.ca.gov assets referenced by archived
  pages that have not yet been copied locally, recorded by source URL.
  Some uploads now point to the external archive instead; nested and runtime
  dependencies still need further inspection.
- `gov-ca-gov-data/` — generated JSON manifests, redirect and CSS mappings,
  upload verification, and WebP provenance/checkpoints. These records are
  separate from the published pages and HTTP validation results.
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

Run the script tests with `npm test`. Review generated files, manifest changes,
and the asset inventory after each batch.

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
remain in the external asset inventory. External stylesheets such as Google
Search are not copied.

### Vendor linked JS and CSS in batches

The batch vendor scans generated HTML, captures Gov.ca.gov-hosted scripts and
stylesheets, follows Gov.ca.gov CSS imports, and rewrites their HTML/CSS
references to relative local paths. It leaves third-party scripts and
stylesheets external. CSS images, fonts, and other non-code dependencies are
not copied; Gov.ca.gov dependencies found in stylesheets remain absolute live
URLs and are added to the external-assets inventory.

```sh
npm run vendor-assets -- --limit 100
```

Pass `--type js` or `--type css` to select one asset type. Remote requests are
spaced at least two seconds apart to reduce load on the source site.
The first run scans the current `docs/` pages and checkpoints references in
`gov-ca-gov-data/gov-ca-gov-assets-manifest.json`; later batches reuse that
inventory. Pass `--refresh` to rebuild it after adding or changing generated
pages. Repeat the command until `remainingDirectAssets` is zero. Review
`unresolvedAssets` and `gov-ca-gov-data/gov-ca-gov-assets-report.json` for
Gov.ca.gov assets that return 404; these stay external for manual follow-up.
HTTP 403/429 and connection failures stop a batch and are recorded under
`failures`. Each batch preserves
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

## Verify archived upload files

The sibling repository `../archive-gov-ca-gov-site/` is the expected binary
source. Uploads are read from its `archive/gov40/wp-content/uploads/` directory;
keep that checkout next to this repository. Run the following after generating
or updating pages:

```sh
node src/scripts/verify_uploads.mjs
```

The script scans generated HTML, including responsive image candidates, social
media images, and linked documents, and follows locally available upload
stylesheets. It reads the archive files in place and records their SHA-256
hashes without copying, modifying or deleting binaries. A missing archive
uploads directory is an error, not an empty successful scan. The
`gov-ca-gov-data/gov-ca-gov-upload-verification.json` report lists
source directory, matches, missing files, references only in the existing
inventory, and stylesheets that could not be inspected locally.

This is a static first pass, not proof that other uploads are unused. External
stylesheets, JavaScript-generated paths, runtime requests, CSS parsing edge
cases, uncaptured pages, and image variants not explicitly referenced need
additional review. Original captures are not scanned because they may include
removed production tracking. Re-run verification as the archive grows and
test the archive before removing files. Verification does not rewrite pages
or confirm remote deployment. Upload verification, offline audits and WebP
processing do not use or recreate the retired `imagework/` folder.

### WebP processing

The original single-page `npm run webp` pilot is disabled; use the display-only
year batch below after reviewing the current archive. An offline audit of
generated HTML restored original homepage and 2019 image references in
non-display contexts and recovered missing originals from verified local Git
blobs. Existing WebPs were retained; runtime dependencies were not exhaustively
audited. The historical 2019 report records the audit and restored files.

Eligible JPEG and PNG uploads are converted with Sharp at quality 50,
effort 6 and alphaQuality 50, with lossless, nearLossless and smartSubsample
disabled and force enabled. EXIF orientation is applied; dimensions,
transparency, frame counts and decoding are checked locally. Fully opaque
alpha channels may be omitted by the WebP encoder. Outputs use
collision-safe names such as `photo.jpg.webp` in
`archive/gov40/wp-content/uploads/`. Original captures are untouched.
`gov-ca-gov-data/gov-ca-gov-webp.json` records image hashes, sizes and mapping
provenance.
Regeneration reapplies display-only mappings to display references; it refuses
to apply any unaudited older mappings that would rewrite non-display references.

### Convert and remove a year's original images

```sh
npm run webp-year -- --year 2019
```

This resumable offline batch considers only JPG/JPEG/PNG uploads under the
selected upload folder referenced by generated-page images, picture sources,
video posters, inline CSS or locally available linked stylesheets. For year
folders, select a four-digit year such as `2019`. The `slider-assets` group
selects both `slider/` and `slider4/` in one batch:

```sh
npm run webp-year -- --year slider-assets
```

Unreferenced or metadata-only files are not converted. Apple touch icons,
favicons, mask icons, and linked web-manifest
icons are protected even if also displayed on the page. A linked manifest
that cannot be inspected locally stops the batch. CSS and dynamic references
are heuristic; inaccessible external stylesheets and unexecuted scripts are
not a complete display audit.

It creates at most **1,000,000,000 bytes (1 GB)** of new WebP files
per batch; existing WebPs, original-file deletions and HTML changes do not
count. It checks each encoded size before writing, so it stops before the
next new file would exceed the limit. It then completes reference updates and
safe deletions for the current batch, and pauses for review and commit/push.
A single WebP larger than the limit is reported and its original retained.
If it fits a full 1 GB batch but not the remaining allowance, it is left
pending for the next batch.
The cap covers this batch only, not uncommitted changes from other work.

After reviewing and committing/pushing the batch, explicitly start the next:

```sh
npm run webp-year -- --year 2019 --next-batch
```

Each next batch has its own numbered report. An interrupted batch must first
be resumed without `--next-batch`; only a completed batch paused at the limit
can start another. A per-file reservation is checkpointed before creation,
so resuming after interruption cannot reset its byte count.

The batch uses the same Sharp options as the homepage pilot, without visual
comparisons. A WebP must be strictly smaller; otherwise the original and its
references remain unchanged. Conversion failures are recorded and originals
are kept. Existing WebP files are never recompressed or overwritten with
different bytes. PDF, SVG, GIF, existing WebP and other upload types are not
deleted.

The runner updates display references in generated HTML and local CSS only.
For each changed file in `docs/`, it also updates the matching HTML or CSS
file in `archive/gov40/` in the archive repository. The archive copy must
already exist and match the original `docs/` file; a missing or different
copy stops the batch for review before either copy is rewritten. Any WebPs
already created are retained in the checkpoint for resumption. Interrupted
updates can be resumed even if only one copy was written. An unfinished batch
created before these archive-copy safeguards must be reviewed before resuming.
Icon links, social metadata, downloadable links, scripts, and other non-display
references are not rewritten. If an image is used both on-page and elsewhere,
the displayed reference can use WebP while the original is retained for the
other use. An `<a href>` is also changed when it points to the same image as a
nested displayed `<img>`; standalone download links and metadata remain
unchanged. Relative CSS image URLs are resolved against the stylesheet source.
Unresolved literal filename references, including references in archive-only
pages and other local deployment files, prevent deletion of the corresponding
original.
Before deleting a successful original, the runner verifies its pinned WebP
hash, smaller size, unchanged reference files and matching committed blob in
the archive repository's local `HEAD`. It does not verify a remote backup.

`gov-ca-gov-data/gov-ca-gov-webp-2019.json` checkpoints conversions,
changed-file hashes, deletions, errors and exceptions. Re-run the same command to resume.
`.gov-ca-gov-webp.lock` prevents concurrent year batches; do not run other
archive transformations concurrently. After an abrupt termination, inspect the
lock's PID and remove the lock only after confirming that process has stopped.
The generated upload-verification report is marked stale; rerun
`node src/scripts/verify_uploads.mjs` after completion for a fresh inventory.

The runner does not commit, push or publish anything. Deploy the new WebP
files before publishing the rewritten pages. Background runs remain attached
to the current Copilot session and stop if the session shuts down.

### Audit upload dependencies offline

Create a scenario JSON file listing the pages and optional interactions to
exercise. For example:

```json
{
  "pages": [
    { "path": "/" },
    { "path": "/priorities-and-progress/", "actions": [
      { "type": "press", "key": "Tab" }
    ] }
  ],
  "viewports": [
    { "width": 375, "height": 812 },
    { "width": 1440, "height": 900 }
  ]
}
```

Actions may be `press` with a Playwright keyboard `key` or `click` with a CSS
`selector`. The browser scrolls each page, up to 30 viewport heights. Omit
`viewports` to use the two sizes above. Then run:

```sh
node src/scripts/audit_upload_dependencies.mjs --scenario audit-scenario.json --output audit-results.json
```

The output must not already exist. Replay reads uploads from the sibling archive
repository, just like verification and WebP processing; the former
`--uploads original|verified` option is no longer supported. The report records
the archive source directory, requested URLs, upload hashes and archive
presence, failed actions and page errors, blocked external requests, and
whether scrolling reached the bottom. Loaded and inline scripts are hashed and
flagged with heuristic image-related signals for manual review; blocked scripts
cannot be inspected this way. It also checks the previous verification
report's stylesheets for upload references and records missing and inventory-only
entries. It never copies or deletes uploads.

The browser runs offline. External dependencies are blocked unless supplied as
reviewed local copies. An optional JSON cache manifest passed with
`--cache-manifest FILE` is an array of entries:

```json
[
  {
    "url": "https://example.com/style.css",
    "path": "style.css",
    "sha256": "<64 lowercase hex characters>"
  }
]
```

The URL must match exactly, including its query string, but without a fragment;
the path is relative to the manifest's directory, outside the retired
`imagework/` folder. Calculate each SHA-256 from the
reviewed file. The runner checks hashes and never downloads dependencies.
Imported cached stylesheets are followed; inaccessible stylesheets remain
explicitly unresolved. Do not cache or replay production tracking.

This is an audit aid, not a complete simulation: blocked scripts can change page
behavior, CSS parsing is heuristic, and only selected pages, viewports, and
actions are exercised. Review client code and unresolved dependencies, test
additional interactions, and check the actual staged Azure deployment before
excluding files. A reported missing upload or blocked dependency needs review;
it is not silently treated as a successful request.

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

## Sync the archive deployment tree

The deployable archive site lives in the sibling repository at
`../archive-gov-ca-gov-site/archive/gov40/`. After changing generated pages or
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
- Normalize Gov.ca.gov URLs that remain absolute to `https://www.gov.ca.gov`.
  This also applies to asset URLs and URL-valued metadata; preserve their paths,
  query strings, and fragments, except for protocol-relative `href` values.
  Listed page links still become local routes.
- Replace the exact `https://www.gov.ca.gov/wp-content/uploads/` prefix in
  generated output with `https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/`.
  This replacement does not verify that the archive target exists.
- Use HTTPS for links and other URL references to `ca.gov` and its subdomains,
  retaining their hostnames, paths, query strings, and fragments except for the
  Gov.ca.gov canonicalization above. Preserve protocol-relative `href` values;
  other protocol-relative references are converted.
- For a listed page, use a relative route to the matching page under
  `docs/`. Map `/` to `index.html` and `/section/page/` to
  `section/page/index.html`; omit `index.html` from links. Preserve the
  original query string and fragment in the rewritten link.
- If a Gov.ca.gov page link is not in the list, keep it as an absolute URL on
  `https://www.gov.ca.gov`, or preserve its protocol-relative `href`. This
  includes redirect sources removed from the list; the validator's redirect
  results do not implicitly add rewrite rules.
- Leave links to non-California domains and non-HTTP schemes unchanged.
- Divi AJAX pagination controls become ordinary links; their query strings and
  fragments are preserved.

When flattening reveals an unlisted Gov.ca.gov HTML page, check the redirect
records in `gov-ca-gov-validation/results.json` and investigate its final
target. Add confirmed new pages to the sorted, deduplicated page list; retain
the redirect records for future checks. Redirect records alone do not add
unlisted sources to the allowlist.

For a confirmed redirect from a page link to an asset that should be rewritten
during regeneration, add an exact `sourceUrl`/`targetUrl` entry to
`gov-ca-gov-data/gov-ca-gov-redirects.json`. The runner applies only these
explicit mappings; HTTP validation results alone do not rewrite links.

Record Gov.ca.gov asset source URLs in `gov-ca-gov-external-assets.txt` for
eventual copying. Resolve relative asset references against their source
document or stylesheet URL; apply the upload prefix replacement above and
preserve queries and fragments. This includes linked documents, `srcset`, and
CSS `url()` references. Keep original captures unchanged.

Keep original rendered captures separate from rewritten output so rewriting
can be repeated without losing the source. The batch runner is a pilot rather
than a general-purpose exporter.

## Archive status

The current allowlist contains 6100 URLs. The manifest records 6042 generated
pages, 6062 captures, and 49 recorded page-processing errors. Ten contest-gallery
pages have captures but no output: their rendered DOM loses interactive plugin
initialization data, so replaying those captures fails. `/feed/` remains
uncaptured because it serves RSS rather than HTML and needs a separate archival
approach.

The archive remains incomplete, and listed links can point to pages not yet
captured. The manifest records unlisted links for follow-up.
