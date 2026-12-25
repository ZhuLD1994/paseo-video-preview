const EXT_GROUP = "mp4|mov|webm|mkv|m4v";
const VIDEO_EXT_END_RE = new RegExp(`\\.(?:${EXT_GROUP})$`, "i");
const IGNORED_SCHEME_RE = /^(?:https?|data|blob|paseo|ftp|mailto|javascript|vbscript):/i;
const WINDOWS_FILE_URL_RE = /^file:\/\/\/([A-Za-z]:[\\/].*)$/i;
const FILE_URL_RE = /^file:\/\/(\/.*)$/i;
const MARKDOWN_LINK_RE = /\[[^\]]*\]\((<[^>]+>|[^)\s]+(?:\s+[^)\s]+)*)\)/g;
const BACKTICK_RE = /`([^`\r\n]+)`/g;
const DOUBLE_QUOTED_RE = /"([^"\r\n]+)"/g;
const SINGLE_QUOTED_RE = /'([^'\r\n]+)'/g;
const BARE_WINDOWS_RE =
  /(?:^|[\s([{"'`<])([A-Za-z]:[\\/](?![\\/])[^\r\n"'`<>|*?()\[\]]+?\.(?:mp4|mov|webm|mkv|m4v))\b/gi;
const BARE_PATH_RE =
  /(?:^|[\s([{"'`])((?:\.{1,2}[\\/]|\/)?[^\s"'`<>|*?()\[\]]+\.(?:mp4|mov|webm|mkv|m4v))\b/gi;

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripFragmentAndQuery(raw: string): string {
  const hashIndex = raw.indexOf("#");
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const queryIndex = withoutHash.indexOf("?");
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
}

function normalizeCandidate(raw: string): string | null {
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate) return null;

  // Strip surrounding quotes if present.
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }

  // Convert file:/// URLs before checking ignored schemes.
  const winFile = WINDOWS_FILE_URL_RE.exec(candidate);
  if (winFile) {
    candidate = safeDecodeUri(stripFragmentAndQuery(winFile[1]));
  } else {
    const posixFile = FILE_URL_RE.exec(candidate);
    if (posixFile) {
      candidate = safeDecodeUri(stripFragmentAndQuery(posixFile[1]));
    } else if (/^file:\/\//i.test(candidate)) {
      return null;
    } else if (IGNORED_SCHEME_RE.test(candidate)) {
      return null;
    } else {
      candidate = stripFragmentAndQuery(candidate);
    }
  }

  // Strip trailing sentence punctuation that can cling to bare prose mentions.
  candidate = candidate.replace(/[.,;:!?)]+$/, "").trim();
  if (!candidate) return null;
  if (IGNORED_SCHEME_RE.test(candidate)) return null;
  if (!VIDEO_EXT_END_RE.test(candidate)) return null;

  // Reject URL-like "x://" remnants that are not local paths.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) return null;

  // Reject pure extension tokens like ".mp4" or "foo/.mp4".
  const baseName = candidate.split(/[\\/]/).pop() ?? "";
  if (baseName.length <= 4 || baseName.startsWith(".")) return null;
  if (/^\.(?:mp4|mov|webm|mkv|m4v)$/i.test(baseName)) return null;

  // Reject strings that look like shell flags or code fragments rather than paths.
  if (/^--?/.test(candidate) || /[\r\n]/.test(candidate)) return null;

  return candidate;
}

function isUrlOrIgnoredToken(raw: string): boolean {
  const trimmed = raw.trim().replace(/^</, "");
  return IGNORED_SCHEME_RE.test(trimmed) && !/^file:\/\//i.test(trimmed);
}

/**
 * Extracts local video file path candidates from assistant message text.
 * Supports Markdown links (including file:///), backticks, quoted strings,
 * and bare Windows/POSIX/relative paths while ignoring remote URLs.
 */
export function extractVideoPathsFromText(text: string): string[] {
  if (!text) return [];
  const hits: Array<{ index: number; value: string }> = [];
  const addHit = (index: number, raw: string) => {
    const normalized = normalizeCandidate(raw);
    if (!normalized) return;
    hits.push({ index, value: normalized });
  };

  let match: RegExpExecArray | null;

  // 1. Markdown links [label](target)
  MARKDOWN_LINK_RE.lastIndex = 0;
  while ((match = MARKDOWN_LINK_RE.exec(text)) !== null) {
    const rawTarget = match[1];
    if (!rawTarget) continue;
    // Strip optional markdown link title: path "title"
    const stripped = rawTarget.startsWith("<")
      ? rawTarget
      : rawTarget.replace(/\s+["'][^"']*["']\s*$/, "");
    addHit(match.index, stripped);
  }

  // 2. Inline backticks `path`
  BACKTICK_RE.lastIndex = 0;
  while ((match = BACKTICK_RE.exec(text)) !== null) {
    if (match[1]) addHit(match.index, match[1]);
  }

  // 3. Double & single quoted strings (preserves spaces inside Windows paths)
  DOUBLE_QUOTED_RE.lastIndex = 0;
  while ((match = DOUBLE_QUOTED_RE.exec(text)) !== null) {
    if (match[1]) addHit(match.index, match[1]);
  }
  SINGLE_QUOTED_RE.lastIndex = 0;
  while ((match = SINGLE_QUOTED_RE.exec(text)) !== null) {
    if (match[1]) addHit(match.index, match[1]);
  }

  // 4. Bare Windows absolute paths (may contain spaces before extension, avoid URL schemes)
  BARE_WINDOWS_RE.lastIndex = 0;
  while ((match = BARE_WINDOWS_RE.exec(text)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    const tokenStart = match.index + match[0].length - raw.length;
    const prefix = text.slice(Math.max(0, tokenStart - 10), tokenStart);
    if (/file:\/\/\/$/i.test(prefix)) continue;
    addHit(tokenStart, raw);
  }

  // 5. Bare POSIX/relative tokens (skip matches preceded by scheme://)
  BARE_PATH_RE.lastIndex = 0;
  while ((match = BARE_PATH_RE.exec(text)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    const tokenStart = match.index + match[0].length - raw.length;
    const prefix = text.slice(Math.max(0, tokenStart - 12), tokenStart);
    if (/(?:https?|data|blob|paseo|ftp|file):\/\/[^\s"'`]*$/i.test(prefix)) continue;
    if (/https?:\/\/$/i.test(prefix) || isUrlOrIgnoredToken(raw)) continue;
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      addHit(tokenStart, raw);
      continue;
    }
    // Avoid partial tail match inside a longer Windows path like "Program Files/a.mp4".
    const prevChar = tokenStart > 0 ? text[tokenStart - 1] : "";
    if (
      prevChar === " " &&
      /[A-Za-z]:[\\/][^\r\n]{0,80}$/.test(text.slice(Math.max(0, tokenStart - 80), tokenStart))
    ) {
      continue;
    }
    addHit(tokenStart, raw);
  }

  hits.sort((a, b) => a.index - b.index);
  const results: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const key = hit.value.replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(hit.value);
  }
  return results;
}
