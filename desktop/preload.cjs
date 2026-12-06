// CommonJS preload: exposes the tiny desktop bridge to the renderer and
// forwards tray commands via window.postMessage (lesson 9, lesson 12).
"use strict";

const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");
let preferences;

function readPreferences() {
  // The preload runs before the frame has committed its URL. Read on the
  // first application call so main can validate the sender's origin.
  preferences ??= ipcRenderer.sendSync("app:read-preferences");
  return preferences;
}

ipcRenderer.on("tray:command", (_event, command) => {
  window.postMessage({ type: "opera-tray-command", command }, "*");
});

ipcRenderer.on("window:visibility", (_event, visible) => {
  window.postMessage({ type: "opera-window-visibility", visible: !!visible }, "*");
});

contextBridge.exposeInMainWorld("desktopBridge", {
  getPreference: (key) => {
    const saved = readPreferences();
    return saved && Object.hasOwn(saved, key) ? saved[key] : null;
  },
  setPreference: (key, value) => {
    if (key !== "opera-session" && key !== "opera-theme") return;
    const saved = readPreferences();
    if (!saved) return;
    if (value === null) delete saved[key];
    else saved[key] = value;
    ipcRenderer.send("app:write-preference", key, value);
  },
  setNowPlaying: (title, playing) => {
    ipcRenderer.send("tray:now-playing", { title, playing });
  },
  setGamingMode: (enabled) => {
    ipcRenderer.send("app:set-gaming-mode", !!enabled);
  },
  clearRendererCache: () => {
    try {
      webFrame.clearCache();
    } catch {
      /* ignore */
    }
    try {
      if (typeof globalThis.gc === "function") globalThis.gc();
    } catch {
      /* ignore */
    }
  },
  getGamingInfo: () => ipcRenderer.invoke("app:get-gaming-info"),
  relaunchApp: () => ipcRenderer.send("app:relaunch"),
  getDataDir: () => ipcRenderer.invoke("app:get-data-dir"),
  getStartup: () => ipcRenderer.invoke("app:get-startup"),
  setStartup: (enabled) => ipcRenderer.invoke("app:set-startup", enabled),
  // Native folder picker (settings scan) — resolves null when cancelled.
  pickFolder: () => ipcRenderer.invoke("app:pick-folder"),
  // Reveal a file in Explorer.
  revealPath: (path) => ipcRenderer.invoke("app:reveal-path", path),
  // Absolute path of an HTML5-dropped File (drag & drop import).
  getPathForFile: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === "function") {
        return webUtils.getPathForFile(file);
      }
      return file && typeof file.path === "string" ? file.path : null;
    } catch {
      return null;
    }
  },
});
