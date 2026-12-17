export const cssUrlPattern = String.raw`url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^)])*))\s*\)`;
export const cssQuotedImportPattern = String.raw`(@import\s+)(["'])([^"']+)\2`;
