import { useEffect, useState } from "react";

/**
 * Tracks whether the app window/tab is actually visible to the user.
 * Combines standard `document.visibilityState` with Electron's
 * `opera-window-visibility` messages (minimized / hidden to system tray).
 */
export function usePageVisible(): boolean {
  const [docVisible, setDocVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const [winVisible, setWinVisible] = useState(true);

  useEffect(() => {
    const onVisibility = () => setDocVisible(document.visibilityState !== "hidden");
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== window) return;
      const data = ev.data as { type?: string; visible?: boolean } | null;
      if (data?.type === "opera-window-visibility") {
        setWinVisible(data.visible !== false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("message", onMessage);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("message", onMessage);
    };
  }, []);

  return docVisible && winVisible;
}
