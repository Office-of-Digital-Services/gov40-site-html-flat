# Agent guidance

## Project

This repository is building a flat HTML archive of Gov.ca.gov. Generate Gov40
output in the sibling `archive-gov40/_site/` tree and sync it to the Legacy
Archive as described in `README.md`. The archive is incomplete. Read `README.md` for the repository
layout, link-rewriting rules, validation commands, and local preview.

Use the browser to inspect rendered source pages and verify interactions where
useful. Preserve working behavior and accessibility when flattening; a rendered
HTML capture alone may not include the JavaScript needed for interactive
elements. The existing homepage and Priorities page have a locally restored
search interaction; do not overwrite it when recapturing or regenerating pages.

Keep original rendered captures separate from rewritten output so transformations
can be repeated without losing the source. The batch runner is a pilot, not a
general exporter; do not assume existing output is an untouched capture.

## Links and external assets

Use `gov-ca-gov-links.txt` as the allowlist for relative internal page links,
following the matching and rewriting rules in `README.md`. Apply those rules
even when the listed destination has not yet been captured.

When flattening reveals an unlisted Gov.ca.gov HTML page, check the recorded
redirects in `gov-ca-gov-validation/results.json` and investigate the final
target before adding a new page. Add confirmed new page URLs to the sorted,
deduplicated list; do not mistake an asset or an already-listed redirect target
for a new page. Preserve the redirect records for future checks. The recorded
redirects do not themselves make an unlisted source eligible for local link
rewriting; follow the existing allowlist rules.

Keep `gov-ca-gov-external-assets.txt` as a sorted, deduplicated inventory of
Gov.ca.gov assets referenced by the archived pages but not yet archived
locally. Include linked documents and assets used by the pages, such as images,
stylesheets, scripts, and fonts, including dependencies found in stylesheets or
at runtime. Preserve URL queries and fragments. Add newly discovered references
as pages are processed; investigate ambiguous references instead of classifying
unlisted HTML pages as assets. Do not include production tracking removed from
the output.

Keep asset references pointing to their existing locations until the assets
are copied and link updates are requested. An exception is the requested
replacement of the exact `https://www.gov.ca.gov/wp-content/uploads/` prefix
with `https://www.archive.gov.ca.gov/archive/gov40/wp-content/uploads/`;
archive targets have not all been verified. In flattened output, resolve
relative Gov.ca.gov asset references against their source document or
stylesheet URL and use the resulting absolute live URL. This includes
root-relative paths, linked documents, `srcset`, and CSS `url()` references;
preserve queries and fragments. Do not change the original captures.

The pilot inventory is not yet a complete inventory of nested or runtime
dependencies.

## Batch scope

Offset-based batches select entries in `gov-ca-gov-links.txt` whose URL paths
do not start with `/20`, `/category/`, `/tag/`, or `/newsroom/page/`. The `/20`
rule also excludes date archive folders. See `README.md` for other batch modes.

The list includes special cases such as `/serp/`, other paginated paths,
`/feed/`, and embeds. Inspect and record exceptions instead of assuming every
URL is a conventional HTML page. Work in manageable batches and preserve
existing changes. The contest-gallery rendered DOM loses plugin initialization
data during capture; do not publish those captures as working interactive pages
without addressing and verifying that replay issue. `/feed/` returns RSS.

## Agent-managed updates

The pilot runner and `gov-ca-gov-data/gov-ca-gov-manifest.json` record capture
and output provenance and verification status. See `README.md` for batch
commands and their limitations. The format is not finalized. The runner records unlisted
links but does not investigate them or add them to the list. Keep existing HTTP
validation results in `gov-ca-gov-validation/results.json` as the source for
their recorded status and redirect information. The runner's automated checks
do not replace visual, page-specific, accessibility, or comprehensive
tracking review.

Compare shared headers and footers before assigning variant identifiers; account
for page-specific differences such as active navigation. Treat fingerprints as
aids to identifying candidates, not proof that replacement is safe. Before a
batch update, check for changes since the recorded output hash and resolve
conflicts rather than overwriting them. Record only transformations and checks
actually performed, and retain errors and exceptions for follow-up.

## Production analytics and external services

Remove production analytics and tracking as part of flattening, including
applicable scripts, tracking pixels, noscript fallbacks, and analytics-specific
resource hints. Check rendered pages and network requests as well as HTML; do
not assume a short list of providers is exhaustive. Preserve original captures.

Do not treat every external resource as analytics. Search, translation, fonts,
images, and other dependencies can serve functional or visual purposes; assess
them separately and retain working behavior unless a change is requested.
Record removed tracking and remaining external dependencies as useful metadata.
The pilot has an approved exception for locally cleaned, hash-pinned copies of
mixed-purpose scripts where accessibility behavior would otherwise be lost.
Review source changes before updating the cleaner.
Privacy-enhanced YouTube embeds can still send provider telemetry; record that
external dependency rather than claiming the page is tracking-free.

## Verification

For affected pages, inspect the output and exercise relevant links and
interactions in a browser, including keyboard behavior where applicable. Check
that removed trackers do not make requests, and identify any remaining external
dependencies. Run focused existing tests when changing scripts; the link
validator tests use `node --test src/scripts/validate_gov_links.test.mjs`.
Do not run multiple link validators concurrently; see `README.md` for its
checkpointing and stop conditions.
