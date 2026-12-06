// Opera Music desktop shell — spawns the local server as a child and hosts the
// SPA in a BrowserWindow with full tray integration. CommonJS on purpose: this
// file uses the .cjs extension, so Electron loads it as CJS regardless of the
// "type" field in any package.json above it (lesson 12).
"use strict";

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  nativeImage,
  shell,
  dialog,
  globalShortcut,
  screen,
} = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const APP_NAME = "Opera Music";

if (process.platform === "win32") {
  app.setAppUserModelId("com.local.opera-music");
}
if (process.env.OPERA_DISABLE_GPU === "1") {
  app.disableHardwareAcceleration();
}

// ---------------------------------------------------------------------------
// Data directory — the user's library lives in Documents by default so backups
// and reinstallations keep the music collection.  When the NSIS installer
// writes a config file next to the app, we read the chosen path from there
// (lesson: data dir config).
// ---------------------------------------------------------------------------
function readConfFile(cfgPath) {
  try {
    const bytes = fs.readFileSync(cfgPath);
    const text = bytes[0] === 0xff && bytes[1] === 0xfe
      ? bytes.subarray(2).toString("utf16le")
      : bytes.toString("utf8");
    const raw = text.trim();
    return raw || null;
  } catch {
    return null;
  }
}

function defaultDataDir() {
  const legacy = path.join(os.homedir(), "Documents", APP_NAME);
  const native = path.join(app.getPath("documents"), APP_NAME);
  if (fs.existsSync(path.join(legacy, "library.db")) &&
      !fs.existsSync(path.join(native, "library.db"))) return legacy;
  return native;
}

function resolveDataDir() {
  if (process.env.OPERA_DATA_DIR) return process.env.OPERA_DATA_DIR;
  // Portable exe: allow a sibling opera-music.conf or an existing
  // "Opera Music Data" folder next to the portable executable.
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
    const portableConf = readConfFile(path.join(portableDir, "opera-music.conf"));
    if (portableConf) {
      console.log("[desktop] DATA DIR (from portable conf):", portableConf);
      return portableConf;
    }
    const portableData = path.join(portableDir, "Opera Music Data");
    if (fs.existsSync(portableData)) {
      console.log("[desktop] DATA DIR (portable folder):", portableData);
      return portableData;
    }
  }
  // Packaged: NSIS writes the chosen data path to opera-music.conf inside
  // resources/ (matching process.resourcesPath).  The file contains just the
  // raw directory path, one line, no key=value.
  if (app.isPackaged) {
    const cfg = path.join(process.resourcesPath, "opera-music.conf");
    console.log("[desktop] CONFIG PATH:", cfg);
    const fromConf = readConfFile(cfg);
    if (fromConf) {
      console.log("[desktop] DATA DIR (from config):", fromConf);
      return fromConf;
    }
  }
  const fallback = defaultDataDir();
  console.log("[desktop] DATA DIR (fallback):", fallback);
  return fallback;
}

console.log("[desktop] PACKAGED:", app.isPackaged);
console.log("[desktop] RESOURCES:", process.resourcesPath);
const DATA_DIR = resolveDataDir();
console.log("[desktop] DATA DIR (final):", DATA_DIR);

// Resource resolution differs between dev and the installed app:
// - dev:     resources = repo root (<repo>/server/dist, <repo>/web/dist)
// - packaged: resources = process.resourcesPath (resources/server-dist, ...)
// In both cases the server and web build outputs are placed at those locations
// by the electron-builder extraResources config / the build step (lesson 2).
const SERVER_INDEX = app.isPackaged
  ? path.join(process.resourcesPath, "server-dist", "index.js")
  : path.join(app.getAppPath(), "..", "server", "dist", "index.js");
// Web assets directory for the server to serve. In dev, the SPA build lives at
// <repo>/web/dist; in the packaged app at resources/web-dist.
const WEB_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "web-dist")
  : path.join(app.getAppPath(), "..", "web", "dist");

const READY_RE = /^OPA_SERVER_READY (\d+)$/m;

const prefsFile = path.join(DATA_DIR, "desktop-preferences.json");
const prefsKeys = new Set(["opera-session", "opera-theme", "opera-gaming-mode"]);

function readInitialGamingMode() {
  try {
    const saved = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
    return saved?.["opera-gaming-mode"] === "1";
  } catch {
    return false;
  }
}

let gamingMode = readInitialGamingMode();
const startedInGamingMode = gamingMode;
if (gamingMode) {
  // Eliminate the ~100–160 MB Chromium GPU process + VRAM allocation completely.
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("renderer-process-limit", "1");
  app.commandLine.appendSwitch("disk-cache-size", "10485760");
  app.commandLine.appendSwitch("media-cache-size", "4194304");
  app.commandLine.appendSwitch("js-flags", "--max-old-space-size=96 --optimize-for-size --expose-gc");
  app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  app.commandLine.appendSwitch("disable-domain-reliability");
  app.commandLine.appendSwitch("disable-sync");
  app.commandLine.appendSwitch("no-pings");
  app.commandLine.appendSwitch("metrics-recording-only");
}

let mainWindow = null;
let tray = null;
let serverProc = null;
let appOrigin = "";
let prevAppOrigin = "";
let quitting = false;
let nowPlayingTitle = APP_NAME;
let isPlaying = false;

function trimWindowMemory() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      void mainWindow.webContents.session.clearCache().catch(() => undefined);
      void mainWindow.webContents.session.clearCodeCaches({}).catch(() => undefined);
    } catch {
      /* ignore */
    }
  }
  if (typeof globalThis.gc === "function") {
    try {
      globalThis.gc();
    } catch {
      /* ignore */
    }
  }
  if (appOrigin) {
    try {
      const req = require("node:http").request(`${appOrigin}/api/settings/trim`, {
        method: "POST",
        timeout: 2000,
      });
      req.on("error", () => undefined);
      req.end();
    } catch {
      /* ignore */
    }
  }
}

function applyDesktopPerformanceProfile(enabled) {
  const prio = enabled
    ? os.constants.priority.PRIORITY_BELOW_NORMAL
    : os.constants.priority.PRIORITY_NORMAL;
  try {
    os.setPriority(process.pid, prio);
  } catch {
    /* ignore */
  }
  if (serverProc && serverProc.pid) {
    try {
      os.setPriority(serverProc.pid, prio);
    } catch {
      /* ignore */
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.setBackgroundThrottling(true);
    } catch {
      /* ignore */
    }
    if (enabled) trimWindowMemory();
  }
}

// ---------------------------------------------------------------------------
// Single instance — a second launch focuses the existing window instead of
// starting a second server (lesson 7).
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  // Registered INSIDE the lock branch: the losing instance calls quit() above,
  // but a module-scope whenReady still ran startServer() — spawning a full
  // server child (opening library.db, binding a port) during its own shutdown.
  app.whenReady().then(() => {
    app.setName(APP_NAME);
    // Tray FIRST: if the server never reaches the ready line (spawn error,
    // repeated crashes), openWindow() is never called — without a tray the
    // process was invisible, unquittable, and held the single-instance lock
    // forever (only Task Manager could end it).
    try {
      createTray();
    } catch (err) {
      console.warn("[desktop] tray creation failed:", err);
    }
    startServer();
  });
}

// ---------------------------------------------------------------------------
// Server child — the Electron binary itself, re-run as plain Node (bundled
// Node is ≥22.13, so node:sqlite works). PORT=0 lets the OS pick a free port;
// the ready line carries it back (lesson 3).
// ---------------------------------------------------------------------------
function startServer() {
  // The configured data dir can go bad AFTER install (unplugged drive, moved
  // Documents, hand-edited conf). Unguarded, mkdirSync threw inside the
  // whenReady promise → an unhandled rejection dialog and a dead app with no
  // recovery path.
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    dialogError(
      "Cannot use the data folder",
      `Opera Music could not create its data folder:\n\n${DATA_DIR}\n\n${String(
        err && err.message ? err.message : err,
      )}\n\nFix or remove opera-music.conf (next to the app's resources) to pick another location.`,
    );
    return; // no server, but the TRAY above still offers Show/Quit
  }
  const serverArgs = gamingMode
    ? ["--max-old-space-size=64", "--optimize-for-size", "--expose-gc", SERVER_INDEX]
    : [SERVER_INDEX];
  serverProc = spawn(process.execPath, serverArgs, {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      OPA_SERVER_READY: "1",
      OPERA_PORT: "0",
      OPERA_HOST: "127.0.0.1",
      OPERA_DATA_DIR: DATA_DIR,
      OPERA_WEB_DIR: WEB_DIR,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  applyDesktopPerformanceProfile(gamingMode);

  let buffer = "";
  serverProc.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);
    buffer += text;
    const m = buffer.match(READY_RE);
    if (m) {
      // Keep whatever was printed AFTER the handshake in the same chunk (the
      // old `buffer = ""` silently dropped it).
      buffer = buffer.slice((m.index ?? 0) + m[0].length);
      // A healthy boot resets the backoff budget: `restarts` used to be
      // lifetime-only, so three sporadic crashes over days permanently disabled
      // auto-restart even though every boot in between was fine.
      restarts = 0;
      const port = Number(m[1]);
      const url = `http://127.0.0.1:${port}`;
      if (appOrigin && appOrigin !== url) prevAppOrigin = appOrigin;
      appOrigin = url;
      console.log(`[desktop] server ready on ${url}`);
      // On a restart the port differs (PORT=0), so point the existing window at
      // the new instance rather than opening a second window/tray.
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.once("did-finish-load", () => {
          prevAppOrigin = "";
        });
        mainWindow.loadURL(url);
      } else openWindow(port);
    }
    // Cap UNCONDITIONALLY: a server that never prints the ready line — or
    // simply keeps logging after it — grew this buffer without bound (the old
    // slice only ran inside the match branch, so both leak paths stayed open).
    if (buffer.length > 4096) buffer = buffer.slice(-4096);
  });
  serverProc.stderr.on("data", (chunk) => process.stderr.write(chunk.toString()));

  serverProc.on("error", (err) => {
    console.error("[desktop] failed to start server:", err);
    dialogError("Server failed to start", String(err));
  });
  serverProc.on("exit", (code) => {
    serverProc = null;
    console.error(`[desktop] server exited (code ${code})`);
    if (quitting) return;
    // Without this the app just kept a dead window: there was no recovery path
    // short of quitting and relaunching. Retry a few times with backoff, then
    // surface the error instead of looping forever.
    restarts += 1;
    if (restarts > MAX_RESTARTS) {
      dialogError("Server exited unexpectedly", `Code ${code}`);
      return;
    }
    const delay = 500 * restarts;
    console.warn(`[desktop] restarting server (${restarts}/${MAX_RESTARTS}) in ${delay}ms`);
    setTimeout(() => {
      if (!quitting) startServer();
    }, delay);
  });
}

let restarts = 0;
const MAX_RESTARTS = 3;

function dialogError(title, message) {
  dialog.showErrorBox(title, message);
}

// ---------------------------------------------------------------------------
// Window state — remember position/size/maximized across restarts (small JSON
// in userData; validated against the current displays so a monitor change
// never reopens the window off-screen).
// ---------------------------------------------------------------------------
function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(windowStateFile(), "utf8"));
    if (
      s &&
      [s.x, s.y, s.width, s.height].every(Number.isFinite) &&
      s.width >= 940 &&
      s.height >= 600
    ) {
      // At least ~80px of the title strip must land on some display.
      const visible = screen.getAllDisplays().some((d) => {
        const wa = d.workArea;
        return (
          s.x < wa.x + wa.width - 80 &&
          s.x + s.width > wa.x + 80 &&
          s.y < wa.y + wa.height - 40 &&
          s.y + s.height > wa.y + 40
        );
      });
      if (visible) return s;
    }
  } catch {
    /* no/corrupt state file — use defaults */
  }
  return null;
}

let stateSaveTimer = null;
function saveWindowState(immediate = false) {
  if (!mainWindow || mainWindow.isMinimized() || mainWindow.isDestroyed()) return;
  const write = () => {
    stateSaveTimer = null;
    try {
      const b = mainWindow.getNormalBounds();
      const st = { ...b, maximized: mainWindow.isMaximized() };
      fs.mkdirSync(path.dirname(windowStateFile()), { recursive: true });
      fs.writeFileSync(windowStateFile(), JSON.stringify(st));
    } catch (err) {
      console.warn("[desktop] could not save window state:", err.message);
    }
  };
  if (stateSaveTimer) clearTimeout(stateSaveTimer);
  if (immediate) write();
  else stateSaveTimer = setTimeout(write, 400);
}

// ---------------------------------------------------------------------------
// Window + tray
// ---------------------------------------------------------------------------
function openWindow(port) {
  const url = `http://127.0.0.1:${port}`;
  const st = loadWindowState();

  mainWindow = new BrowserWindow({
    width: st ? st.width : 1280,
    height: st ? st.height : 800,
    x: st ? st.x : undefined,
    y: st ? st.y : undefined,
    minWidth: 940,
    minHeight: 600,
    show: false,
    title: APP_NAME,
    icon: brandIconPath(),
    backgroundColor: "#121212",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.cjs"),
      spellcheck: false,
    },
  });

  let revealed = false;
  let revealTimer = null;
  const revealWindow = () => {
    if (revealed) return;
    revealed = true;
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (st && st.maximized) mainWindow.maximize();
    mainWindow.show();
  };
  mainWindow.once("ready-to-show", revealWindow);
  revealTimer = setTimeout(revealWindow, 3000);

  let rendererReloads = 0;
  mainWindow.webContents.on("did-finish-load", () => {
    rendererReloads = 0;
  });
  mainWindow.webContents.on("render-process-gone", (_ev, details) => {
    if (quitting || details?.reason === "clean-exit") return;
    rendererReloads += 1;
    console.warn(`[desktop] renderer process gone (${details?.reason}); reload ${rendererReloads}/2`);
    if (rendererReloads <= 2 && mainWindow && !mainWindow.isDestroyed() && appOrigin) {
      mainWindow.loadURL(appOrigin);
    } else {
      dialogError(
        "Display process stopped",
        `Opera Music's display process stopped (${details?.reason || "unknown"}).\n\nYou can restart Opera Music, or launch with OPERA_DISABLE_GPU=1 if this is a graphics driver issue.`,
      );
    }
  });
  mainWindow.on("closed", () => {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  });

  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (!isAppUrl(event.url)) event.preventDefault();
  });
  mainWindow.loadURL(url);
  // The app has no in-window browser; external links (e.g. "Open link" on the
  // Download page) belong in the user's browser. Denying every window made
  // those anchors silently dead.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
    return { action: "deny" };
  });

  // Track geometry so the next launch reopens exactly here.
  ["resize", "move", "maximize", "unmaximize"].forEach((ev) =>
    mainWindow.on(ev, () => saveWindowState()),
  );

  mainWindow.on("close", (e) => {
    saveWindowState(true);
    // Minimize to tray instead of quitting; quit happens only via tray/Quit.
    if (!quitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  const notifyVisibility = (visible) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window:visibility", visible);
    }
    if (!visible && gamingMode) trimWindowMemory();
  };
  mainWindow.on("hide", () => notifyVisibility(false));
  mainWindow.on("minimize", () => notifyVisibility(false));
  mainWindow.on("show", () => notifyVisibility(true));
  mainWindow.on("restore", () => notifyVisibility(true));

  applyDesktopPerformanceProfile(gamingMode);

  // Never quit when the window closes — the app lives in the tray. The
  // listener itself lives at module scope (registered once below); it used to
  // sit in here, where a recreated window would stack a fresh copy each time.

  createTray(); // no-op when whenReady already created it
}

function createTray() {
  if (tray) return; // idempotent: created early at whenReady, before the server
  const iconPath = brandIconPath();
  const image = nativeImage.createFromPath(iconPath);
  const trayIcon = image.isEmpty()
    ? nativeImage.createEmpty()
    : process.platform === "win32" && iconPath.toLowerCase().endsWith(".ico")
      ? image
      : image.resize({ width: 16, height: 16 });
  tray = new Tray(trayIcon);
  tray.setToolTip(`${APP_NAME}${nowPlayingTitle !== APP_NAME ? ` — ${nowPlayingTitle}` : ""}`);
  tray.on("click", toggleMainWindow);
  tray.on("double-click", showMainWindow);
  tray.setContextMenu(buildMenu());
}

function buildMenu() {
  return Menu.buildFromTemplate([
    { label: `${isPlaying ? "⏸" : "▶"}  ${nowPlayingTitle}`, enabled: false },
    { type: "separator" },
    {
      label: isPlaying ? "Pause" : "Play",
      click: () => sendTrayCommand("toggle-play"),
    },
    { label: "Next", click: () => sendTrayCommand("next") },
    { label: "Previous", click: () => sendTrayCommand("prev") },
    { type: "separator" },
    {
      label: "Gaming Mode",
      type: "checkbox",
      checked: gamingMode,
      click: () => sendTrayCommand("toggle-gaming-mode"),
    },
    { label: "Show Opera Music", click: showMainWindow },
    { label: "Quit", click: quitApp },
  ]);
}

function sendTrayCommand(command) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("tray:command", command);
  }
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) mainWindow.hide();
  else showMainWindow();
}

function quitApp() {
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------
// Icon paths — dev and packaged layouts differ (lesson 6).
// ---------------------------------------------------------------------------
function brandIconPath() {
  if (app.isPackaged) {
    // extraResources copies build/icon.ico and build/icon.png → resources/brand/;
    // "build/" is not in the files array, so resources/app/build/ does not exist.
    if (process.platform === "win32") {
      const ico = path.join(process.resourcesPath, "brand", "icon.ico");
      if (fs.existsSync(ico)) return ico;
    }
    return path.join(process.resourcesPath, "brand", "icon.png");
  }
  // Dev: the desktop workspace is nested inside the repo; build/ and Icon/ are
  // siblings of it. app.getAppPath() points at the desktop workspace itself.
  if (process.platform === "win32") {
    const ico = path.join(app.getAppPath(), "..", "build", "icon.ico");
    if (fs.existsSync(ico)) return ico;
  }
  return path.join(app.getAppPath(), "..", "build", "icon.png");
}

// ---------------------------------------------------------------------------
// Renderer bridge (lesson 9): now-playing state flows renderer -> tray.
// ---------------------------------------------------------------------------
function isAppUrl(url, allowPrevOrigin = false) {
  try {
    const origin = new URL(url).origin;
    return origin === appOrigin || (allowPrevOrigin && !!prevAppOrigin && origin === prevAppOrigin);
  } catch {
    return false;
  }
}

function isAppFrame(event, allowPrevOrigin = false) {
  return event.sender === mainWindow?.webContents &&
    event.senderFrame === event.sender.mainFrame &&
    isAppUrl(event.senderFrame.url, allowPrevOrigin);
}

// The server gets a new HTTP origin at each start, so renderer localStorage
// cannot retain the playback session or theme across desktop launches.
let prefs;
function loadPrefsMap() {
  if (!prefs) {
    try {
      const saved = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      prefs = Object.fromEntries([...prefsKeys]
        .filter((key) => typeof saved?.[key] === "string")
        .map((key) => [key, saved[key]]));
    } catch {
      prefs = {};
    }
  }
  return prefs;
}

function savePrefsMap(next) {
  const tmp = prefsFile + ".tmp";
  try {
    fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, prefsFile);
  } catch (err) {
    console.warn("[desktop] could not save preferences:", err.message);
  }
}

ipcMain.on("app:read-preferences", (event) => {
  if (!isAppFrame(event)) {
    event.returnValue = null;
    return;
  }
  event.returnValue = loadPrefsMap();
});

ipcMain.on("app:write-preference", (event, key, value) => {
  if (!isAppFrame(event, true) || !prefsKeys.has(key) || !prefs ||
      (value !== null && (typeof value !== "string" || value.length > 524288))) return;
  if (value === null) delete prefs[key];
  else prefs[key] = value;
  savePrefsMap(prefs);
});

ipcMain.on("app:set-gaming-mode", (event, enabled) => {
  if (!isAppFrame(event)) return;
  gamingMode = !!enabled;
  const map = loadPrefsMap();
  map["opera-gaming-mode"] = gamingMode ? "1" : "0";
  savePrefsMap(map);
  tray?.setContextMenu(buildMenu());
  applyDesktopPerformanceProfile(gamingMode);
});

ipcMain.handle("app:get-gaming-info", (event) => {
  if (!isAppFrame(event)) return null;
  return {
    active: gamingMode,
    ultraLowRamBoot: startedInGamingMode || process.env.OPERA_DISABLE_GPU === "1",
  };
});

ipcMain.on("app:relaunch", (event) => {
  if (!isAppFrame(event)) return;
  app.relaunch();
  quitApp();
});

ipcMain.on("tray:now-playing", (event, payload) => {
  if (!isAppFrame(event)) return;
  const { title, playing } = payload || {};
  const changed = isPlaying !== !!playing;
  nowPlayingTitle = typeof title === "string" && title.trim() ? title.trim() : APP_NAME;
  isPlaying = !!playing;
  tray?.setContextMenu(buildMenu());
  tray?.setToolTip(`${APP_NAME} — ${nowPlayingTitle}${isPlaying ? " (playing)" : ""}`);
  // Own the hardware media keys ONLY while our audio is playing — paused,
  // the keys fall back to Windows' normal routing (SMTC / mediaSession), so
  // a YouTube video in the browser keeps its own transport controls.
  if (changed) setMediaKeys(isPlaying);
});

ipcMain.handle("app:get-data-dir", (event) => {
  if (!isAppFrame(event)) return null;
  return DATA_DIR;
});

// ---------------------------------------------------------------------------
// Launch-at-login (Windows startup) — toggled from Settings → Startup.
// ---------------------------------------------------------------------------
ipcMain.handle("app:get-startup", (event) => {
  if (!isAppFrame(event)) return false;
  try {
    return !!app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
});

ipcMain.handle("app:set-startup", (event, enabled) => {
  if (!isAppFrame(event)) return false;
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      // Packaged: launch the installed exe directly (no arguments needed).
      // Dev: process.execPath is the bare electron.exe — without the app path
      // in args, login would open Electron's default window, not Opera Music.
      args: app.isPackaged ? [] : [app.getAppPath()],
    });
  } catch (err) {
    console.error("[desktop] failed to set startup item:", err);
  }
  return !!app.getLoginItemSettings().openAtLogin;
});

// ---------------------------------------------------------------------------
// Native folder picker (Settings → Browse…) and Explorer reveal.
// ---------------------------------------------------------------------------
ipcMain.handle("app:pick-folder", async (event) => {
  if (!isAppFrame(event)) return null;
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const opts = {
    title: "Choose a music folder",
    properties: ["openDirectory", "createDirectory"],
  };
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

ipcMain.handle("app:reveal-path", (event, target) => {
  if (!isAppFrame(event)) return;
  if (typeof target === "string" && target.trim()) shell.showItemInFolder(target);
});

// ---------------------------------------------------------------------------
// Global media shortcuts — registered only while our playback is active (see
// tray:now-playing). The renderer's tray:command channel routes them to the
// same actions as the UI; Media Session (renderer) covers the OS flyout.
// ---------------------------------------------------------------------------
const MEDIA_BINDINGS = [
  ["MediaPlayPause", "toggle-play"],
  ["MediaNextTrack", "next"],
  ["MediaPreviousTrack", "prev"],
];

function setMediaKeys(enabled) {
  for (const [accelerator, command] of MEDIA_BINDINGS) {
    try {
      if (enabled) {
        const ok = globalShortcut.register(accelerator, () => sendTrayCommand(command));
        if (!ok) console.warn(`[desktop] media shortcut unavailable: ${accelerator}`);
      } else {
        globalShortcut.unregister(accelerator);
      }
    } catch (err) {
      console.warn(`[desktop] media shortcut failed (${accelerator}):`, err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// (app.whenReady lives inside the single-instance branch above.)

// Registered once at module level: it used to live inside startServer(), which
// would have stacked a fresh listener on every restart below.
// Hard-kill the child on quit (Windows); SQLite WAL is crash-safe, and the
// child's SIGINT handlers never fire on a hard kill (lesson 7).
app.on("before-quit", () => {
  quitting = true;
  if (serverProc && serverProc.exitCode === null && !serverProc.killed) {
    // Windows: a plain kill() is a TerminateProcess — the server's own
    // shutdown handlers (which also stop the Python download engine) never
    // run, and its child processes would be orphaned. Kill the whole tree.
    if (process.platform === "win32") {
      try {
        require("node:child_process").execFileSync(
          "taskkill",
          ["/PID", String(serverProc.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
      } catch {
        serverProc.kill();
      }
    } else {
      serverProc.kill();
    }
  }
});

app.on("child-process-gone", (_ev, details) => {
  console.warn("[desktop] child process gone:", details?.type, details?.reason);
});

// Never quit when the window closes — the app lives in the tray (lesson 7).
// Registered once at module level so it can never stack.
app.on("window-all-closed", () => {});

// Flush geometry on real quit (close-to-tray never reaches here).
app.on("before-quit", () => saveWindowState(true));
app.on("will-quit", () => {
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* already gone */
  }
});
