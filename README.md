# Gov.ca.gov flat HTML archive

This repository continues the Gov.ca.gov archiving work started in
`cagovportal`. It keeps the URL discovery and validation artifacts alongside
the rendered HTML pages, separate from the Eleventy source repository.

## Contents

- `gov-ca-gov-links.txt` — the current filtered, sorted list of Gov.ca.gov page
  URLs. It excludes URLs under `/wp-content/` and `/wp-includes/`.
- `gov-ca-gov-no-trailing-slash.txt` — URLs from the list that do not end in a
  slash; some are truncated or otherwise need manual review.
- `gov-ca-gov-validation/` — resumable validation results and URL lists grouped
  by HTTP status. `results.json` retains redirect destinations and final
  statuses.
- `gov-ca-gov-site/` — rendered HTML for the homepage and
  `/priorities-and-progress/`. This is an initial sample, not the full archive.
- `src/scripts/validate_gov_links.mjs` — resumable HEAD-request validator.
- `src/scripts/validate_gov_links.test.mjs` — focused tests using a local curl
  stub; tests do not make network requests.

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

## Archive status

Only the two pages in `gov-ca-gov-site/` have been rendered and locally linked
so far. Other pages and assets are not yet archived; links to pages outside
that sample and assets continue to use their original remote URLs.
