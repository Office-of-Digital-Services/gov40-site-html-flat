import path from "node:path";
import { createArchivedImageRewriter } from "./archive_image_assets.mjs";
import { cssQuotedImportPattern, cssUrlPattern } from "./css_patterns.mjs";

export const transformationVersion = "pilot-24";
export const archiveCanonicalBase = "https://www.gov40.archive.gov.ca.gov/";

export const wpformsAnalyticsPaths = [
  "/wp-content/plugins/wpforms/assets/js/frontend/analytics.min.js",
  "/wp-content/plugins/wpforms/assets/pro/js/frontend/analytics-pro.min.js",
];

export function rewriteUploadUrls(value) {
  return value.replaceAll(
    "https://www.gov.ca.gov/wp-content/uploads/",
    `${archiveCanonicalBase}wp-content/uploads/`,
  );
}

export function outputPathForUrl(url) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) ||
      !["gov.ca.gov", "www.gov.ca.gov"].includes(parsed.hostname) ||
      parsed.search || parsed.hash) {
    throw new Error(`Unsupported page URL: ${url}`);
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.some(segment => segment === "." || segment === ".." ||
      /%2f|%5c/i.test(segment) || segment.includes("\\"))) {
    throw new Error(`Unsafe page path: ${parsed.pathname}`);
  }
  return path.posix.join(...segments, "index.html");
}

export async function flattenCapture(page, html, sourceUrl, allowedPaths, linkRedirects = [], localStylesheets = [], localScripts = [], archivedImages = []) {
  const outputPath = outputPathForUrl(sourceUrl);
  const localScript = name => `/assets/${name}`;
  const localStylesheetEntries = localStylesheets.map(stylesheet => {
    if (typeof stylesheet?.sourceUrl !== "string" || typeof stylesheet?.localPath !== "string" ||
        stylesheet.localPath.startsWith("/") || stylesheet.localPath.includes("\\") ||
        stylesheet.localPath.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Invalid local stylesheet entry.");
    }
    return {
      sourceUrl: stylesheet.sourceUrl,
      rootPath: `/${stylesheet.localPath}`,
      sourceSha256: stylesheet.sourceSha256,
    };
  });
  const localScriptEntries = localScripts.map(script => {
    if (typeof script?.sourceUrl !== "string" || typeof script?.localPath !== "string" ||
        script.localPath.startsWith("/") || script.localPath.includes("\\") ||
        script.localPath.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Invalid local script entry.");
    }
    return {
      sourceUrl: script.sourceUrl,
      rootPath: `/${script.localPath}`,
    };
  });

  const result = await page.evaluate(({ html, sourceUrl, allowedPaths, linkRedirects,
    localStylesheets, localScripts, coreScript, manualScript, wpformsAnalyticsPaths,
    cssUrlPattern, cssQuotedImportPattern, archiveCanonicalBase }) => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const originalBase = doc.querySelector("base[href]");
    if (originalBase?.hasAttribute("target")) {
      throw new Error("A base target needs manual review.");
    }
    const base = originalBase ? new URL(originalBase.getAttribute("href"), sourceUrl).href : sourceUrl;
    originalBase?.remove();
    const allowed = new Set(allowedPaths);
    const sourcePath = new URL(sourceUrl).pathname;
    const removed = new Set();
    const externalDependencies = new Set();
    const assets = new Set();
    const discoveries = new Set();
    const linkedPaths = new Set();
    const isGov = url => ["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname);
    const isArchive = url => [
      "archive.gov.ca.gov", "www.archive.gov.ca.gov",
      "gov40.archive.gov.ca.gov", "www.gov40.archive.gov.ca.gov",
    ].includes(url.hostname);
    const isHttp = url => ["http:", "https:"].includes(url.protocol);
    const normalizeStateUrl = value => value
      .replace(/^(?:http:)?\/\/(?=(?:[a-z0-9-]+\.)*ca\.gov(?=[:/?#]|$))/i, "https://")
      .replace(/^https:\/\/(?:www\.)?gov\.ca\.gov(?=[:/?#]|$)/i, "https://www.gov.ca.gov");
    const normalizeStateReferences = value => value.replace(
      /(^|[\s("'`])((?:https:\/\/gov\.ca\.gov|(?:http:)?\/\/(?:[a-z0-9-]+\.)*ca\.gov))(?=[:/?#\s)"'`]|$)/gi,
      (_, prefix, url) => prefix + normalizeStateUrl(url));
    const tracker = value => /(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|siteimproveanalytics\.(?:com|io)|doubleclick\.net|analytics\.mailmunch\.co|facebook\.com\/tr(?:[/?]|$))/i.test(value);
    const assetPath = pathname => /^\/(?:wp-content|wp-includes)\//i.test(pathname) ||
      /\.(?:pdf|jpe?g|png|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|mp4|mp3|zip|docx?|xlsx?)$/i.test(pathname);
    const redirectBySource = new Map();
    for (const redirect of linkRedirects) {
      if (typeof redirect?.sourceUrl !== "string" || typeof redirect?.targetUrl !== "string") {
        throw new Error("Invalid redirect table entry.");
      }
      const source = new URL(redirect.sourceUrl);
      const target = new URL(redirect.targetUrl);
      if (!isHttp(source) || !isGov(source) || !isHttp(target) || !isGov(target) ||
          redirectBySource.has(source.href)) {
        throw new Error("Invalid or duplicate redirect table entry.");
      }
      redirectBySource.set(source.href, target.href);
    }
    const localStylesheetBySource = new Map();
    for (const stylesheet of localStylesheets) {
      if (typeof stylesheet?.sourceUrl !== "string" ||
          typeof stylesheet?.rootPath !== "string" ||
          !stylesheet.rootPath.startsWith("/") || stylesheet.rootPath.startsWith("//") ||
          stylesheet.rootPath.includes("\\") ||
          localStylesheetBySource.has(new URL(stylesheet.sourceUrl).href)) {
        throw new Error("Invalid or duplicate local stylesheet entry.");
      }
      const source = new URL(stylesheet.sourceUrl);
      if (!isHttp(source) || (!isGov(source) && !isArchive(source)) ||
          !/\.css$/i.test(stylesheet.rootPath)) {
        throw new Error("Local stylesheet source must be a Gov.ca.gov CSS URL.");
      }
      localStylesheetBySource.set(source.href, stylesheet.rootPath);
    }
    const retiredCawebStyles = new Set(localStylesheets.filter(stylesheet =>
      new URL(stylesheet.sourceUrl).pathname === "/wp-content/themes/CAWeb/style.css" &&
      stylesheet.sourceSha256 === "0c214d9f0f04e6fe183ae7c22eae24db04f35ef1489581c08668374576c20e86")
      .map(stylesheet => new URL(stylesheet.sourceUrl).href));
    if (retiredCawebStyles.size) {
      for (const link of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
        const url = new URL(link.getAttribute("href"), base);
        if (!isGov(url)) continue;
        url.protocol = "https:";
        url.hostname = "www.gov.ca.gov";
        url.hash = "";
        if (retiredCawebStyles.has(url.href)) link.remove();
      }
    }
    const localScriptBySource = new Map();
    for (const script of localScripts) {
      if (typeof script?.sourceUrl !== "string" || typeof script?.rootPath !== "string" ||
          !script.rootPath.startsWith("/") || script.rootPath.startsWith("//") ||
          script.rootPath.includes("\\") ||
          localScriptBySource.has(new URL(script.sourceUrl).href)) {
        throw new Error("Invalid or duplicate local script entry.");
      }
      const source = new URL(script.sourceUrl);
      if (!isHttp(source) || (!isGov(source) && !isArchive(source))) {
        throw new Error("Local script source must be a Gov.ca.gov URL.");
      }
      localScriptBySource.set(source.href, script.rootPath);
    }
    const rootPage = pathname => `/${pathname.split("/").filter(Boolean).join("/")}${pathname === "/" ? "" : "/"}`;
    const assetUrl = (value, record = true) => {
      if (!value || value.startsWith("#")) return value;
      const url = new URL(value, base);
      if (!isHttp(url) || !isGov(url)) return normalizeStateUrl(value);
      url.protocol = "https:";
      url.hostname = "www.gov.ca.gov";
      if (record) assets.add(url.href);
      return url.href;
    };
    const localStylesheetUrl = value => {
      const source = new URL(value, base);
      if (isGov(source)) {
        source.protocol = "https:";
        source.hostname = "www.gov.ca.gov";
      } else if (isArchive(source)) {
        source.protocol = "https:";
        source.hostname = source.hostname.includes("gov40.archive.gov.ca.gov") ?
          "www.gov40.archive.gov.ca.gov" : "www.archive.gov.ca.gov";
      } else {
        return null;
      }
      const fragment = source.hash;
      source.hash = "";
      const localPath = localStylesheetBySource.get(source.href);
      return localPath ? localPath + source.search + fragment : null;
    };
    const localScriptUrl = value => {
      const source = new URL(value, base);
      if (isGov(source)) {
        source.protocol = "https:";
        source.hostname = "www.gov.ca.gov";
      } else if (isArchive(source)) {
        source.protocol = "https:";
        source.hostname = source.hostname.includes("gov40.archive.gov.ca.gov") ?
          "www.gov40.archive.gov.ca.gov" : "www.archive.gov.ca.gov";
      } else {
        return null;
      }
      const fragment = source.hash;
      source.hash = "";
      const localPath = localScriptBySource.get(source.href);
      return localPath ? localPath + source.search + fragment : null;
    };

    if (doc.querySelector('script#wp-emoji-settings[type="application/json"]') &&
        [...doc.querySelectorAll('script[type="module"]')].some(script =>
          script.textContent.includes("script#wp-emoji-settings"))) {
      for (const script of doc.querySelectorAll("script[src]")) {
        const url = new URL(script.getAttribute("src"), base);
        if (isGov(url) && url.pathname === "/wp-includes/js/wp-emoji-release.min.js") script.remove();
      }
    }

    // Archive headings and sidebar state were already injected before capture.
    if (doc.body.matches(".archive.category, .archive.tag, .archive.date")) {
      for (const script of doc.querySelectorAll("script[src]")) {
        const url = new URL(script.getAttribute("src"), base);
        if (isGov(url) && url.pathname === "/wp-content/uploads/caweb-ext/js/gov-category-archives.js") {
          if (doc.querySelectorAll("#et-main-area > .category-title").length !== 1) {
            throw new Error("The captured archive heading needs manual review.");
          }
          script.remove();
        }
      }
    }

    for (const element of [...doc.querySelectorAll("script, iframe, img, link, noscript")]) {
      const reference = element.getAttribute("src") || element.getAttribute("href") || "";
      const content = element.tagName === "NOSCRIPT" ? element.innerHTML :
        element.tagName === "SCRIPT" && !reference ? element.textContent : "";
      const source = element.tagName === "SCRIPT" && reference ? new URL(reference, base) : null;
      if (tracker(reference) || tracker(content) ||
          (source && isGov(source) && wpformsAnalyticsPaths.includes(source.pathname)) ||
          (element.tagName === "SCRIPT" && /\/siteimprove\.js(?:[?#]|$)/i.test(reference)) ||
          (element.tagName === "SCRIPT" && /ca_google_analytic|caweb_multi_ga|ca_google_tag_manager/i.test(content))) {
        removed.add(reference || `${element.tagName.toLowerCase()}:inline-tracking`);
        element.remove();
      }
    }

    for (const container of doc.querySelectorAll(".et_pb_ajax_pagination_container")) {
      if (container.querySelector(".pagination a[href], .wp-pagenavi a[href]")) {
        container.classList.remove("et_pb_ajax_pagination_container");
      }
    }

    for (const anchor of doc.querySelectorAll("a[href]")) {
      const value = anchor.getAttribute("href");
      if (!value || value.startsWith("#") || value.startsWith("?")) continue;
      const url = new URL(value, base);
      if (!isHttp(url) || !isGov(url)) continue;
      const redirectTarget = redirectBySource.get(url.href);
      if (redirectTarget) {
        const target = new URL(redirectTarget);
        if (assetPath(target.pathname)) {
          anchor.setAttribute("href", assetUrl(redirectTarget));
        } else {
          if (!allowed.has(target.pathname) || target.search || target.hash) {
            throw new Error(`Redirect target is not an allowlisted page: ${redirectTarget}`);
          }
          linkedPaths.add(target.pathname);
          anchor.setAttribute("href", rootPage(target.pathname));
        }
        continue;
      }
      const lastSegment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      const hasExtension = lastSegment.lastIndexOf(".") > 0 && !lastSegment.endsWith(".");
      const slashedPath = !url.pathname.endsWith("/") && !hasExtension ? `${url.pathname}/` : null;
      const listedPath = allowed.has(url.pathname) ? url.pathname :
        slashedPath && allowed.has(slashedPath) ? slashedPath : null;
      if (assetPath(url.pathname)) {
        const resolved = assetUrl(value);
        if (!value.startsWith("//")) anchor.setAttribute("href", resolved);
      } else if (listedPath) {
        linkedPaths.add(listedPath);
        anchor.setAttribute("href", rootPage(listedPath) + url.search + url.hash);
      } else {
        url.protocol = "https:";
        url.hostname = "www.gov.ca.gov";
        if (!value.startsWith("//")) anchor.setAttribute("href", url.href);
        discoveries.add(url.origin + url.pathname);
      }
    }

    for (const option of doc.querySelectorAll('select[name="archive-dropdown"] option[value]')) {
      const value = option.getAttribute("value");
      if (!value) continue;
      const url = new URL(value, base);
      if (isHttp(url) && isGov(url) && allowed.has(url.pathname)) {
        option.setAttribute("value", rootPage(url.pathname) + url.search + url.hash);
      }
    }

    for (const element of doc.querySelectorAll("[src], [poster], [data-src], [data-lazy-src], link[href], object[data]")) {
      for (const attribute of ["src", "poster", "data-src", "data-lazy-src", "href", "data"]) {
        if (!element.hasAttribute(attribute) || (attribute === "href" && element.tagName !== "LINK") ||
            (attribute === "data" && element.tagName !== "OBJECT")) continue;
        const value = element.getAttribute(attribute);
        const isStylesheet = element.tagName === "LINK" && attribute === "href" &&
          (element.getAttribute("rel") || "").toLowerCase().split(/\s+/).some(token =>
            token === "stylesheet" || (token === "preload" && element.getAttribute("as") === "style"));
        const isPreloadedScript = element.tagName === "LINK" && attribute === "href" &&
          (element.getAttribute("rel") || "").toLowerCase().split(/\s+/).some(token =>
            token === "modulepreload" || (token === "preload" && element.getAttribute("as") === "script"));
        const localStylesheet = isStylesheet ? localStylesheetUrl(value) : null;
        const localScriptAsset = ((element.tagName === "SCRIPT" && attribute === "src") || isPreloadedScript) ?
          localScriptUrl(value) : null;
        if (element.tagName === "SCRIPT" && /\/themes\/CAWeb\/build\/caweb-core\.min\.js(?:[?#]|$)/i.test(value)) {
          element.setAttribute(attribute, coreScript);
        } else if (element.tagName === "SCRIPT" && /\/caweb-ext\/js\/gov-manual\.js(?:[?#]|$)/i.test(value)) {
          element.setAttribute(attribute, manualScript);
        } else if (element.tagName === "IFRAME" && attribute === "src" &&
                   ["youtube.com", "www.youtube.com"].includes(new URL(value, base).hostname) &&
                   new URL(value, base).pathname.startsWith("/embed/")) {
          const video = new URL(value, base);
          video.hostname = "www.youtube-nocookie.com";
          element.setAttribute(attribute, video.href);
          removed.add("youtube:privacy-enhanced-embed");
          externalDependencies.add("YouTube privacy-enhanced video; provider telemetry may still be sent");
        } else if (localStylesheet !== null) {
          element.setAttribute(attribute, localStylesheet);
        } else if (localScriptAsset !== null) {
          element.setAttribute(attribute, localScriptAsset);
        } else {
          const rel = (element.getAttribute("rel") || "").toLowerCase().split(/\s+/);
          const isAssetLink = element.tagName !== "LINK" ||
            rel.some(token => ["stylesheet", "icon", "apple-touch-icon", "apple-touch-icon-precomposed", "modulepreload"].includes(token)) ||
            (rel.includes("preload") && ["script", "style", "image", "font", "audio", "video"].includes(element.getAttribute("as")));
          const resolved = assetUrl(value, isAssetLink);
          if (attribute !== "href" || !value.startsWith("//")) element.setAttribute(attribute, resolved);
        }
      }
    }

    const dateArchivePath = /^\/20\d\d\/(?:\d{2}\/)?(?:page\/\d+\/)?$/;
    if (dateArchivePath.test(sourcePath)) {
      for (const link of doc.querySelectorAll("link[href]")) {
        const rel = (link.getAttribute("rel") || "").toLowerCase().split(/\s+/);
        if (rel.includes("canonical") || !rel.some(value => value === "next" || value === "prev")) continue;
        const url = new URL(link.getAttribute("href"), base);
        if (isHttp(url) && isGov(url) && dateArchivePath.test(url.pathname) && allowed.has(url.pathname)) {
          link.setAttribute("href", rootPage(url.pathname) + url.search + url.hash);
        }
      }
    }

    for (const element of doc.querySelectorAll("[srcset], [data-srcset]")) {
      for (const attribute of ["srcset", "data-srcset"]) {
        if (!element.hasAttribute(attribute)) continue;
        const value = element.getAttribute(attribute);
        const rewritten = [];
        let position = 0;
        while (position < value.length) {
          while (position < value.length && /[\s,]/.test(value[position])) position++;
          if (position === value.length) break;
          const start = position;
          while (position < value.length && !/\s/.test(value[position])) position++;
          let url = value.slice(start, position);
          const trailingComma = url.endsWith(",");
          if (trailingComma) url = url.replace(/,+$/, "");
          if (!url) throw new Error("Invalid srcset candidate.");
          const descriptorStart = position;
          if (!trailingComma) {
            let depth = 0;
            while (position < value.length) {
              const character = value[position];
              if (character === "(") depth++;
              else if (character === ")") depth--;
              else if (character === "," && depth === 0) break;
              if (depth < 0) throw new Error("Invalid srcset descriptor.");
              position++;
            }
            if (depth !== 0) throw new Error("Invalid srcset descriptor.");
          }
          const descriptor = trailingComma ? "" : value.slice(descriptorStart, position).trim();
          rewritten.push(assetUrl(url) + (descriptor ? ` ${descriptor}` : ""));
          if (position < value.length && value[position] === ",") position++;
        }
        element.setAttribute(attribute, rewritten.join(", "));
      }
    }

    const rewriteCss = value => value.replace(new RegExp(cssUrlPattern, "gi"),
      (whole, doubleQuoted, singleQuoted, unquoted) => {
        const url = (doubleQuoted ?? singleQuoted ?? unquoted).trim();
        if (!url || url.startsWith("#") || url.startsWith("data:")) return whole;
        const resolved = assetUrl(url);
        return resolved === url ? whole : `url("${resolved.replace(/"/g, "%22")}")`;
      }).replace(new RegExp(cssQuotedImportPattern, "gi"), (whole, prefix, quote, url) => {
        const resolved = assetUrl(url);
        return resolved === url ? whole : `${prefix}${quote}${resolved}${quote}`;
      });
    for (const element of doc.querySelectorAll("style")) element.textContent = rewriteCss(element.textContent);
    for (const element of doc.querySelectorAll("[style]")) {
      element.setAttribute("style", rewriteCss(element.getAttribute("style")));
    }

    for (const script of doc.querySelectorAll("script:not([src])")) {
      if (script.textContent.trim() === "document.write(new Date().getFullYear())" &&
          /^\d{4}/.test(script.nextSibling?.textContent || "")) {
        script.remove();
      } else if (doc.querySelector('a.skip-link[href="#main-content"]') &&
                 script.textContent.includes("function skipTo(target)")) {
        const call = /(?:^[ \t]*)?skipTo\((['"])#main-content\1\);/gm;
        const matches = [...script.textContent.matchAll(call)];
        if (matches.length !== 1) throw new Error("The captured skip-link initializer needs manual review.");
        script.textContent = script.textContent.replace(call, "");
      }
      if (script.textContent.includes("google.translate.TranslateElement") && /\bgaTrack\s*:/.test(script.textContent)) {
        const setting = /\bgaTrack\s*:\s*true\b/g;
        if ([...script.textContent.matchAll(setting)].length !== 1) {
          throw new Error("Google Translate analytics settings need manual review.");
        }
        script.textContent = script.textContent.replace(setting, "gaTrack: false")
          .replace(/(autoDisplay\s*:\s*false,)[ \t]+(?=\r?\n)/g, "$1");
        removed.add("google-translate:gaTrack");
      }
      script.textContent = script.textContent.replace(
        /(["'`])((?:https?:\/\/(?:www\.)?gov\.ca\.gov|(?:http:)?\/\/(?:[a-z0-9-]+\.)*ca\.gov))(?=[:/?#]|\1)/gi,
        (_, quote, url) => quote + normalizeStateUrl(url));
    }

    for (const element of doc.querySelectorAll("*")) {
      for (const attribute of element.attributes) {
        if (attribute.name === "href" && attribute.value.startsWith("//")) continue;
        const normalized = normalizeStateReferences(attribute.value);
        if (normalized !== attribute.value) element.setAttribute(attribute.name, normalized);
      }
    }
    const textNodes = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_TEXT);
    while (textNodes.nextNode()) {
      const node = textNodes.currentNode;
      if (node.parentElement?.closest("script, style, textarea")) continue;
      node.nodeValue = normalizeStateReferences(node.nodeValue);
    }

    for (const element of doc.querySelectorAll("link[href], meta[content]")) {
      const rel = (element.getAttribute("rel") || "").toLowerCase().split(/\s+/);
      const attribute = element.tagName === "LINK" && rel.includes("canonical") ? "href" :
        element.tagName === "META" && (element.getAttribute("property") || "").toLowerCase() === "og:url" ?
          "content" : null;
      if (!attribute || !element.getAttribute(attribute)) continue;
      const url = new URL(element.getAttribute(attribute), base);
      if (isHttp(url) && isGov(url)) {
        element.setAttribute(attribute, new URL(
          `${url.pathname}${url.search}${url.hash}`, archiveCanonicalBase).href);
      }
    }

    const navigation = doc.querySelector("header .navigation");
    const search = doc.querySelector("header #search-box");
    const close = doc.querySelector("header #close_search");
    const toggle = doc.querySelector("header .nav-toggle");
    const isEmbed = sourcePath.endsWith("/embed/") &&
      !navigation && !search && !close && !toggle &&
      !!doc.querySelector(".wp-embed-heading a") &&
      !!doc.querySelector(".wp-embed-share-dialog-open") &&
      !!doc.querySelector(".wp-embed-share-dialog");
    if (!isEmbed && (!navigation || !search || !close || !toggle)) {
      throw new Error("Shared navigation or search is missing; manual review is required.");
    }
    if (!isEmbed) {
      navigation.id = "site-navigation";
      toggle.setAttribute("aria-controls", navigation.id);
      close.setAttribute("type", "button");
      const restoreSearch = doc.createElement("script");
      restoreSearch.textContent = `
document.addEventListener("DOMContentLoaded", () => {
  const navigation = document.querySelector("#site-navigation");
  const toggle = document.querySelector("header .nav-toggle");
  const search = document.querySelector("header #search-box");
  const close = document.querySelector("header #close_search");
  const desktop = window.matchMedia("(min-width: 1080px)");
  function layout() {
    document.querySelector("header").classList.toggle("mobile", !desktop.matches);
    navigation.classList.toggle("navigation-mobile", !desktop.matches);
    navigation.classList.toggle("hidden", !desktop.matches);
    search.classList.remove("focus-search-box");
  }
  function collapse() {
    search.classList.remove("focus-search-box");
    navigation.querySelector("a")?.focus();
  }
  layout();
  desktop.addEventListener("change", layout);
  toggle.addEventListener("click", () => search.classList.remove("focus-search-box"));
  search.addEventListener("focus", () => {
    search.classList.add("focus-search-box");
    search.style.color = "";
    search.placeholder = "Search";
  });
  close.addEventListener("click", event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    collapse();
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && search.classList.contains("focus-search-box")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      collapse();
    }
  }, true);
});`;
      doc.body.append(restoreSearch);
    }
    return {
      html: "<!DOCTYPE html>\n" + doc.documentElement.outerHTML,
      pageType: isEmbed ? "wordpress-embed" : "page",
      assets: [...assets].sort(),
      discoveries: [...discoveries].sort(),
      linkedPaths: [...linkedPaths],
      removedTracking: [...removed].sort(),
      externalDependencies: [...externalDependencies].sort(),
    };
  }, { html, sourceUrl, allowedPaths, linkRedirects,
    localStylesheets: localStylesheetEntries, localScripts: localScriptEntries,
    wpformsAnalyticsPaths, cssUrlPattern, cssQuotedImportPattern, archiveCanonicalBase,
    coreScript: localScript("caweb-core.min.js"),
    manualScript: localScript("gov-manual.js") });
  result.html = rewriteUploadUrls(result.html);
  const rewriteImages = createArchivedImageRewriter(archivedImages);
  const beforeImages = result.html;
  result.html = rewriteImages(result.html);
  result.archivedImagesApplied = result.html !== beforeImages;
  result.assets = result.assets.filter(url => rewriteImages(url) === url);
  return result;
}
