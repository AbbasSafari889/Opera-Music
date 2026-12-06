import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { AppHeader } from "./components/AppHeader";
import { NowPlayingPanel } from "./components/NowPlayingPanel";
import { PlayerBar } from "./components/PlayerBar";
import { MobileNav } from "./components/MobileNav";
import { useApp } from "./state/AppContext";
import { useKeyboard } from "./hooks/useKeyboard";
import { usePresence } from "./hooks/usePresence";
import { usePageVisible } from "./hooks/usePageVisible";
import { mergeShortcuts } from "./shortcuts";
import { onToast, toast, type ToastDetail } from "./toast";
import { AlertCircleIcon, CheckCircleIcon, XMarkIcon } from "./components/icons";
import { api } from "./api";
import { Home } from "./pages/Home";
import { Library } from "./pages/Library";
import { Folders } from "./pages/Folders";
import { Favorites } from "./pages/Favorites";
import { Settings } from "./pages/Settings";
import { Downloads } from "./pages/Downloads";

export default function App() {
  const { page, setPage, togglePlay, next, prev, seekBy, settings, npOpen, gamingMode } = useApp();
  const pageVisible = usePageVisible();
  const hibernated = gamingMode && !pageVisible;

  // Defaults + whatever the user remapped in Settings (persisted server-side).
  const shortcuts = useMemo(() => mergeShortcuts(settings.shortcuts), [settings.shortcuts]);

  useKeyboard({
    shortcuts,
    onTogglePlay: togglePlay,
    onNext: next,
    onPrev: prev,
    onSeekBy: seekBy,
    // Land on Library (where results actually render), then focus the header
    // box. Focusing alone left you staring at Home with no visible results.
    onSearchFocus: () => {
      setPage("library");
      // Focus after the page has committed so the header input is on-screen.
      requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("opera:focus-search")));
    },
  });

  // ---- Transient toast (bottom center) ----
  // Auto-dismisses, but pauses while the pointer is over it or focus is inside
  // so a message you're actually reading never vanishes mid-sentence.
  const [toastState, setToast] = useState<ToastDetail | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastStarted = useRef(0);
  const toastLeft = useRef(3200);
  /** True while the pointer/focus holds the toast open (hover pause). */
  const toastPaused = useRef(false);
  const [toastClosing, setToastClosing] = useState(false);
  const toastExitTimer = useRef<number | null>(null);
  /** Matches --dur-fast so the delay and the animation agree. */
  const TOAST_EXIT = 150;

  const armToast = (ms: number) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastLeft.current = ms;
    toastStarted.current = Date.now();
    toastTimer.current = setTimeout(() => dismissToast(), ms);
  };
  const disarmToast = () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = null;
  };
  const pauseToast = () => {
    toastPaused.current = true;
    if (!toastTimer.current) return;
    toastLeft.current = Math.max(700, toastLeft.current - (Date.now() - toastStarted.current));
    disarmToast();
  };
  const resumeToast = () => {
    toastPaused.current = false;
    armToast(toastLeft.current);
  };
  /** Fade the toast out first; only clear it once the animation has run. */
  const dismissToast = () => {
    if (toastExitTimer.current !== null) return;
    disarmToast();
    setToastClosing(true);
    toastExitTimer.current = window.setTimeout(() => {
      toastExitTimer.current = null;
      setToast(null);
      setToastClosing(false);
    }, TOAST_EXIT);
  };

  useEffect(() => onToast(setToast), []);
  useEffect(() => {
    if (toastState) {
      // A new message while one was fading in cancels the pending exit.
      if (toastExitTimer.current !== null) {
        clearTimeout(toastExitTimer.current);
        toastExitTimer.current = null;
      }
      setToastClosing(false);
      // While the pointer holds the toast open, a REPLACEMENT message must
      // also wait — arming it would start counting down under the same hover
      // (mouseenter won't re-fire) and vanish mid-read.
      if (toastPaused.current) toastLeft.current = 3200;
      else armToast(3200);
    } else {
      disarmToast();
      // A dismissed toast never receives mouseleave/blur (the element is
      // gone), so a paused flag armed by hovering it used to stick forever
      // and make every later toast show without any auto-dismiss timer.
      toastPaused.current = false;
    }
    return () => {
      disarmToast();
      if (toastExitTimer.current !== null) clearTimeout(toastExitTimer.current);
    };
  }, [toastState]);

  // Hold the Now Playing panel (and the drop overlay) mounted through their
  // exit animation — React would otherwise unmount them on the frame they close.
  // Matches --dur (220 ms); 200 cut the exit animation short.
  const npPresence = usePresence(npOpen, 220);

  // ---- Drag & drop files/folders onto the window (desktop only) ----
  const [dropping, setDropping] = useState(false);
  const dropPresence = usePresence(dropping, 150);
  const dropDepthRef = useRef(0);
  const handleDrop = useCallback(async (paths: string[]) => {
    if (paths.length === 0) return;
    toast(`Importing ${paths.length} item${paths.length === 1 ? "" : "s"}…`);
    try {
      const r = await api.importPaths(paths);
      const dupNote = r.duplicates > 0 ? ` · ${r.duplicates} duplicate(s) skipped` : "";
      toast(
        `Done — ${r.added} added, ${r.updated} updated${dupNote}, ${r.failed} failed. Total: ${r.totalSongs} songs.`,
      );
    } catch (e) {
      toast(`Import failed: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, []);

  useEffect(() => {
    const getPaths = window.desktopBridge?.getPathForFile;
    if (!getPaths) return; // plain browser — no absolute paths there

    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dropDepthRef.current += 1;
      setDropping(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dropDepthRef.current = Math.max(0, dropDepthRef.current - 1);
      if (dropDepthRef.current === 0) setDropping(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); // stop Electron navigating to the dropped file
      dropDepthRef.current = 0;
      setDropping(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      const paths = files
        .map((f) => window.desktopBridge!.getPathForFile!(f))
        .filter((p): p is string => typeof p === "string" && p.length > 0);
      void handleDrop(paths);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [handleDrop]);

  useEffect(() => {
    if (!hibernated) return;
    const id = window.setTimeout(() => {
      window.desktopBridge?.clearRendererCache?.();
    }, 150);
    return () => window.clearTimeout(id);
  }, [hibernated]);

  if (hibernated) {
    return <div className="app gaming-hibernated" aria-hidden="true" />;
  }

  return (
    <div className={`app ${npOpen ? "np-open" : ""}`}>
      {/* First focusable thing in the DOM: jumps straight past the sidebar. */}
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <Sidebar />
      <main className="content" id="main-content" tabIndex={-1}>
        <AppHeader />
        <div className="content-body">
          {page === "home" && <Home />}
          {page === "library" && <Library />}
          {page === "folders" && <Folders />}
          {page === "favorites" && <Favorites />}
          {page === "settings" && <Settings />}
          {page === "downloads" && <Downloads />}
        </div>
      </main>
      {npPresence.mounted && <NowPlayingPanel closing={npPresence.closing} />}
      <PlayerBar />
      <MobileNav />
      {dropPresence.mounted && (
        <div className={`drop-overlay ${dropPresence.closing ? "is-closing" : ""}`}>
          <div className="drop-card">
            <strong>Drop to import</strong>
            <span>Folders and audio files — both work</span>
          </div>
        </div>
      )}
      {toastState && (
        <div
          className={`toast ${toastState.kind === "error" ? "error" : ""}${
            toastClosing ? " is-closing" : ""
          }`}
          role="status"
          aria-live="polite"
          onMouseEnter={pauseToast}
          onMouseLeave={resumeToast}
          onFocusCapture={pauseToast}
          onBlurCapture={resumeToast}
        >
          {toastState.kind === "error" ? (
            <AlertCircleIcon size={17} className="toast-icon" />
          ) : (
            <CheckCircleIcon size={17} className="toast-icon" />
          )}
          <span className="toast-text">{toastState.message}</span>
          <button
            type="button"
            className="toast-close"
            aria-label="Dismiss notification"
            onClick={dismissToast}
          >
            <XMarkIcon size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
