# Upload verification and WebP processing

## Verify archived upload files

The sibling repository `../archive-gov-ca-gov-site/` is the expected binary
source. Uploads are read from its `archive/gov40/wp-content/uploads/` directory;
keep that checkout next to this repository. Run the following after generating
or updating pages:

```sh
node src/scripts/verify_uploads.mjs
```

The script scans generated HTML, including responsive image candidates, social
media images, and linked documents. It follows mapped local stylesheets after
checking their recorded hashes, plus locally available upload stylesheets.
It reads the archive files in place and records their SHA-256
hashes without copying, modifying or deleting binaries. A missing archive
uploads directory is an error, not an empty successful scan. The
`gov-ca-gov-data/gov-ca-gov-upload-verification.json` report lists
source directory, matches, missing files, references only in the existing
inventory, external stylesheets, and missing mapped local stylesheets.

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

If the checkout moves to another machine or directory, first ensure the
sibling archive is the intended copy. Add `--rebind-uploads` when resuming an
unfinished batch, or combine it with `--next-batch` for a paused batch:

```sh
npm run webp-year -- --year 2019 --rebind-uploads
npm run webp-year -- --year 2019 --next-batch --rebind-uploads
```

For an unfinished batch, relocation checks recorded image hashes and any
scanned reference-file snapshot before rebinding. Pending originals are
checked against the new archive's Git backup during processing. The old path
is retained as provenance; a mismatch stops the batch for review.

The batch uses the same Sharp options as the homepage pilot, without visual
comparisons. A WebP must be strictly smaller; otherwise the original and its
references remain unchanged. Conversion failures are recorded and originals
are kept. Existing WebP files are never recompressed or overwritten with
different bytes. PDF, SVG, GIF, existing WebP and other upload types are not
deleted.
Never convert animated GIFs into WebP.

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

### Gov39 WebP batches

The Gov39 runner uses the same encoder, 1 GB batch limit, resumable checkpoints,
Git-backup checks, display-only rewriting and conservative deletion safeguards.
It operates directly on the sibling archive repository's `archive/gov39/`
tree; it does not change `docs/` or the Gov40 reports. For example:

```sh
npm run webp-gov39 -- --year 2017
```

Select one four-digit uploads year at a time. Inspect references without
writing files before running a batch:

```sh
npm run webp-gov39 -- --year 2017 --inspect
```

For displayed images under `wp-content/themes/`, use `--year site-assets`
instead. Icons remain protected. Other local image locations are reported for
review rather than assumed to be safe to convert.

For full-size JPG/PNG targets linked from thumbnails, use `--gallery`:

```sh
npm run webp-gov39 -- --year 2017 --gallery --inspect
npm run webp-gov39 -- --year 2017 --gallery
```

Only image links containing an image are included; links with a `download`
attribute and text-only download links are left alone. Metadata and other
non-display references are not rewritten. Gallery reports use a separate
`gov-ca-gov-webp-gov39-gallery-` prefix; add `--gallery --next-batch` when
continuing a paused gallery batch.

Review and commit/push a
completed, size-limited batch before explicitly starting the next one:

```sh
npm run webp-gov39 -- --year 2017 --next-batch
```

For an explicitly approved unattended run across all upload years:

```sh
npm run webp-gov39-all
```

Add `-- --gallery` to run the gallery selection across all upload years.
This automatically continues at the 1 GB per-batch checkpoints without
reviewing or committing, so the total uncommitted changes may exceed 1 GB.
It stops on errors or failed images; retained originals and other exceptions
remain in each report for review. Rerunning skips completed years and resumes
unfinished ones. It does not process `site-assets`, commit, push or deploy.
Do not run another WebP or archive transformation concurrently. The all-years
coordinator uses `.gov-ca-gov-webp-gov39-all.lock`; after an abrupt termination,
check that its PID has stopped before removing a stale lock.

The checkpoint is `gov-ca-gov-data/gov-ca-gov-webp-gov39-2017.json`, with
numbered reports for later batches. The same lock protects Gov39 and Gov40
batches. Resume an interrupted batch without `--next-batch`; relocation of an
unfinished Gov39 batch requires manual review.

Only locally archived JPG, JPEG and PNG files in the selected upload year or
themes group are candidates. The selection report records external image
references, other local image references, missing selected images and unresolved
stylesheets; it does not download them. Absolute live Gov.ca.gov URLs are not assumed to be Gov39
uploads. GIFs are never converted. Original files are deleted only after a
smaller, verified WebP exists, the original matches a Git `HEAD` blob, and
the scanned Gov39 text files contain no remaining references. Uncommitted or
changed originals are retained. Git `HEAD` is a local backup, not proof of a
remote backup.

The dependency scan is static and limited to Gov39: unresolved external
stylesheets, runtime-generated references and references from other archive
trees may be missed. Review the report and archive before running a batch;
the runner does not guarantee every displayed image is discoverable or that
the resulting site has been visually verified.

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
