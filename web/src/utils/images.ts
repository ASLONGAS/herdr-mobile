// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const LOCAL_EXT_RE = /\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg)$/i;
const REMOTE_URL_VALID_RE =
  /^https:\/\/[^\s"'`<>]+\.(?:png|jpg|jpeg|webp|gif|svg|avif)(?:[?#][^\s"'`<>]*)?$/i;

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+(?:\s+[^)"'\r\n]+)*?)(?:\s+["'][^"'\r\n]*["'])?\s*\)/g;
const HTTPS_IMAGE_URL_RE =
  /https:\/\/[^\s"'`<>[\]{}]+\.(?:png|jpg|jpeg|webp|gif|svg|avif)(?:\?[^\s"'`<>[\]{}]*)?(?:#[^\s"'`<>[\]{}]*)?/gi;
const ANY_HTTP_URL_RE = /https?:\/\/[^\s"'`<>[\]{}]+/gi;
const FILE_URI_RE =
  /file:\/\/\/[^\s"'`<>[\]{}]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg)/gi;
const QUOTED_WIN_PATH_RE =
  /(["'])([A-Za-z]:[\\/][^"'<>|\r\n]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg))\1/gi;
const QUOTED_POSIX_PATH_RE =
  /(["'])((?:~\/|\.\.?\/|\/|[a-zA-Z0-9_.-]+\/)[^"'<>|\r\n]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg))\1/gi;
const UNQUOTED_WIN_PATH_RE =
  /(?:^|[\s"'`([{:;,=<>])([A-Za-z]:[\\/][^\s"'`<>|]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg))/gi;
const UNQUOTED_POSIX_PATH_RE =
  /(?:~\/|\.\.?\/|\/|[a-zA-Z0-9_.-]+\/)[a-zA-Z0-9_./-]+\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg)/gi;
const STANDALONE_FILE_RE =
  /(?:^|[\s"'`([{:;,=<>])([a-zA-Z0-9_][a-zA-Z0-9_.-]*\.(?:png|jpg|jpeg|webp|gif|bmp|avif|svg))(?=$|[\s"'`)\]}.,;:!?<>])/gi;

function maskSpan(input: string, start: number, length: number): string {
  return input.slice(0, start) + ' '.repeat(length) + input.slice(start + length);
}

function cleanCandidate(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^[`'"<]+/, '').replace(/[`'">]+$/, '');

  while (s.length > 0) {
    const last = s[s.length - 1];
    if (last === ')') {
      const opens = (s.match(/\(/g) ?? []).length;
      const closes = (s.match(/\)/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
      break;
    }
    if (/[.,;:!?\]}'"`]/.test(last)) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }

  return s.trim();
}

function normalizeFileUri(target: string): string {
  if (!/^file:\/\//i.test(target)) return target;
  let stripped = target.replace(/^file:\/\//i, '');
  try {
    stripped = decodeURIComponent(stripped);
  } catch {
    // Keep raw if malformed URI encoding
  }
  // Windows file URI like file:///C:/path/img.png -> C:/path/img.png
  if (/^\/[A-Za-z]:[\\/]/.test(stripped)) {
    return stripped.slice(1);
  }
  return stripped;
}

export interface ExtractedImageCandidates {
  localCandidates: string[];
  remoteUrls: string[];
}

export function extractImageCandidates(text: string): ExtractedImageCandidates {
  if (!text) {
    return { localCandidates: [], remoteUrls: [] };
  }

  let working = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(ANSI_RE, '');
  const hits: Array<{ index: number; value: string; kind: 'local' | 'remote' }> = [];

  // Pass 1: Markdown image links ![alt](target)
  {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(MARKDOWN_IMAGE_RE)) {
      const index = m.index ?? 0;
      const rawTarget = m[1] ?? '';
      const cleaned = cleanCandidate(rawTarget);
      if (cleaned) {
        if (REMOTE_URL_VALID_RE.test(cleaned)) {
          hits.push({ index, value: cleaned, kind: 'remote' });
        } else {
          const maybeLocal = cleanCandidate(normalizeFileUri(cleaned));
          if (LOCAL_EXT_RE.test(maybeLocal)) {
            hits.push({ index, value: maybeLocal, kind: 'local' });
          }
        }
      }
      spans.push([index, m[0].length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 2: https:// image URLs (then mask any remaining http(s) URLs so they aren't matched as local paths)
  {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(HTTPS_IMAGE_URL_RE)) {
      const index = m.index ?? 0;
      const cleaned = cleanCandidate(m[0]);
      if (cleaned && REMOTE_URL_VALID_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'remote' });
      }
      spans.push([index, m[0].length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }

    const otherUrls: Array<[number, number]> = [];
    for (const m of working.matchAll(ANY_HTTP_URL_RE)) {
      otherUrls.push([m.index ?? 0, m[0].length]);
    }
    for (const [start, len] of otherUrls) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 2b: file:/// URIs
  {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(FILE_URI_RE)) {
      const index = m.index ?? 0;
      const cleaned = cleanCandidate(normalizeFileUri(m[0]));
      if (cleaned && LOCAL_EXT_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'local' });
      }
      spans.push([index, m[0].length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 3: Quoted Windows & POSIX/relative paths (handles spaces cleanly)
  for (const re of [QUOTED_WIN_PATH_RE, QUOTED_POSIX_PATH_RE]) {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(re)) {
      const index = m.index ?? 0;
      const cleaned = cleanCandidate(m[2] ?? '');
      if (cleaned && LOCAL_EXT_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'local' });
      }
      spans.push([index, m[0].length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 4: Unquoted Windows absolute paths (C:\... or C:/...)
  {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(UNQUOTED_WIN_PATH_RE)) {
      const fullMatch = m[0];
      const captured = m[1] ?? '';
      const offset = fullMatch.length - captured.length;
      const index = (m.index ?? 0) + offset;
      const cleaned = cleanCandidate(captured);
      if (cleaned && LOCAL_EXT_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'local' });
      }
      spans.push([index, captured.length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 5: Unquoted POSIX, tilde, and relative paths
  {
    const spans: Array<[number, number]> = [];
    for (const m of working.matchAll(UNQUOTED_POSIX_PATH_RE)) {
      const index = m.index ?? 0;
      const cleaned = cleanCandidate(m[0]);
      if (cleaned && LOCAL_EXT_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'local' });
      }
      spans.push([index, m[0].length]);
    }
    for (const [start, len] of spans) {
      working = maskSpan(working, start, len);
    }
  }

  // Pass 6: Standalone image filenames (e.g. generated_image.png, chart-1.webp)
  {
    for (const m of working.matchAll(STANDALONE_FILE_RE)) {
      const index = m.index ?? 0;
      const cleaned = cleanCandidate(m[1] ?? '');
      if (cleaned && LOCAL_EXT_RE.test(cleaned)) {
        hits.push({ index, value: cleaned, kind: 'local' });
      }
    }
  }

  hits.sort((a, b) => a.index - b.index);

  const localSet = new Set<string>();
  const remoteSet = new Set<string>();
  const localCandidates: string[] = [];
  const remoteUrls: string[] = [];

  for (const hit of hits) {
    if (hit.kind === 'remote') {
      if (!remoteSet.has(hit.value)) {
        remoteSet.add(hit.value);
        remoteUrls.push(hit.value);
      }
    } else if (!localSet.has(hit.value)) {
      localSet.add(hit.value);
      localCandidates.push(hit.value);
    }
  }

  return { localCandidates, remoteUrls };
}

export function imageNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) {
      return decodeURIComponent(last);
    }
  } catch {
    // Fall back to naive split
  }
  const clean = url.split(/[?#]/)[0];
  const parts = clean.split('/');
  return parts[parts.length - 1] || 'image';
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
