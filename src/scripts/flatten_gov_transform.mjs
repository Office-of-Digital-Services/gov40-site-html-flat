import path from "node:path";

export const transformationVersion = "pilot-8";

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

export async function flattenCapture(page, html, sourceUrl, allowedPaths, localAssets = [], sharedParts = null) {
  const outputPath = outputPathForUrl(sourceUrl);
  const outputDirectory = path.posix.dirname(outputPath);
  const localScript = name => path.posix.relative(outputDirectory, `assets/${name}`);
  const localAssetLinks = localAssets.map(asset => [
    asset,
    path.posix.relative(outputDirectory, asset.slice(1)),
  ]);

  return page.evaluate(({ html, sourceUrl, allowedPaths, localAssetLinks, sharedParts, coreScript, manualScript }) => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const originalBase = doc.querySelector("base[href]");
    if (originalBase?.hasAttribute("target")) {
      throw new Error("A base target needs manual review.");
    }
    const base = originalBase ? new URL(originalBase.getAttribute("href"), sourceUrl).href : sourceUrl;
    originalBase?.remove();
    const allowed = new Set(allowedPaths);
    const localAssets = new Map(localAssetLinks);
    const sourcePath = new URL(sourceUrl).pathname;
    const sourceSegments = sourcePath.split("/").filter(Boolean);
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
    const replaceHeader = sharedParts && !isEmbed && sourcePath !== "/priorities-and-progress/";
    if (sharedParts && !isEmbed) {
      const replace = (selector, content) => {
        const elements = doc.querySelectorAll(selector);
        if (elements.length !== 1) {
          throw new Error(`Expected one ${selector}, found ${elements.length}; manual review is required.`);
        }
        const template = doc.createElement("template");
        template.innerHTML = content;
        elements[0].replaceWith(template.content);
      };
      if (replaceHeader) replace("body header", sharedParts.header);
      replace("body footer", sharedParts.footer);
      if (replaceHeader) {
        let removedCampaign = false;
        for (const script of doc.querySelectorAll("script[src]")) {
          const url = new URL(script.getAttribute("src"), base);
          if (["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname) &&
              url.pathname === "/wp-content/plugins/design-system-wordpress/build/campaign.js") {
            script.remove();
            removedCampaign = true;
          }
        }
        if (removedCampaign) {
          const alerts = doc.createElement("script");
          alerts.textContent = `
window.addEventListener("load", () => {
  for (const button of document.querySelectorAll("#cagov-alerts .ca-gov-close-icon")) {
    button.addEventListener("click", event => {
      document.cookie = \`cagov-alert-\${event.target.dataset.alert}=false;path=/\`;
      event.target.parentElement.parentElement.remove();
    });
  }
});`;
          doc.body.append(alerts);
        }
      }
    }
    const removed = new Set();
    const externalDependencies = new Set();
    const assets = new Set();
    const discoveries = new Set();
    const linkedPaths = new Set();
    const isGov = url => ["gov.ca.gov", "www.gov.ca.gov"].includes(url.hostname);
    const isHttp = url => ["http:", "https:"].includes(url.protocol);
    const tracker = value => /(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|siteimproveanalytics\.(?:com|io)|doubleclick\.net|analytics\.mailmunch\.co|facebook\.com\/tr(?:[/?]|$))/i.test(value);
    const assetPath = pathname => /^\/(?:wp-content|wp-includes)\//i.test(pathname) ||
      /\.(?:pdf|jpe?g|png|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|mp4|mp3|zip|docx?|xlsx?)$/i.test(pathname);
    const relativePage = pathname => {
      const target = pathname.split("/").filter(Boolean);
      let common = 0;
      while (common < sourceSegments.length && common < target.length &&
             sourceSegments[common] === target[common]) common++;
      const parts = [...Array(sourceSegments.length - common).fill(".."), ...target.slice(common)];
      return parts.length ? `${parts.join("/")}/` : "./";
    };
    const assetUrl = (value, record = true) => {
      if (!value || value.startsWith("#")) return value;
      const url = new URL(value, base);
      if (!isHttp(url) || !isGov(url)) return value;
      if (value.startsWith("/") && !value.startsWith("//") && localAssets.has(url.pathname)) {
        return localAssets.get(url.pathname) + url.search + url.hash;
      }
      if (record) assets.add(url.href);
      return url.href;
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
      if (tracker(reference) || tracker(content) ||
          (element.tagName === "SCRIPT" && /\/siteimprove\.js(?:[?#]|$)/i.test(reference)) ||
          (element.tagName === "SCRIPT" && /\/wpforms\/assets\/(?:pro\/)?js\/frontend\/analytics(?:-pro)?\.min\.js(?:[?#]|$)/i.test(reference)) ||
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
      const lastSegment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      const hasExtension = lastSegment.lastIndexOf(".") > 0 && !lastSegment.endsWith(".");
      const slashedPath = !url.pathname.endsWith("/") && !hasExtension ? `${url.pathname}/` : null;
      const listedPath = allowed.has(url.pathname) ? url.pathname :
        slashedPath && allowed.has(slashedPath) ? slashedPath : null;
      if (assetPath(url.pathname)) {
        anchor.setAttribute("href", assetUrl(value));
      } else if (listedPath) {
        linkedPaths.add(listedPath);
        anchor.setAttribute("href", relativePage(listedPath) + url.search + url.hash);
      } else {
        url.protocol = "https:";
        url.hostname = "www.gov.ca.gov";
        anchor.setAttribute("href", url.href);
        discoveries.add(url.origin + url.pathname);
      }
    }

    for (const element of doc.querySelectorAll("[src], [poster], [data-src], [data-lazy-src], link[href], object[data]")) {
      for (const attribute of ["src", "poster", "data-src", "data-lazy-src", "href", "data"]) {
        if (!element.hasAttribute(attribute) || (attribute === "href" && element.tagName !== "LINK") ||
            (attribute === "data" && element.tagName !== "OBJECT")) continue;
        const value = element.getAttribute(attribute);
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
        } else {
          const rel = (element.getAttribute("rel") || "").toLowerCase().split(/\s+/);
          const isAssetLink = element.tagName !== "LINK" ||
            rel.some(token => ["stylesheet", "icon", "apple-touch-icon", "apple-touch-icon-precomposed", "modulepreload"].includes(token)) ||
            (rel.includes("preload") && ["script", "style", "image", "font", "audio", "video"].includes(element.getAttribute("as")));
          element.setAttribute(attribute, assetUrl(value, isAssetLink));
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

    const rewriteCss = value => value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
      (whole, doubleQuoted, singleQuoted, unquoted) => {
        const url = (doubleQuoted ?? singleQuoted ?? unquoted).trim();
        if (!url || url.startsWith("#") || url.startsWith("data:")) return whole;
        const resolved = assetUrl(url);
        return resolved === url ? whole : `url("${resolved.replace(/"/g, "%22")}")`;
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
    }

    if (!isEmbed && !replaceHeader) {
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
  }, { html, sourceUrl, allowedPaths, localAssetLinks, sharedParts, coreScript: localScript("caweb-core.min.js"),
    manualScript: localScript("gov-manual.js") });
}
