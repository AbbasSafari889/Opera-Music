import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AppProvider } from "./state/AppContext";
import { downloads } from "./downloadStore";
import { initTheme } from "./theme";
import "./styles/global.css";

// Sync with the pre-paint inline script + watch system preference.
initTheme();

// Resume an interrupted download (if any) before the first paint settles —
// the store lives outside React, so progress keeps running across pages.
void downloads.restore();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <AppProvider>
        <App />
      </AppProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);

// Register the PWA service worker in a production-style environment only —
// but NEVER inside Electron: the desktop shell binds PORT=0, so every boot is
// a DIFFERENT origin — each launch accumulated its own registration + cache
// for a dead port that could never be cleaned up (sw.js only controls ITS
// origin).
const isDesktopShell = typeof window.desktopBridge !== "undefined";
if ("serviceWorker" in navigator && import.meta.env.PROD && !isDesktopShell) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* offline shell unavailable — non-fatal */
    });
  });
}
