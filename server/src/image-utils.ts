import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

export const MAX_SERVE_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_CHECK_CANDIDATES = 24;
const MAX_INLINE_IMAGES = 8;

const UPLOAD_DATA_URL_REGEX =
  /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp|avif));base64,([A-Za-z0-9+/=\s]+)$/i;

const UPLOAD_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
};

export interface ExistingImageInfo {
  raw: string;
  resolved: string;
  name: string;
  size: number;
  mtimeMs: number;
  url: string;
}

export interface SavedUploadedImage {
  path: string;
  name: string;
  size: number;
  url: string;
}

export interface InlineTerminalImage {
  id: string;
  dataUrl: string;
  name?: string;
}

export class ImageUploadError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ImageUploadError';
    this.statusCode = statusCode;
  }
}

export function getImageMimeType(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_MIME_TYPES[ext] ?? null;
}

export function resolveImagePath(rawPath: string, cwd?: string): string | null {
  if (typeof rawPath !== 'string') return null;

  let cleaned = rawPath.trim().replace(/^[\s"'`]+|[\s"'`]+$/g, '');
  if (!cleaned || cleaned.includes('\0')) return null;

  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }

  const isAbs = path.isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned);
  let resolved: string;
  if (isAbs) {
    resolved = path.resolve(cleaned);
  } else if (cwd && cwd.trim()) {
    resolved = path.resolve(cwd.trim(), cleaned);
  } else {
    return null;
  }

  const ext = path.extname(resolved).toLowerCase();
  if (!(ext in IMAGE_MIME_TYPES)) {
    return null;
  }

  return resolved;
}

export async function checkExistingImages(
  candidates: string[],
  cwd?: string,
): Promise<ExistingImageInfo[]> {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return [];
  }

  const uniqueCandidates: string[] = [];
  const seenRaw = new Set<string>();
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seenRaw.has(trimmed)) continue;
    seenRaw.add(trimmed);
    uniqueCandidates.push(trimmed);
    if (uniqueCandidates.length >= MAX_CHECK_CANDIDATES) break;
  }

  const results: ExistingImageInfo[] = [];
  const seenResolved = new Set<string>();

  for (const raw of uniqueCandidates) {
    const resolved = resolveImagePath(raw, cwd);
    if (!resolved) continue;

    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenResolved.has(dedupeKey)) continue;

    try {
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile() || stat.size > MAX_SERVE_IMAGE_BYTES) {
        continue;
      }
      seenResolved.add(dedupeKey);
      const mtimeMs = Math.floor(stat.mtimeMs);
      results.push({
        raw,
        resolved,
        name: path.basename(resolved),
        size: stat.size,
        mtimeMs,
        url: `/api/image?path=${encodeURIComponent(resolved)}&t=${mtimeMs}`,
      });
    } catch {
      // File does not exist or cannot be accessed
    }
  }

  return results;
}

export async function saveUploadedImage(
  name: string,
  dataUrl: string,
): Promise<SavedUploadedImage> {
  if (typeof dataUrl !== 'string') {
    throw new ImageUploadError('dataUrl is required', 400);
  }

  const match = UPLOAD_DATA_URL_REGEX.exec(dataUrl.trim());
  if (!match) {
    throw new ImageUploadError(
      'Unsupported image data URL (allowed: png, jpeg, jpg, webp, gif, bmp, avif)',
      400,
    );
  }

  const mime = match[1].toLowerCase();
  const ext = UPLOAD_MIME_TO_EXT[mime];
  if (!ext) {
    throw new ImageUploadError(`Unsupported image MIME type: ${mime}`, 400);
  }

  const b64 = match[2].replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new ImageUploadError('Uploaded image is empty', 400);
  }
  if (buf.length > MAX_UPLOAD_IMAGE_BYTES) {
    throw new ImageUploadError('Uploaded image exceeds maximum size of 15MB', 413);
  }

  const baseNameRaw = path.basename(typeof name === 'string' && name.trim() ? name.trim() : 'image');
  const withoutExt = baseNameRaw.replace(/\.[^.]+$/, '');
  const safeBaseName =
    withoutExt
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'image';

  const now = Date.now();
  const fileName = `${now}-${safeBaseName}.${ext}`;
  const uploadDir = path.join(os.tmpdir(), 'herdr-web-uploads');
  await fs.promises.mkdir(uploadDir, { recursive: true });

  const fullPath = path.join(uploadDir, fileName);
  await fs.promises.writeFile(fullPath, buf);

  return {
    path: fullPath,
    name: fileName,
    size: buf.length,
    url: `/api/image?path=${encodeURIComponent(fullPath)}&t=${now}`,
  };
}

function detectImageMimeFromBase64(cleanB64: string): string | null {
  if (cleanB64.startsWith('iVBOR')) return 'image/png';
  if (cleanB64.startsWith('/9j/')) return 'image/jpeg';
  if (cleanB64.startsWith('R0lGOD')) return 'image/gif';
  if (cleanB64.startsWith('UklGR')) return 'image/webp';
  return null;
}

function decodeOsc1337Name(params: string): string | undefined {
  for (const part of params.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim().toLowerCase();
    if (k !== 'name') continue;
    const v = part.slice(eqIdx + 1).trim();
    if (!v) return undefined;
    try {
      const decoded = Buffer.from(v, 'base64')
        .toString('utf8')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim();
      return decoded || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function extractInlineTerminalImages(ansi: string): InlineTerminalImage[] {
  if (!ansi || typeof ansi !== 'string') return [];
  if (!ansi.includes('\x1b]1337;File=') && !ansi.includes('\x1b_G')) {
    return [];
  }

  const images: InlineTerminalImage[] = [];
  const seenIds = new Set<string>();

  const addImage = (rawB64: string, name?: string) => {
    if (images.length >= MAX_INLINE_IMAGES) return;
    const cleanB64 = rawB64.replace(/\s+/g, '');
    if (!cleanB64) return;
    const mime = detectImageMimeFromBase64(cleanB64);
    if (!mime) return;

    const id = crypto.createHash('sha1').update(cleanB64).digest('hex').slice(0, 16);
    if (seenIds.has(id)) return;
    seenIds.add(id);

    images.push({
      id,
      dataUrl: `data:${mime};base64,${cleanB64}`,
      ...(name ? { name } : {}),
    });
  };

  // 1. iTerm2 OSC 1337 inline images
  // eslint-disable-next-line no-control-regex
  const osc1337Regex = /\x1b\]1337;File=([^:\x07\x1b]*):([A-Za-z0-9+/=\r\n]+)(?:\x07|\x1b\\)/g;
  let match: RegExpExecArray | null;
  while ((match = osc1337Regex.exec(ansi)) !== null) {
    if (images.length >= MAX_INLINE_IMAGES) break;
    const name = decodeOsc1337Name(match[1] ?? '');
    addImage(match[2] ?? '', name);
  }

  // 2. Kitty graphics protocol single-frame payloads (f=100 or PNG magic iVBOR)
  if (images.length < MAX_INLINE_IMAGES) {
    // eslint-disable-next-line no-control-regex
    const kittyRegex = /\x1b_G([^;]*);([A-Za-z0-9+/=\r\n]+)\x1b\\/g;
    while ((match = kittyRegex.exec(ansi)) !== null) {
      if (images.length >= MAX_INLINE_IMAGES) break;
      const params = match[1] ?? '';
      const rawB64 = match[2] ?? '';
      const cleanB64 = rawB64.replace(/\s+/g, '');
      const hasFormat100 = /(?:^|,)f=100(?:,|$)/.test(params);
      const isMultiChunk = /(?:^|,)m=1(?:,|$)/.test(params);
      if (isMultiChunk) continue;
      if (!hasFormat100 && !cleanB64.startsWith('iVBOR')) continue;
      addImage(cleanB64);
    }
  }

  return images;
}
