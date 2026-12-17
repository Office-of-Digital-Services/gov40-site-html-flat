import { parse } from "parse5";
import { uploadPath } from "./verify_uploads.mjs";

function mapValue(value, base, paths) {
  const decoded = value.replaceAll("&amp;", "&");
  const upload = uploadPath(decoded, base);
  if (!upload || !/\.(?:jpe?g|png)$/i.test(upload.path)) return { value, path: null };
  if (!paths?.has(upload.path)) return { value, path: upload.path };
  return { value: value.replace(/\.(jpe?g|png)(?=[?#]|$)/i, ".$1.webp"), path: upload.path };
}

function mapSrcset(value, base, paths, found) {
  let position = 0, output = "";
  while (position < value.length) {
    const separators = /^[\s,]*/.exec(value.slice(position))[0];
    output += separators;
    position += separators.length;
    if (position === value.length) break;
    const token = /^[^\s]+/.exec(value.slice(position))[0];
    const trailing = /,+$/.exec(token)?.[0] || "";
    const candidate = token.slice(0, token.length - trailing.length);
    const mapped = mapValue(candidate, base, paths);
    if (mapped.path) found.add(mapped.path);
    output += mapped.value + trailing;
    position += token.length;
    if (trailing) continue;
    const descriptor = /^[^,]*/.exec(value.slice(position))[0];
    output += descriptor;
    position += descriptor.length;
  }
  return output;
}

function nestedImagePaths(node, base) {
  const found = new Set();
  const walk = current => {
    if (current.tagName === "img") {
      const attrs = new Map((current.attrs || []).map(attr => [attr.name, attr.value]));
      for (const name of ["src", "data-src", "data-lazy-src"]) {
        const item = uploadPath((attrs.get(name) || "").replaceAll("&amp;", "&"), base);
        if (item && /\.(?:jpe?g|png)$/i.test(item.path)) found.add(item.path);
      }
      for (const name of ["srcset", "data-srcset"]) {
        if (attrs.has(name)) mapSrcset(attrs.get(name), base, new Set(), found);
      }
    }
    for (const child of current.childNodes || []) walk(child);
  };
  walk(node);
  return found;
}

export function processDisplayCss(text, base, paths = new Set()) {
  const found = new Set();
  const rewritten = text.replace(/url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^)])*))\s*\)/gi,
    (whole, double, single, bare) => {
      const value = (double ?? single ?? bare).trim();
      if (!value || value.startsWith("#") || value.startsWith("data:")) return whole;
      const mapped = mapValue(value, base, paths);
      if (mapped.path) found.add(mapped.path);
      return mapped.value === value ? whole : whole.replace(value, mapped.value);
    });
  return { text: rewritten, paths: found };
}

export function processDisplayHtml(html, sourceUrl, paths = new Set()) {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const found = new Set(), icons = new Set(), stylesheets = [], manifests = [];
  const replacements = [];
  const walk = (node, inPicture = false) => {
    const tag = node.tagName;
    const attrs = new Map((node.attrs || []).map(attr => [attr.name, attr.value]));
    const locations = node.sourceCodeLocation?.attrs || {};
    const replaceAttr = (name, transform) => {
      const location = locations[name];
      if (!location) return;
      const original = html.slice(location.startOffset, location.endOffset);
      const match = /^([^\s=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))$/.exec(original);
      if (!match) throw new Error(`Cannot safely inspect ${tag} ${name} attribute`);
      const value = match[3] ?? match[4] ?? match[5];
      const replacement = transform(value);
      if (value !== replacement) {
        const quote = match[3] !== undefined ? '"' : match[4] !== undefined ? "'" : "";
        replacements.push({ start: location.startOffset, end: location.endOffset,
          text: `${match[1]}${match[2]}${quote}${replacement}${quote}` });
      }
    };
    const single = value => {
      const mapped = mapValue(value, sourceUrl, paths);
      if (mapped.path) found.add(mapped.path);
      return mapped.value;
    };
    const set = value => mapSrcset(value, sourceUrl, paths, found);
    const css = value => {
      const result = processDisplayCss(value, sourceUrl, paths);
      for (const item of result.paths) found.add(item);
      return result.text;
    };
    if (tag === "img" || (tag === "input" && attrs.get("type")?.toLowerCase() === "image")) {
      for (const attr of ["src", "data-src", "data-lazy-src"]) replaceAttr(attr, single);
      for (const attr of ["srcset", "data-srcset"]) replaceAttr(attr, set);
    }
    if (tag === "source" && inPicture) {
      for (const attr of ["srcset", "data-srcset"]) replaceAttr(attr, set);
    }
    if (tag === "video") replaceAttr("poster", single);
    if (tag === "a" && attrs.has("href")) {
      const linked = mapValue(attrs.get("href"), sourceUrl, paths);
      const displayed = nestedImagePaths(node, sourceUrl);
      if (linked.path && displayed.has(linked.path)) replaceAttr("href", single);
    }
    replaceAttr("style", css);
    if (tag === "style" && node.sourceCodeLocation?.startTag && node.sourceCodeLocation?.endTag) {
      const start = node.sourceCodeLocation.startTag.endOffset, end = node.sourceCodeLocation.endTag.startOffset;
      const original = html.slice(start, end);
      const rewritten = css(original);
      if (original !== rewritten) replacements.push({ start, end, text: rewritten });
    }
    if (tag === "link" && attrs.has("href")) {
      const rel = (attrs.get("rel") || "").toLowerCase().split(/\s+/);
      if (rel.some(value => value === "icon" || value.startsWith("apple-touch-icon") || value === "mask-icon")) {
        const item = uploadPath(attrs.get("href"), sourceUrl);
        if (item) icons.add(item.path);
      }
      if (rel.includes("stylesheet")) stylesheets.push(new URL(attrs.get("href"), sourceUrl).href);
      if (rel.includes("manifest")) manifests.push(new URL(attrs.get("href"), sourceUrl).href);
    }
    for (const child of node.childNodes || []) walk(child, inPicture || tag === "picture");
    if (node.content) walk(node.content, inPicture);
  };
  walk(doc);
  replacements.sort((a, b) => b.start - a.start);
  let result = html;
  for (const replacement of replacements) {
    result = result.slice(0, replacement.start) + replacement.text + result.slice(replacement.end);
  }
  return { text: result, paths: found, icons, stylesheets, manifests };
}
