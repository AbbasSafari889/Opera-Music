import { useEffect, useState } from "react";
import type { RefObject } from "react";

/**
 * Pauses an animated `<video>` cover whenever it is scrolled offscreen,
 * the window/tab is hidden, or motion is disabled (reduced-motion / Gaming Mode).
 * Resumes playback automatically when visible and allowed.
 */
export function useVideoActivity(
  videoRef: RefObject<HTMLVideoElement | null>,
  shouldAllowPlay: boolean,
  pageVisible: boolean,
): void {
  const [inView, setInView] = useState(true);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || typeof IntersectionObserver !== "function") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { threshold: 0.01 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [videoRef, shouldAllowPlay, pageVisible]);

  const active = shouldAllowPlay && pageVisible && inView;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (!active) {
      el.pause();
    } else {
      void el.play().catch(() => undefined);
    }
  }, [videoRef, active]);
}
