# Gov.ca.gov flat HTML archive

This repository continues the Gov.ca.gov archiving work started in
`cagovportal`. It keeps the URL discovery and validation artifacts alongside
the rendered HTML pages, separate from the Eleventy source repository.

## Contents

- `gov-ca-gov-links.txt` — the current filtered, sorted list of Gov.ca.gov page
  URLs. It excludes URLs under `/wp-content/` and `/wp-includes/`.
- `gov-ca-gov-external-assets.txt` — Gov.ca.gov assets referenced by archived
  pages that have not yet been copied locally. The initial inventory covers
  references in the two existing HTML files; nested and runtime dependencies
  still need inspection.
- `gov-ca-gov-no-trailing-slash.txt` — URLs from the list that do not end in a
  slash; some are truncated or otherwise need manual review.
- `gov-ca-gov-validation/` — resumable validation results and URL lists grouped
  by HTTP status. `results.json` retains redirect destinations and final
  statuses.
- `gov-ca-gov-site/` — rendered HTML for the homepage and
  `/priorities-and-progress/`. This is an initial sample, not the full archive.
- `gov-ca-gov-captures/` — original rendered captures for a pilot batch,
  kept separate from the rewritten site. These are not ready-to-serve pages
  and can contain the source site's production tracking code.
- `gov-ca-gov-manifest.json` — pilot capture provenance and pending output
  status; the manifest format is not yet finalized.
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

## Preview locally

With Python 3 installed, open the VS Code Command Palette and choose
**Tasks: Run Task**, then **Serve Gov.ca.gov flat site**. The server serves
`gov-ca-gov-site/` at [http://localhost:8000](http://localhost:8000). Stop it
from the VS Code terminal with Ctrl+C.

You can also press F5 and select **Preview Gov.ca.gov flat site** under
**Run and Debug**. This starts the same server and opens the site in Chrome.

The same preview can be started from a terminal:

```sh
python3 -m http.server 8000 --directory gov-ca-gov-site
```

## Flattening rules

`gov-ca-gov-links.txt` is the allowlist for rewriting Gov.ca.gov page links.
List membership decides whether a link becomes local, even when that page has
not yet been captured; links may therefore point to pages that will be added
later.

- Rewrite listed page links in `<a href>` only. Do not make asset references
  such as stylesheet, script, image, or font URLs local until they are copied.
- Match `gov.ca.gov` and `www.gov.ca.gov` URLs by path, treating HTTP and HTTPS
  as the same site and ignoring query strings and fragments for the lookup.
- For a listed page, use a relative route to the matching page under
  `gov-ca-gov-site/`. Map `/` to `index.html` and `/section/page/` to
  `section/page/index.html`; omit `index.html` from links. Preserve the
  original query string and fragment in the rewritten link.
- If a Gov.ca.gov page link is not in the list, keep it as an absolute URL on
  `https://www.gov.ca.gov`. This includes redirect sources removed from the
  list; the validator's redirect results do not implicitly add rewrite rules.
- Leave links to other domains and non-HTTP schemes unchanged.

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
can be repeated without losing the source. These rules are documented policy;
the general batch rewriter/exporter has not been implemented yet.

## Archive status

Only the two pages in `gov-ca-gov-site/` have been rendered and locally linked
so far. Other pages and assets are not yet archived; links to pages outside
that sample and assets continue to use their original remote URLs.

The first ten prototype URLs and the existing Priorities page have separate
rendered captures. Their flattened output is still pending. Checking a newly
discovered link returned HTTP 403, so further discovery checks were stopped.
