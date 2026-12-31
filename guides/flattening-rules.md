# Flattening rules

`gov-ca-gov-links.txt` is the allowlist for rewriting Gov.ca.gov page links.
List membership decides whether a link becomes local, even when that page has
not yet been captured; links may therefore point to pages that will be added
later.

- Rewrite listed page links in `<a href>` and archive dropdown option values.
  On date archives, rewrite listed date links in `rel="next"` and `rel="prev"`
  metadata too. Do not make asset references such as stylesheet, script, image,
  or font URLs local until they are copied.
- Match `gov.ca.gov` and `www.gov.ca.gov` URLs by path, treating HTTP and HTTPS
  as the same site and ignoring query strings and fragments for the lookup.
  If an extensionless path has no trailing slash and is not an exact match,
  also try it with a trailing slash. Paths with a file extension are not
  changed for matching.
- Normalize Gov.ca.gov URLs that remain absolute to `https://www.gov.ca.gov`.
  This also applies to asset URLs and other URL-valued metadata; preserve their
  paths, query strings, and fragments, except for protocol-relative `href`
  values. Listed page links still become local routes.
- Rewrite Gov.ca.gov canonical link and Open Graph `og:url` metadata to
  absolute `https://www.gov40.archive.gov.ca.gov/` URLs, preserving paths,
  query strings, and fragments. Never make these metadata URLs relative.
- Replace the exact `https://www.gov.ca.gov/wp-content/uploads/` prefix in
  generated output with `https://www.gov40.archive.gov.ca.gov/wp-content/uploads/`.
  This replacement does not verify that the archive target exists.
- Rewrite only the recorded shared images in
  `gov-ca-gov-data/gov-ca-gov-archived-images.json` to their full archive URLs.
  Their image files are stored only in the sibling archive repository; the
  mapping records their source URLs and SHA-256 hashes. Preserve queries and
  fragments, and do not rewrite unrecorded assets under the same prefixes.
- Use HTTPS for links and other URL references to `ca.gov` and its subdomains,
  retaining their hostnames, paths, query strings, and fragments except for the
  Gov.ca.gov canonicalization above. Preserve protocol-relative `href` values;
  other protocol-relative references are converted.
- For a listed page, use a root-relative route to the matching page under
  the primary Gov40 `_site/` tree. Map `/` to `index.html` and `/section/page/` to
  `section/page/index.html`; omit `index.html` from links. Preserve the
  original query string and fragment in the rewritten link.
- If a Gov.ca.gov page link is not in the list, keep it as an absolute URL on
  `https://www.gov.ca.gov`, or preserve its protocol-relative `href`. This
  includes redirect sources removed from the list; the validator's redirect
  results do not implicitly add rewrite rules.
- Leave links to non-California domains and non-HTTP schemes unchanged.
- Divi AJAX pagination controls become ordinary links; their query strings and
  fragments are preserved.
- Omit the hash-pinned, metadata-only CAWeb theme stylesheet that was removed
  from the archive; retain other stylesheet versions for review.

When flattening reveals an unlisted Gov.ca.gov HTML page, check the redirect
records in `gov-ca-gov-validation/results.json` and investigate its final
target. Add confirmed new pages to the sorted, deduplicated page list; retain
the redirect records for future checks. Redirect records alone do not add
unlisted sources to the allowlist.

For a confirmed redirect from a page link to an asset or an already archived,
allowlisted page that should be rewritten during regeneration, add an exact
`sourceUrl`/`targetUrl` entry to
`gov-ca-gov-data/gov-ca-gov-redirects.json`. The runner applies only these
explicit mappings; HTTP validation results alone do not rewrite links. Page
targets must be allowlisted and have no query or fragment. The source must
match exactly, including any query or fragment.

Record Gov.ca.gov asset source URLs that have not been archived in
`gov-ca-gov-external-assets.txt` for eventual copying. Resolve relative asset references against their source
document or stylesheet URL; apply the upload prefix replacement above and
preserve queries and fragments. This includes linked documents, `srcset`, and
CSS `url()` references. Keep original captures unchanged.

Keep original rendered captures separate from rewritten output so rewriting
can be repeated without losing the source. The batch runner is a pilot rather
than a general-purpose exporter.
