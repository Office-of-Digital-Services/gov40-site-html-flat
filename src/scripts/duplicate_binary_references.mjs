import path from "node:path";
import { readFile } from "node:fs/promises";

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const boundary = /[\s"'`<>()\[\]{},=]/;

function referenceToken(text, start, end) {
  while (start > 0 && !boundary.test(text[start - 1])) start--;
  while (end < text.length && !boundary.test(text[end])) end++;
  return { start, end, value: text.slice(start, end) };
}

function localPath(value, documentPath, archive, documentArchive) {
  const base = `https://${documentArchive}.archive.invalid/${documentPath}`;
  let url;
  try {
    url = new URL(value.replaceAll("\\/", "/"), base);
  } catch {
    return { ambiguous: true };
  }
  let pathname = url.pathname;
  if (url.hostname === `${archive}.archive.invalid` ||
      [`${archive}.archive.gov.ca.gov`, `www.${archive}.archive.gov.ca.gov`].includes(url.hostname)) {
    pathname = pathname.slice(1);
  } else if (["archive.gov.ca.gov", "www.archive.gov.ca.gov"].includes(url.hostname) &&
      pathname.startsWith(`/archive/${archive}/`)) {
    pathname = pathname.slice(`/archive/${archive}/`.length);
  } else {
    return { external: true };
  }
  try {
    const segments = pathname.split("/").map(segment => decodeURIComponent(segment));
    if (segments.some(segment => segment === "." || segment === ".." || /[\\/\0]/.test(segment))) {
      return { ambiguous: true };
    }
    return { path: segments.join("/") };
  } catch (error) {
    if (error instanceof URIError) return { ambiguous: true };
    throw error;
  }
}

export function createReferenceRewriter(archive, paths) {
  if (!["gov39", "gov40"].includes(archive)) throw new Error(`Unknown archive: ${archive}`);
  const byName = new Map();
  for (const value of paths) {
    if (typeof value !== "string" || !value.startsWith("wp-content/") || !/^[A-Za-z0-9._~/-]+$/.test(value) ||
        value.split("/").some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part))) {
      throw new Error(`Invalid asset path: ${value}`);
    }

    const name = path.posix.basename(value);
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name).add(value);
  }
  if (!byName.size) return text => ({ text, references: [], ambiguous: [] });
  const pattern = new RegExp(
    `(?<![A-Za-z0-9._~%-])(?:${[...byName.keys()].sort((a, b) => b.length - a.length)
      .map(escapeRegex).join("|")})(?![A-Za-z0-9._~%-])`, "g");
  return (text, documentPath, aliases = new Map(), documentArchive = archive) => {
    const references = new Set(), ambiguous = new Set(), replacements = [];
    for (const match of text.matchAll(pattern)) {
      const candidates = byName.get(match[0]);
      const token = referenceToken(text, match.index, match.index + match[0].length);
      const resolved = localPath(token.value, documentPath, archive, documentArchive);
      if (resolved.external) continue;
      if (resolved.ambiguous || !candidates.has(resolved.path)) {
        if (!resolved.ambiguous && resolved.path.startsWith("wp-content/") &&
            token.value.replaceAll("\\/", "/").includes("wp-content/")) continue;
        for (const candidate of candidates) ambiguous.add(candidate);
        continue;
      }
      references.add(resolved.path);
      const replacement = aliases.get(resolved.path);
      if (!replacement) continue;
      const escaped = token.value.includes("\\/");
      const oldPath = escaped ? resolved.path.replaceAll("/", "\\/") : resolved.path;
      const newPath = escaped ? replacement.replaceAll("/", "\\/") : replacement;
      const index = token.value.lastIndexOf(oldPath);
      if (index < 0) {
        ambiguous.add(resolved.path);
        continue;
      }
      replacements.push({
        start: token.start + index,
        end: token.start + index + oldPath.length,
        value: newPath,
      });
    }
    let encodedTokenEnd = 0;
    for (const match of text.matchAll(/%[0-9a-f]{2}/gi)) {
      if (match.index < encodedTokenEnd) continue;
      const location = referenceToken(text, match.index, match.index + match[0].length);
      encodedTokenEnd = location.end;
      const token = location.value;
      if (!/%[0-9a-f]{2}/i.test(token.split(/[?#]/, 1)[0])) continue;
      const decoded = token.replace(/%([0-9a-f]{2})/gi, (whole, hex) => {
        const code = parseInt(hex, 16);
        return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : whole;
      });
      for (const encodedMatch of decoded.matchAll(pattern)) {
        const candidates = byName.get(encodedMatch[0]);
        const resolved = localPath(decoded, documentPath, archive, documentArchive);
        if (resolved.path && candidates.has(resolved.path)) ambiguous.add(resolved.path);
      }
    }
    let result = text;
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      result = result.slice(0, replacement.start) + replacement.value + result.slice(replacement.end);
    }
    return { text: result, references: [...references], ambiguous: [...ambiguous] };
  };
}

export async function loadDuplicateAliases(root, archive) {
  if (!["gov39", "gov40"].includes(archive)) throw new Error(`Unknown archive: ${archive}`);
  let table;
  try {
    table = JSON.parse(await readFile(path.join(root, "gov-ca-gov-data/gov-ca-gov-duplicate-binaries.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  if (!table || table.version !== 1 || !table.archives || typeof table.archives !== "object" ||
      Array.isArray(table.archives) ||
      (table.archives[archive] !== undefined && !Array.isArray(table.archives[archive]))) {
    throw new Error("Invalid duplicate binary mapping.");
  }
  const entries = table.archives[archive] || [];
  const aliases = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.from !== "string" || typeof entry.to !== "string" ||
        !/^[a-f0-9]{64}$/.test(entry.sha256 || "") || aliases.has(entry.from) ||
        entry.from === entry.to) {
      throw new Error("Invalid duplicate binary mapping entry.");
    }
    aliases.set(entry.from, entry.to);
  }
  createReferenceRewriter(archive, [...aliases.keys(), ...aliases.values()]);
  if ([...aliases.values()].some(value => aliases.has(value))) {
    throw new Error("Duplicate binary mappings must not contain chains.");
  }
  return aliases;
}

export function applyDuplicateAliases(text, documentPath, archive, aliases) {
  if (!aliases.size) return text;
  const rewrite = createReferenceRewriter(archive, [...aliases.keys(), ...aliases.values()]);
  const result = rewrite(text, documentPath, aliases);
  const ambiguous = result.ambiguous.filter(value => aliases.has(value));
  if (ambiguous.length) throw new Error(`Ambiguous duplicate references in ${documentPath}: ${ambiguous.join(", ")}`);
  return result.text;
}
