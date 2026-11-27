"use client";

import { Check, ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { sizedImage } from "@/lib/product-image";

/**
 * Full-screen photos of one product (27 Nov 2026), so a creator can see the exact print before choosing.
 * Tap or click the photo to zoom in (then drag, scroll or use the arrow keys to look around), tap again to
 * zoom out; arrows, one-finger swipes or the thumbnails move between photos; Esc or the close button goes
 * back to the form. With `onChoose`, a "Choose this print" button picks it and closes.
 */
export function PhotoViewer({
  photos,
  title,
  start = 0,
  onClose,
  chooseLabel,
  onChoose,
}: {
  photos: string[];
  title: string;
  start?: number;
  onClose: () => void;
  chooseLabel?: string;
  onChoose?: () => void;
}) {
  const [index, setIndex] = useState(Math.min(Math.max(start, 0), photos.length - 1));
  const [zoomed, setZoomed] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const swipeFrom = useRef<number | null>(null);
  // A mouse drag on a zoomed photo pans it; the click that ends a drag does not zoom out.
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const many = photos.length > 1;

  const go = useCallback(
    (step: number) => {
      setZoomed(false);
      setIndex((current) => (current + step + photos.length) % photos.length);
    },
    [photos.length],
  );

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      before?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") return onClose();
      // Tab stays inside the photos: the form behind cannot be reached until they are closed.
      if (event.key === "Tab") {
        const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        } else if (!dialogRef.current?.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      // Zoomed in, the arrow keys move around the photo (the browser scrolls it); otherwise they change photo.
      if (zoomed || !many) return;
      if (event.key === "ArrowRight") go(1);
      else if (event.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, many, onClose, zoomed]);

  // Zooming in keeps the spot that was tapped in view.
  const toggleZoom = (event: React.MouseEvent<HTMLImageElement>) => {
    if (drag.current?.moved) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    if (zoomed) return setZoomed(false);
    setZoomed(true);
    requestAnimationFrame(() => {
      const stage = stageRef.current;
      if (!stage) return;
      stage.focus();
      stage.scrollLeft = x * stage.scrollWidth - stage.clientWidth / 2;
      stage.scrollTop = y * stage.scrollHeight - stage.clientHeight / 2;
    });
  };

  const button = "grid size-10 shrink-0 place-items-center rounded-full bg-white/10 outline-none hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white";

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Photos: ${title}`}
      className="fixed inset-0 z-50 flex flex-col text-white"
      // Solid, so nothing of the form shows through behind the photo (the same in light and dark mode).
      style={{ backgroundColor: "rgb(14 12 13)" }}
    >
      <div className="flex items-center gap-3 px-4 pt-[max(12px,env(safe-area-inset-top))] pb-3">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</p>
        {many ? (
          <span className="shrink-0 text-sm tabular-nums text-white/70">
            {index + 1} / {photos.length}
          </span>
        ) : null}
        <button type="button" onClick={() => setZoomed((value) => !value)} className={button} aria-label={zoomed ? "Zoom out" : "Zoom in"}>
          {zoomed ? <ZoomOut className="size-5" /> : <ZoomIn className="size-5" />}
        </button>
        <button ref={closeRef} type="button" onClick={onClose} className={button} aria-label="Close photos">
          <X className="size-5" />
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={stageRef}
          tabIndex={zoomed ? 0 : -1}
          aria-label={zoomed ? "Zoomed photo: use the arrow keys to look around" : undefined}
          className={zoomed ? "absolute inset-0 cursor-grab overflow-auto outline-none active:cursor-grabbing" : "absolute inset-0 flex items-center justify-center overflow-hidden px-2"}
          onTouchStart={(event) => {
            // One finger only: a two-finger pinch is zooming, never a swipe to the next photo.
            const pageZoomed = (window.visualViewport?.scale ?? 1) > 1.01;
            swipeFrom.current = zoomed || pageZoomed || event.touches.length !== 1 ? null : event.touches[0].clientX;
          }}
          onTouchMove={(event) => {
            if (event.touches.length > 1) swipeFrom.current = null;
          }}
          onTouchEnd={(event) => {
            if (swipeFrom.current === null || !many || event.touches.length > 0) return;
            const moved = event.changedTouches[0].clientX - swipeFrom.current;
            swipeFrom.current = null;
            if (Math.abs(moved) > 50) go(moved < 0 ? 1 : -1);
          }}
          onPointerDown={(event) => {
            if (!zoomed || event.pointerType !== "mouse") return;
            const stage = event.currentTarget;
            drag.current = { x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop, moved: false };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || event.buttons !== 1) return;
            const dx = event.clientX - start.x;
            const dy = event.clientY - start.y;
            if (Math.abs(dx) + Math.abs(dy) > 4) start.moved = true;
            event.currentTarget.scrollLeft = start.left - dx;
            event.currentTarget.scrollTop = start.top - dy;
          }}
          onPointerUp={() => {
            // Cleared after the click that ends the drag has been seen.
            setTimeout(() => {
              drag.current = null;
            }, 0);
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            key={photos[index]}
            src={sizedImage(photos[index], 2000)}
            alt={many ? `${title}, photo ${index + 1} of ${photos.length}` : title}
            referrerPolicy="no-referrer"
            onClick={toggleZoom}
            className={zoomed ? "block max-w-none select-none" : "block cursor-zoom-in object-contain select-none"}
            // Unzoomed, the photo always fits the space, however tall it is.
            style={zoomed ? { width: "250%", maxWidth: "none" } : { maxWidth: "100%", maxHeight: "100%" }}
            draggable={false}
          />
        </div>
        {many ? (
          <>
            <button
              type="button"
              onClick={() => go(-1)}
              aria-label="Previous photo"
              className="absolute top-1/2 left-2 grid size-11 -translate-y-1/2 place-items-center rounded-full bg-black/50 outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-white"
            >
              <ChevronLeft className="size-6" />
            </button>
            <button
              type="button"
              onClick={() => go(1)}
              aria-label="Next photo"
              className="absolute top-1/2 right-2 grid size-11 -translate-y-1/2 place-items-center rounded-full bg-black/50 outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-white"
            >
              <ChevronRight className="size-6" />
            </button>
          </>
        ) : null}
      </div>

      <p className="px-4 pt-2 text-center text-xs text-white/60">{zoomed ? "Drag to look around. Tap the photo to zoom out." : "Tap the photo to zoom in on the print."}</p>
      {many ? (
        <div className="flex gap-2 overflow-x-auto px-4 pt-2 pb-1">
          {photos.map((photo, at) => (
            <button
              key={photo}
              type="button"
              onClick={() => {
                setZoomed(false);
                setIndex(at);
              }}
              aria-label={`Photo ${at + 1}`}
              aria-current={at === index ? "true" : undefined}
              className={`size-14 shrink-0 overflow-hidden rounded-md outline-none ring-2 focus-visible:ring-white ${at === index ? "ring-white" : "ring-transparent opacity-60 hover:opacity-100"}`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={sizedImage(photo, 120)} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
            </button>
          ))}
        </div>
      ) : null}
      <div className="px-4 pt-2 pb-[max(14px,env(safe-area-inset-bottom))]">
        {onChoose ? (
          <button
            type="button"
            onClick={onChoose}
            className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-white px-4 text-[15px] font-bold text-neutral-900 outline-none hover:bg-white/90 focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-900"
          >
            <Check className="size-5" aria-hidden />
            {chooseLabel ?? "Choose this"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
