// CommonJS preload: exposes the tiny desktop bridge to the renderer and
// forwards tray commands via window.postMessage (lesson 9, lesson 12).
"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

ipcRenderer.on("tray:command", (_event, command) => {
  window.postMessage({ type: "opera-tray-command", command }, "*");
});

contextBridge.exposeInMainWorld("desktopBridge", {
  setNowPlaying: (title, playing) => {
    ipcRenderer.send("tray:now-playing", { title, playing });
  },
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
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },
});
