import { useEffect, useId, useRef, useState } from "react";
import { coverVersion, onCovers, onSongs } from "../live";
import { useReducedMotion } from "../hooks/useReducedMotion";
import { usePageVisible } from "../hooks/usePageVisible";
import { useVideoActivity } from "../hooks/useVideoActivity";
import { useApp } from "../state/AppContext";

/**
 * Default placeholder shown when a song/folder has no cover art.
 * Uses a per-instance gradient id so multiple placeholders on the same
 * page don't share (and clobber) a single SVG def.
 */
export function DefaultCover({ size = 96, className = "" }: { size?: number; className?: string }) {
  const rawId = useId();
  // useId() returns a string that may contain ":" which is invalid inside a
  // url() reference in some browsers — strip non-alphanumerics to be safe.
  const gradId = `defgrad-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 96 96"
      role="img"
      aria-label="No cover art"
      className={`default-cover ${className}`}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#575757" />
          <stop offset="1" stopColor="#333333" />
        </linearGradient>
      </defs>
      <rect width="96" height="96" fill={`url(#${gradId})`} />
      <path
        d="M40 68V34l26-7v34"
        fill="none"
        stroke="#f5f5f5"
        strokeWidth="5"
        strokeLinejoin="round"
      />
      <circle cx="34" cy="68" r="10" fill="#f5f5f5" />
      <circle cx="60" cy="61" r="10" fill="#f5f5f5" />
    </svg>
  );
}

interface CoverArtProps {
  /** URL to the cover (image or video endpoint). */
  src: string;
  /** Render as a looping animated MP4 video instead of a static image. */
  video?: boolean;
  alt?: string;
  size?: number;
  className?: string;
}

/**
 * Renders a cover with a graceful fallback to the default placeholder when the
 * source is missing. If `video` is set, the cover plays as a looping MP4.
 *
 * Two motion details: the still fades in once its bytes arrive (no hard pop),
 * and a looping MP4 does not autoplay when the user asked for reduced motion —
 * it sits on its first frame instead.
 */
export function CoverArt({ src, video = false, alt = "", size = 96, className = "" }: CoverArtProps) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const { gamingMode } = useApp();
  const reducedMotion = useReducedMotion();
  const pageVisible = usePageVisible();
  const staticOnly = reducedMotion || gamingMode;
  // Per-URL revision: only the cover that was actually replaced changes its
  // query string, so one upload no longer refetches every thumbnail on screen.
  const [rev, setRev] = useState(() => coverVersion(src));
  const revRef = useRef(rev);
  const imgRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useVideoActivity(videoRef, video && !staticOnly, pageVisible);

  // Reset both pieces whenever the source changes, so a stale "failed"/"loaded"
  // from a previous URL never hides or prematurely reveals the new cover.
  useEffect(() => {
    setFailed(false);
    setLoaded(false);
    const next = coverVersion(src);
    revRef.current = next;
    setRev(next);
    // A cached image can finish before React attaches onLoad.
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) setLoaded(true);
  }, [src]);

  useEffect(
    () =>
      onCovers(() => {
        // coverVersion(src) is unchanged for every other cover, so the early
        // return keeps unrelated thumbnails from refetching.
        const next = coverVersion(src);
        if (next === revRef.current) return;
        revRef.current = next;
        setRev(next);
        // A NEW revision of THIS url is a new image: clear a previous 404.
        // Without this, a song that had no cover stayed on the placeholder
        // forever after the user uploaded one (src never changes, only ?v=).
        setFailed(false);
        setLoaded(false);
      }),
    [src],
  );

  useEffect(() => {
    return onSongs((detail) => {
      if (failed && detail?.coversMayHaveChanged) {
        setFailed(false);
        setLoaded(false);
      }
    });
  }, [failed]);

  // Cache key: boot-time + bumps for THIS url — a fresh upload changes it once.
  const finalUrl = `${src}${src.includes("?") ? "&" : "?"}v=${rev}`;

  if (failed) {
    return <DefaultCover size={size} className={className} />;
  }

  if (video) {
    // In Gaming Mode while the window is hidden/minimized/in tray, unmount the
    // <video> element completely so Chromium frees its decoder & frame buffers.
    if (gamingMode && !pageVisible) {
      return <DefaultCover size={size} className={className} />;
    }
    return (
      <video
        ref={videoRef}
        className={`cover-art cover-video ${className}`}
        width={size}
        height={size}
        src={finalUrl}
        autoPlay={!staticOnly && pageVisible}
        muted
        loop={!staticOnly}
        playsInline
        preload={staticOnly ? "metadata" : "auto"}
        aria-label={alt || undefined}
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <img
      ref={imgRef}
      className={`cover-art ${loaded ? "is-loaded" : ""} ${className}`}
      width={size}
      height={size}
      src={finalUrl}
      alt={alt}
      loading="lazy"
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setFailed(true)}
    />
  );
}
