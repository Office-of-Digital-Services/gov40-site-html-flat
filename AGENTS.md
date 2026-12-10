# Agent guidance

## Project

This repository is building a flat HTML archive of Gov.ca.gov. Keep the
generated flat HTML in `gov-ca-gov-site/` in the repository. The archive is
currently a sample, not the full site. Read `README.md` for the repository
layout, link-rewriting rules, validation commands, and local preview.

Use the browser to inspect rendered source pages and verify interactions where
useful. Preserve working behavior and accessibility when flattening; a rendered
HTML capture alone may not include the JavaScript needed for interactive
elements. The existing homepage and Priorities page have a locally restored
search interaction; do not overwrite it when recapturing or regenerating pages.

Keep original rendered captures separate from rewritten output so transformations
can be repeated without losing the source. A general capture and batch rewriting
pipeline is not yet implemented; do not assume the existing output is an
untouched source capture.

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
are copied and link updates are requested. In flattened output, resolve
relative Gov.ca.gov asset references against their source document or
stylesheet URL and use the resulting absolute live URL. This includes
root-relative paths, linked documents, `srcset`, and CSS `url()` references;
preserve queries and fragments. Do not change the original captures.

The initial inventory covers Gov.ca.gov asset references found directly in the
two existing HTML files; it is not yet a complete inventory of nested or
runtime dependencies.

## Prototype scope

Before scaling to the full page list, use the non-article and non-listing URLs
as a prototype. For this pass, select entries in `gov-ca-gov-links.txt` whose
URL paths do not start with `/20`, `/category/`, `/tag/`, or `/newsroom/page/`.
This produced 61 URLs from the current list; derive the selection from the list
rather than relying on the count remaining fixed. The `/20` rule also excludes
date archive folders.

The prototype includes special cases such as `/serp/`, other paginated paths,
`/feed/`, and embeds. Inspect and record exceptions instead of assuming every
URL is a conventional HTML page. Work in manageable batches and preserve
existing changes.

## Agent-managed updates

The intended workflow is to track page-level provenance and update status in
metadata so agents can select and verify batches safely. The pilot manifest is
`gov-ca-gov-manifest.json`; it records the first batch of captures in
`gov-ca-gov-captures/`, but their output and verification remain pending. The
manifest format is not finalized, and capture and rewriting tooling has not
been implemented. Pilot these on representative prototype pages before
scaling. Useful fields include source URL, output path, capture status and date,
capture and output hashes, header and footer variant identifiers, applied
transformation versions, and review or verification status. Keep existing HTTP
validation results in `gov-ca-gov-validation/results.json` as the source for
their recorded status and redirect information.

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

## Verification

For affected pages, inspect the output and exercise relevant links and
interactions in a browser, including keyboard behavior where applicable. Check
that removed trackers do not make requests, and identify any remaining external
dependencies. Run focused existing tests when changing scripts; the link
validator tests use `node --test src/scripts/validate_gov_links.test.mjs`.
Do not run multiple link validators concurrently; see `README.md` for its
checkpointing and stop conditions.
