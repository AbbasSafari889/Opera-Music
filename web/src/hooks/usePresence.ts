import { useEffect, useRef, useState } from "react";

/**
 * Keep an element mounted long enough to play its exit animation.
 *
 * React unmounts the instant the condition flips, so every close used to be a
 * hard cut while the open was animated — which is what made the UI feel abrupt.
 * This holds the child for `duration` ms after `show` goes false and reports
 * `closing`, so CSS can animate it out before it actually disappears.
 *
 * Re-opening during the exit cancels the timer and flips back to the entering
 * state, so a fast open/close/open never blanks the element.
 */
export function usePresence(show: boolean, duration = 200): {
  mounted: boolean;
  closing: boolean;
} {
  const [mounted, setMounted] = useState(show);
  const [closing, setClosing] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    if (show) {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      setMounted(true);
      setClosing(false);
      return;
    }
    if (document.documentElement.dataset.gaming === "1") {
      setMounted(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setMounted(false);
      setClosing(false);
    }, duration);
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [show, duration]);

  return { mounted, closing };
}
