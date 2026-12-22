import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { CheckedImage, DetectedImage, InlineImage } from '../types';
import { extractImageCandidates, imageNameFromUrl, isVideoPathOrUrl } from '../utils/images';

const MAX_LOCAL_CANDIDATES = 60;
const DEBOUNCE_MS = 250;

interface VerifiedState {
  cwd: string | undefined;
  items: CheckedImage[];
}

export function useDetectedImages(
  cleanText: string,
  cwd: string | undefined,
  inlineImages: InlineImage[] | undefined
): DetectedImage[] {
  const { localCandidates, remoteUrls } = useMemo(() => {
    const extracted = extractImageCandidates(cleanText);
    const cappedLocal =
      extracted.localCandidates.length > MAX_LOCAL_CANDIDATES
        ? extracted.localCandidates.slice(-MAX_LOCAL_CANDIDATES)
        : extracted.localCandidates;
    return {
      localCandidates: cappedLocal,
      remoteUrls: extracted.remoteUrls,
    };
  }, [cleanText]);

  const checkKey = useMemo(() => {
    if (localCandidates.length === 0) return '';
    return `${cwd ?? ''}|${localCandidates.join('\n')}`;
  }, [cwd, localCandidates]);

  const [verified, setVerified] = useState<VerifiedState>({ cwd, items: [] });
  const lastFetchedKeyRef = useRef<string>('');
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!checkKey) {
      lastFetchedKeyRef.current = '';
      requestIdRef.current += 1;
      setVerified((prev) => (prev.items.length === 0 && prev.cwd === cwd ? prev : { cwd, items: [] }));
      return;
    }

    if (lastFetchedKeyRef.current === checkKey) {
      return;
    }

    let cancelled = false;
    const reqId = ++requestIdRef.current;

    const timer = window.setTimeout(() => {
      api
        .checkImages(localCandidates, cwd)
        .then((res) => {
          if (cancelled || requestIdRef.current !== reqId) return;
          lastFetchedKeyRef.current = checkKey;
          setVerified({
            cwd,
            items: Array.isArray(res?.existing) ? res.existing : [],
          });
        })
        .catch(() => {
          // Ignore transient network errors; keep current verified list
        });
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [checkKey, cwd, localCandidates]);

  return useMemo<DetectedImage[]>(() => {
    const result: DetectedImage[] = [];

    // 1. Verified local image files (deduplicated by resolved path, filtered to current candidates/cwd)
    if (verified.cwd === cwd && verified.items.length > 0 && localCandidates.length > 0) {
      const candidateSet = new Set(localCandidates);
      const byResolved = new Map<string, DetectedImage>();

      for (const item of verified.items) {
        if (!candidateSet.has(item.raw)) continue;
        const existing = byResolved.get(item.resolved);
        if (existing) {
          if (existing.rawMatches && !existing.rawMatches.includes(item.raw)) {
            existing.rawMatches.push(item.raw);
          }
          continue;
        }
        const sep = item.url.includes('?') ? '&' : '?';
        const src =
          item.mtimeMs && !/[?&]t=/.test(item.url)
            ? `${item.url}${sep}t=${Math.floor(item.mtimeMs)}`
            : item.url;
        const mediaType =
          item.mediaType ?? (isVideoPathOrUrl(item.resolved) ? 'video' : 'image');
        const detected: DetectedImage = {
          id: `local:${item.resolved}`,
          src,
          name: item.name,
          subtitle: item.resolved,
          kind: 'local',
          mediaType,
          raw: item.raw,
          rawMatches: [item.raw],
          resolvedPath: item.resolved,
          size: item.size,
          mtimeMs: item.mtimeMs,
        };
        byResolved.set(item.resolved, detected);
        result.push(detected);
      }
    }

    // 2. Remote https:// media URLs
    for (const url of remoteUrls) {
      result.push({
        id: `remote:${url}`,
        src: url,
        name: imageNameFromUrl(url),
        subtitle: url,
        kind: 'remote',
        mediaType: isVideoPathOrUrl(url) ? 'video' : 'image',
        raw: url,
        rawMatches: [url],
      });
    }

    // 3. Inline terminal images (iTerm2 OSC 1337 / Kitty)
    if (inlineImages && inlineImages.length > 0) {
      inlineImages.forEach((img, idx) => {
        result.push({
          id: `inline:${img.id}`,
          src: img.dataUrl,
          name: img.name || `inline-${idx + 1}.png`,
          subtitle: 'Inline terminal image',
          kind: 'inline',
          mediaType: 'image',
        });
      });
    }

    return result;
  }, [verified, cwd, localCandidates, remoteUrls, inlineImages]);
}
