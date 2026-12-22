import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Film,
  X,
} from 'lucide-react';
import type { DetectedImage } from '../types';
import { formatBytes, videoPreviewSrc } from '../utils/images';

interface ImageLightboxProps {
  images: DetectedImage[];
  activeIndex: number | null;
  onClose: () => void;
  onSelectIndex: (index: number) => void;
}

export function ImageLightbox({
  images,
  activeIndex,
  onClose,
  onSelectIndex,
}: ImageLightboxProps) {
  const [copiedPath, setCopiedPath] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);

  const isOpen = activeIndex !== null && activeIndex >= 0 && activeIndex < images.length;
  const activeImage = isOpen ? images[activeIndex] : null;
  const isVideo = activeImage?.mediaType === 'video';
  const hasMultiple = images.length > 1;

  const goPrev = useCallback(() => {
    if (!isOpen || images.length <= 1 || activeIndex === null) return;
    onSelectIndex((activeIndex - 1 + images.length) % images.length);
  }, [isOpen, images.length, activeIndex, onSelectIndex]);

  const goNext = useCallback(() => {
    if (!isOpen || images.length <= 1 || activeIndex === null) return;
    onSelectIndex((activeIndex + 1) % images.length);
  }, [isOpen, images.length, activeIndex, onSelectIndex]);

  useEffect(() => {
    setCopiedPath(false);
    setMediaFailed(false);
  }, [activeIndex, activeImage?.src]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.target instanceof HTMLVideoElement) {
        // Let native video controls scrub with ArrowLeft / ArrowRight
        return;
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, goPrev, goNext]);

  const handleCopyPath = useCallback(async () => {
    if (!activeImage?.resolvedPath) return;
    try {
      await navigator.clipboard.writeText(activeImage.resolvedPath);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  }, [activeImage]);

  if (!isOpen || !activeImage || activeIndex === null) {
    return null;
  }

  const sizeLabel = formatBytes(activeImage.size);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={activeImage.name}
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col bg-black/92 backdrop-blur-md"
    >
      {/* Top Bar */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="pt-safe flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] bg-black/50 px-3 py-2.5 sm:px-5"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-zinc-100">
              {activeImage.name}
            </h3>
            {sizeLabel && (
              <span className="shrink-0 rounded-md border border-white/10 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                {sizeLabel}
              </span>
            )}
            {hasMultiple && (
              <span className="shrink-0 font-mono text-[11px] text-zinc-400">
                {activeIndex + 1} / {images.length}
              </span>
            )}
          </div>
          {activeImage.subtitle && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
              {activeImage.subtitle}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeImage.kind === 'local' && activeImage.resolvedPath && (
            <button
              type="button"
              onClick={() => void handleCopyPath()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.06] px-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.12] active:scale-95"
              title="Copy local path"
            >
              {copiedPath ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="hidden text-emerald-300 sm:inline">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5 text-zinc-300" />
                  <span className="hidden sm:inline">Copy Path</span>
                </>
              )}
            </button>
          )}

          <a
            href={activeImage.src}
            download={activeImage.name}
            target={activeImage.kind === 'remote' ? '_blank' : undefined}
            rel={activeImage.kind === 'remote' ? 'noreferrer' : undefined}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.06] px-2.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.12] active:scale-95"
            title={
              activeImage.kind === 'remote'
                ? isVideo
                  ? 'Open / Download video'
                  : 'Open / Download image'
                : isVideo
                  ? 'Download video'
                  : 'Download image'
            }
          >
            {activeImage.kind === 'remote' ? (
              <ExternalLink className="h-3.5 w-3.5 text-zinc-300" />
            ) : (
              <Download className="h-3.5 w-3.5 text-zinc-300" />
            )}
            <span className="hidden sm:inline">
              {activeImage.kind === 'remote' ? 'Open' : 'Download'}
            </span>
          </a>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close lightbox"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/12 bg-white/[0.06] text-zinc-200 transition-colors hover:bg-white/[0.15] active:scale-95"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Main Image Stage */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-3 sm:p-6">
        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            aria-label="Previous image"
            className="absolute left-3 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/65 text-zinc-100 backdrop-blur-md transition-all hover:bg-white/15 active:scale-95 sm:left-5"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
        )}

        {isVideo ? (
          mediaFailed ? (
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex max-w-sm flex-col items-center gap-2 rounded-2xl border border-white/10 bg-[#121216] px-6 py-8 text-center"
            >
              <Film className="h-7 w-7 text-zinc-400" />
              <p className="text-sm font-medium text-zinc-200">
                Can&apos;t play this video in your browser
              </p>
              <p className="text-xs text-zinc-400">
                Use H.264 (.mp4) for iPhone playback, or download the file to open it locally.
              </p>
            </div>
          ) : (
            <video
              key={activeImage.id}
              src={videoPreviewSrc(activeImage.src)}
              controls
              playsInline
              preload="metadata"
              aria-label={activeImage.name}
              onError={() => setMediaFailed(true)}
              onClick={(e) => e.stopPropagation()}
              className="max-h-[82dvh] max-w-[94vw] rounded-lg bg-black shadow-2xl shadow-black/80"
            />
          )
        ) : (
          <img
            src={activeImage.src}
            alt={activeImage.name}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[82dvh] max-w-[94vw] rounded-lg object-contain shadow-2xl shadow-black/80 select-none"
          />
        )}

        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            aria-label="Next image"
            className="absolute right-3 z-10 flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-black/65 text-zinc-100 backdrop-blur-md transition-all hover:bg-white/15 active:scale-95 sm:right-5"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Bottom Thumbnail Strip for Multi-Image Sessions */}
      {hasMultiple && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="pb-safe flex shrink-0 justify-center border-t border-white/[0.08] bg-black/60 px-3 py-2.5"
        >
          <div className="no-scrollbar flex max-w-full items-center gap-2 overflow-x-auto">
            {images.map((img, idx) => {
              const selected = idx === activeIndex;
              return (
                <button
                  key={img.id}
                  type="button"
                  onClick={() => onSelectIndex(idx)}
                  title={img.name}
                  className={`relative h-12 w-12 shrink-0 overflow-hidden rounded-lg border transition-all ${
                    selected
                      ? 'scale-105 border-emerald-400 ring-2 ring-emerald-400/35'
                      : 'border-white/15 opacity-60 hover:opacity-100'
                  }`}
                >
                  {img.mediaType === 'video' ? (
                    <span className="flex h-full w-full items-center justify-center bg-zinc-900 text-emerald-400">
                      <Film className="h-5 w-5" />
                    </span>
                  ) : (
                    <img
                      src={img.src}
                      alt={img.name}
                      className="h-full w-full bg-zinc-950 object-cover"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
