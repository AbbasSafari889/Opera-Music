<div align="center">

<img src="Icon/Opera%20Music%20Icon.png" alt="Opera Music" width="88" />

# Opera Music

**A lightweight, 100% local-first music player and library manager for Windows and the Web.**

[![CI](https://github.com/Yorunuito/Opera-Music/actions/workflows/ci.yml/badge.svg)](https://github.com/Yorunuito/Opera-Music/actions/workflows/ci.yml)
[![Release](https://github.com/Yorunuito/Opera-Music/actions/workflows/release.yml/badge.svg)](https://github.com/Yorunuito/Opera-Music/actions/workflows/release.yml)
[![Version](https://img.shields.io/badge/Version-1.9.1-blue.svg)](#4--run--build-commands)
[![Platform](https://img.shields.io/badge/Platforms-Windows%2010%2F11%20%7C%20Web-orange.svg)](#desktop-app)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13.0-brightgreen.svg)](#requirements)
[![Python](https://img.shields.io/badge/Python%20Engine-%E2%89%A5%203.12-3776AB.svg)](#the-engine)
[![Author](https://img.shields.io/badge/Author-%E3%83%A8%E3%83%AB%E3%83%8C%E3%82%A4%7CYorunuito-blueviolet.svg)](#license)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Font License](https://img.shields.io/badge/Font%20License-OFL%201.1-lightgrey.svg)](web/public/fonts/LICENSE-FONTS.txt)
[![Privacy](https://img.shields.io/badge/Privacy-100%25%20Local--First-purple.svg)](#12--security--privacy-notes)

[Download v1.9.1](#pre-built-binaries-windows) · [Quick Start](#development) · [Architecture](#1--architecture) · [CI & Releases](#ci--automated-releases) · [REST API](#rest-api-reference) · [Troubleshooting](#troubleshooting)

</div>

**Opera Music** is a lightweight, local-first music player and library manager for **Windows** and the **Web** created by **ヨルヌイ|Yorunuito**. Your library database, metadata edits,
cover art and downloads all live **on your disk** — no accounts, no cloud, no uploads, and
no telemetry of any kind. It runs two ways:

- **Web** — a Node.js server on your own machine, opened in your browser over `localhost`.
- **Desktop** — an Electron shell with **full system-tray integration** (now-playing in the
  tray menu, hardware media keys, minimize-to-tray, single-instance). The same Express
  server runs as an embedded child process and the SPA is hosted in a native window.
  An NSIS installer and a portable exe are produced by `npm run dist`.

**Highlights**

- **Backend:** Node.js + TypeScript + Express + `node:sqlite` (SQLite, WAL)
- **Frontend:** React 18 + Vite (TypeScript), hand-rolled CSS design system, no UI framework
- **Playback:** browser `<audio>`; the server streams files with HTTP **Range** support,
  so seeking works on every format the browser can decode
- **UI:** a full Spotify-style interface — sidebar with Home/Search and an expandable
  *Your Library* folder tree, green circular play buttons, card grids, collection headers
  with breadcrumbs, a bottom player bar, a Now-Playing detail panel and a queue drawer
- **Responsive:** desktop (fluid sidebar, thin progress bar above the transport) and mobile
  (bottom tab navigation, compact two-row player, 44 px touch targets) — no horizontal
  overflow from 320 px phones up to 2560 px desktops
- **Covers:** per-song *and* per-folder art, including **animated MP4 "live" covers**
- **Downloads & Metadata:** resolve links from Spotify, Deezer, Apple Music, YouTube, or SoundCloud into your library — listen first, download second; powered by the vendored [Unstream](https://github.com/amiralibg/unstream) backend by [Amirali Beigi](https://github.com/amiralibg) (see [The engine](#the-engine), [`engine/README.md`](engine/README.md), and [`engine/LICENSE`](engine/LICENSE))
- **Backup & restore:** one zip carries the whole library — database, covers, downloads and
  every scanned folder — to a fresh machine with paths remapped automatically; a progress
  bar shows percent/elapsed/ETA while it streams, and you can scope the export to
  chosen folders only
- **Scalability:** designed for **600–5,000+ tracks** — virtualized song tables, paginated
  infinite scroll, indexed queries and nested folder hierarchies with recursive counts
- **Typography:** bundled **Manrope** (400–800) via local `@font-face` — no CDN, fully offline
- **PWA:** installable, offline app shell (production builds)
- **Theme:** system / light / dark, painted before first render

> **Node requirement:** this app uses the built-in `node:sqlite` module, which requires
> **Node.js ≥ 22.13.0** (or ≥ 23.4.0). Run `node --version` first. The rest of the stack
> needs no native modules — everything is pure JavaScript/TypeScript.

### What's New in v1.9.1

- **Ultra-Low RAM Gaming Mode (4 GB RAM / low-CPU / zero-interference profile):** toggleable from the top header (gamepad orb), **Settings → Performance**, or the Windows System Tray:
  - **GPU-off Ultra-Low RAM boot:** when enabled, disables Chromium hardware acceleration (`app.disableHardwareAcceleration()`, eliminating the ~100+ MB GPU process & VRAM usage), caps renderer processes (`--renderer-process-limit=1`), and tightens disk/media/V8 heap caps (`--max-old-space-size=96` renderer, `64` MB server).
  - **UI hibernation on minimize/tray:** when hidden or minimized to tray in Gaming Mode, the React UI tree unmounts into a minimal placeholder and purges Blink/V8/Chromium caches (`webFrame.clearCache()`, `session.clearCache()`, `POST /api/settings/trim`) while audio playback & downloads keep running uninterrupted.
  - **Idle engine auto-shutdown:** automatically stops the Python download sidecar when no downloads are active (freeing ~80–110 MB RAM), re-spawning it lazily on the next download — **Downloads stay 100% enabled**.
  - **Lean UI & SQLite:** disables CSS animations/transitions/blur, skips `<video>` decoders for small thumbnails & folder collages, shrinks pagination (`60` rows) & virtualized overscan (`10` → `2`), throttles background React updates, shrinks SQLite cache (`PRAGMA cache_size = -512; PRAGMA shrink_memory;`), and lowers background CPU priority (`PRIORITY_BELOW_NORMAL`).
- **Always-on offscreen & hidden video auto-stop:** live MP4 covers in `CoverArt` and `Folders` automatically pause via `IntersectionObserver`, `visibilitychange`, and Electron window hide/minimize events.

<details>
<summary>Previous release highlights (v1.9.0 &amp; v1.8.9) &amp; verified test coverage</summary>

- **v1.9.0 — Windows 10 &amp; 11 installer &amp; desktop reliability:**
  - Fixed `nsDialogs::Create 1018` in [`build/installer.nsh`](build/installer.nsh), converted the custom data-folder page to High-DPI dialog units (`u`), normalized trailing slashes, and added a clean OS guard (`WinVer.nsh` / `${AtLeastWin10}`) for Windows 7 / 8 / 8.1.
  - Added `app.setAppUserModelId("com.local.opera-music")`, native multi-DPI `icon.ico` for taskbar &amp; tray, console-free `taskkill` (`windowsHide: true`), `ready-to-show` window reveal, `render-process-gone` crash recovery, `OPERA_DISABLE_GPU=1`, and portable data-dir discovery (`PORTABLE_EXECUTABLE_DIR`).
- **v1.8.9 — 39-bug stability &amp; hardening sweep** across `server/`, `engine/`, `web/`, `desktop/`, and the NSIS installer, plus automated GitHub Actions CI &amp; Windows Releases ([`ci.yml`](.github/workflows/ci.yml), [`release.yml`](.github/workflows/release.yml)) with `SHA256SUMS.txt`.
- **Verified test coverage:**
  - **Python engine (`pytest`):** 201 tests passing (`engine/tests/`, including `test_v189.py`)
  - **End-to-end self-check (`npm test`):** `scripts/selfcheck.cjs`
  - **Bug-hunt suite (`npm run test:hunt`):** 93 checks (`scripts/test_bug_hunt.cjs`)
  - **Regression sweep (`npm run test:sweep`):** 66 + 1.8.9 + 1.9.0 + Gaming Mode checks (`scripts/test_fixes_sweep.cjs`)
  - **Behavioral tests (`node scripts/test_v189.cjs`):** Host gate, query validation, cover MIME/magic bytes, overrides, cycles, reorder dedup, and Gaming Mode API

</details>

---

## Contents

- [1 · Architecture](#1--architecture)
- [2 · Repository layout](#2--repository-layout)
- [3 · Key modules](#3--key-modules)
- [4 · Run & build commands](#4--run--build-commands)
  - [Pre-built Binaries (Windows)](#pre-built-binaries-windows)
  - [CI & Automated Releases](#ci--automated-releases)
- [5 · Music playback logic](#5--music-playback-logic)
- [6 · Folder & favorites management](#6--folder--favorites-management)
- [7 · Cover art handling](#7--cover-art-handling)
- [8 · Scaling to 5,000+ tracks](#8--scaling-to-5000-tracks)
- [9 · Typography](#9--typography)
- [Desktop app](#desktop-app)
- [Scanner: dedup & single-flight safety](#scanner-dedup--single-flight-safety)
- [Downloads: YouTube → library](#downloads-youtube--library)
- [Backup & restore](#backup--restore)
- [10 · Local storage logic](#10--local-storage-logic)
- [11 · Extending the app](#11--extending-the-app)
- [REST API reference](#rest-api-reference)
- [Configuration (environment variables)](#configuration-environment-variables)
- [12 · Security & privacy notes](#12--security--privacy-notes)
- [13 · Invariants the test suite locks down](#13--invariants-the-test-suite-locks-down)
- [Troubleshooting](#troubleshooting)
- [License](#license)
- [A Small Disclaimer Before You Use This](#a-small-disclaimer-before-you-use-this)

---

## 1 · Architecture

The app is split into a **server** (Express REST API + SQLite + file scanning) and a
**web client** (React SPA). The browser never touches your filesystem directly: it calls
the local API, which reads/writes files and the database for you. Audio files are streamed
through `/api/audio/:id` so seeking works, and the `<audio>` element only ever sees an
HTTP URL.

```
┌─────────────────────────── Browser (Opera Music UI) ───────────────────────────┐
│  React SPA: Sidebar · Pages · PlayerBar · Playback engine (HTML5 <audio>)      │
│  Global stores: downloadStore (jobs) · live bus (cross-view refresh)           │
└───────────────▲───────────────────────────────▲────────────────────────────────┘
                │  REST (same origin; Vite proxies in dev)│
┌───────────────┴───────────────────────────────┴────────────────────────────────┐
│  Express server (localhost:3001)                                                │
│  ├─ routes/      library · folders · favorites · scan · covers · settings ·    │
│  │               audio · download                                              │
│  ├─ services/    scanner · metadata · cover · library · settings ·             │
│  │               download · restore · unstream (engine proxy)                  │
│  └─ db.ts        node:sqlite (SQLite, WAL)                                     │
└───────▲──────────────────────────────▲───────────────────────────▲──────────────┘
        │ reads/writes                 │ embedded cover / upload    │ audio bytes
   ┌────┴────┐                    ┌─────┴─────┐                 ┌────┴─────┐
   │  data/  │                    │ data/covers│                │ music folders │
   │library.db│                   │ (persisted)│                │ (your files)  │
   └─────────┘                    └───────────┘                 └──────────────┘
        │
        │ spawns on first use (Downloads page)
   ┌────┴──────────────────────────────┐
   │  engine/  Python FastAPI sidecar  │── yt-dlp / Deezer / iTunes / SoundCloud / Spotify embed
   │  (vendored Unstream backend)      │── jobs in memory, files staged in data/unstream-jobs/
   └───────────────────────────────────┘
```

**Separation of concerns (and why):**

- **UI layer** (`web/src`) — rendering, user interaction, keyboard shortcuts, drag-and-drop.
  No DB or FS access.
- **Playback layer** (`web/src/audio/player.ts`) — a thin, framework-agnostic wrapper over
  `<audio>` that emits typed events.
- **State layer** (`web/src/state/AppContext.tsx`) — queue, current track, shuffle/repeat,
  volume, theme, settings. One source of truth via React Context.
- **Store layer** (`web/src/downloadStore.ts`, `web/src/live.ts`) — out-of-React singletons
  for download jobs (survive page switches *and* reloads) and a cross-view event bus.
- **API layer** (`server/src/routes`) — thin HTTP controllers; parse/validate input, call
  services. A service **can only be reached through a route**, and routes never touch SQL.
- **Service layer** (`server/src/services`) — all business logic (scanning, metadata,
  covers, library, backup/restore, engine proxy).
- **Storage layer** (`server/src/db.ts`) — the single owner of the SQLite schema,
  migrations and connection.
- **Engine layer** (`engine/`) — a vendored Python service for link resolution and
  downloading; the Node server spawns it lazily and proxies its API.

---

## 2 · Repository layout

```
opera-music/
├── .github/workflows/        # GitHub Actions CI (ci.yml) & Windows Release (release.yml)
├── .editorconfig             # consistent UTF-8, LF & indentation rules
├── CONTRIBUTING.md           # workspace guide, conventions & extension points
├── SECURITY.md               # local-first security model & reporting
├── package.json              # npm workspaces (server + web + desktop) + root scripts
├── README.md
├── data/                     # RUNTIME local storage (gitignored; the desktop app uses
│   ├── library.db            #   %USERPROFILE%\Documents\Opera Music instead)
│   ├── covers/               #   persisted cover art (songId.jpg/png, f-<folderId>.…)
│   ├── downloads/            #   finished downloads (becomes a scanned source folder)
│   └── unstream-jobs/        #   engine staging (jail-checked; swept after 72 h)
│
├── desktop/                  # Electron shell + tray (CommonJS main/preload)
│   ├── lib/                  #   modular stores (preferences.cjs, windowState.cjs)
│   ├── main.cjs              #   spawns the server child, BrowserWindow, tray lifecycle
│   ├── preload.cjs           #   contextBridge: setNowPlaying / getDataDir / commands
│   ├── scripts/after-pack.cjs#   rcedit: icon + version metadata into the exe
│   └── package.json          #   electron-builder config (nsis + portable)
│
├── scripts/                  # build & test tooling
│   ├── selfcheck.cjs         #   end-to-end suite against a throwaway data dir (npm test)
│   ├── test_bug_hunt.cjs     #   the 93-check bug hunt: static proof + live HTTP sweep
│   ├── test_fixes_sweep.cjs  #   66 + 1.8.9 regression checks (npm run test:sweep)
│   ├── test_v189.cjs         #   v1.8.9 behavioral security & library regression tests
│   ├── stage-server-deps.cjs #   prod dependency closure → server/dist/node_modules
│   ├── stage-engine-runtime.cjs # bundled Python/ffmpeg/node + relocation smoke test
│   ├── generate-icons.cjs    #   Icon/*.png → build/icon.ico
│   └── after-pack.cjs        #   alias → desktop/scripts/after-pack.cjs
│
├── build/                    # tracked: icon.ico, icon.png, installer.nsh
│                             # gitignored (generated by npm run dist): engine-runtime/, engine-bin/
│
├── Icon/                     # source artwork (PNG + SVG)
│
├── engine/                   # VENDORED download engine (Unstream by Amirali Beigi, Python, MIT)
│   ├── README.md             #   engine technical documentation
│   ├── LICENSE               #   MIT license
│   ├── app/                  #   FastAPI: resolve · search · download · jobs · lyrics
│   │                         #   providers: deezer · itunes · soundcloud · embed · ytdlp
│   │                         #   infra: net (proxy) · limits · analytics · library
│   ├── tests/                #   201-test pytest suite (cancel races, sweeper, lyrics, jail, test_v189.py)
│   ├── pyproject.toml        #   deps: fastapi, uvicorn, yt-dlp, mutagen, …
│   └── uv.lock               #   .venv is created from this on first use (gitignored)
│
├── server/                   # Express + TypeScript + node:sqlite
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts          # entrypoint: open DB, listen, handshake, shutdown
│       ├── app.ts            # Express app: middleware, mount routers, serve UI
│       ├── config.ts         # ports, paths, engine locations, audio extensions
│       ├── db.ts             # node:sqlite open + schema migration + pre-update backup
│       ├── types.ts          # shared server types
│       ├── routes/           # HTTP controllers
│       │   ├── library.ts    #   /api/songs (list/get/update/delete/reorder/play)
│       │   ├── favorites.ts  #   /api/favorites/:id
│       │   ├── folders.ts    #   /api/folders (tree, move, reorder, covers)
│       │   ├── scan.ts       #   /api/scan (folders, scan, drag-drop import)
│       │   ├── covers.ts     #   /api/covers/:id (get + upload)
│       │   ├── settings.ts   #   /api/settings (+ export/restore)
│       │   ├── audio.ts      #   /api/audio/:id (range streaming)
│       │   ├── download.ts   #   /api/download/* (engine proxy)
│       │   └── helpers.ts    #   async wrapper, range streaming, body-size caps
│       └── services/         # business logic
│           ├── scannerService.ts    # walk · fingerprint · upsert · single-flight
│           ├── metadataService.ts   # music-metadata parsing
│           ├── coverService.ts      # cover persistence (user-set vs embedded)
│           ├── libraryService.ts    # songs CRUD, folders, tree, reorder, play history
│           ├── libraryExclusive.ts  # restore / finalize mutual-exclusion lock
│           ├── settingsService.ts   # key/value JSON settings
│           ├── downloadService.ts   # finalize: stage → downloads → import → file
│           ├── restoreService.ts    # backup zip export / import + path remap
│           └── unstreamService.ts   # engine lifecycle + HTTP client
│
└── web/                      # React + Vite + TypeScript (frontend)
    ├── package.json
    ├── vite.config.ts        # dev proxy: /api and /data -> localhost:3001
    ├── index.html            # pre-paint theme script (no flash of the wrong mode)
    ├── public/               # PWA: manifest, service worker, icon, Manrope fonts
    └── src/
        ├── main.tsx          # React bootstrap + download restore + SW registration
        ├── App.tsx           # layout, toasts, window-level drag & drop import
        ├── api.ts            # typed REST client (single notify choke point)
        ├── types.ts
        ├── audio/player.ts   # playback engine (HTMLAudioElement wrapper)
        ├── state/AppContext.tsx  # queue, settings, session, MediaSession, tray bridge
        ├── downloadStore.ts  # global download lifecycle (poll, finalize, resume)
        ├── live.ts           # cross-view event bus + per-URL cover cache keys
        ├── hooks/            # useKeyboard · usePaginatedSongs · usePresence ·
        │                     #   usePageVisible · useVideoActivity · useReducedMotion
        ├── components/       # Sidebar · PlayerBar · SongList · QueuePanel ·
        │                     #   NowPlayingPanel · CoverArt · CoverPicker · Modal ·
        │                     #   ContextMenu · DownloadBubble · ProgressRing · …
        ├── pages/            # Home · Library · Folders · Favorites · Downloads ·
        │                     #   Settings
        └── styles/global.css # design tokens, layout, responsive, reduced-motion
```

---

## 3 · Key modules

| File | Responsibility |
|------|----------------|
| `server/src/db.ts` | Opens SQLite (`node:sqlite`), applies schema + idempotent column migrations, takes a rolling pre-update backup. |
| `server/src/config.ts` | Ports, hosts, data/web dirs, engine locations, `AUDIO_EXTENSIONS`. |
| `server/src/routes/audio.ts` | Streams audio with **HTTP Range** support (seekable playback). |
| `server/src/routes/helpers.ts` | Async wrapper → JSON errors, RFC 7233 range parsing, streaming 25 MB cover cap. |
| `server/src/services/scannerService.ts` | Walks folders, fingerprints files, upserts songs; idempotent rescans, single-flight lock. |
| `server/src/services/metadataService.ts` | Reads ID3/FLAC/… tags + embedded cover via `music-metadata`. |
| `server/src/services/libraryService.ts` | Songs CRUD, search, folder tree/breadcrumbs, reorder, move, play history. |
| `server/src/services/coverService.ts` | Persists covers to `data/covers/`, tracks user-vs-embedded (`cover_modified`). |
| `server/src/services/downloadService.ts` | Moves engine output into `data/downloads/`, imports it, files it under a folder. |
| `server/src/services/restoreService.ts` | Backup export — with live progress reporting and folder scoping — plus restore: receive, validate, swap, remap. |
| `server/src/services/unstreamService.ts` | Spawns/health-checks the Python engine, installs the bundled runtime, proxies its API. |
| `web/src/audio/player.ts` | Play/pause/seek/volume + typed events; the only playback code. |
| `web/src/state/AppContext.tsx` | Queue + now-playing + shuffle/repeat + settings + session restore + MediaSession. |
| `web/src/api.ts` | Typed client for every endpoint; every mutation fires the live bus. |
| `web/src/downloadStore.ts` | Download lifecycle outside React: poll, pause/resume, finalize, resume after reload. |
| `web/src/components/SongList.tsx` | Virtualized song table (windows rows for 5,000+) + edit modal + context menu. |
| `web/src/hooks/usePaginatedSongs.ts` | Infinite-scroll paginated fetching with stale-response guards. |
| `web/src/drag.ts` | Shared drag-and-drop payload helpers (`application/x-opera-song`). |

---

## 4 · Run & build commands

### Pre-built Binaries (Windows)

Ready-to-run **Windows 10 (64-bit) & Windows 11** packages for **v1.9.1** are built automatically on GitHub Actions (`windows-latest`) and published to the
[Releases page](https://github.com/Yorunuito/Opera-Music/releases/latest)
(building locally writes the same installers to `release/`):

> **Windows 7 / 8 / 8.1 note:** Electron (Chromium), Node.js 22+, and Python 3.12+ require Windows 10 or Windows 11. The installer checks the OS version cleanly on launch; on older Windows machines you can still access Opera Music over your LAN from a modern browser.

| Package | Description |
|---|---|
| [`Opera-Music-Setup-1.9.1.exe`](https://github.com/Yorunuito/Opera-Music/releases/download/v1.9.1/Opera-Music-Setup-1.9.1.exe) | **NSIS Installer:** Full Windows setup with custom data directory selection and uninstaller |
| [`Opera-Music-Portable-1.9.1.exe`](https://github.com/Yorunuito/Opera-Music/releases/download/v1.9.1/Opera-Music-Portable-1.9.1.exe) | **Portable Executable:** Standalone single-file, zero installation required |
| [`SHA256SUMS.txt`](https://github.com/Yorunuito/Opera-Music/releases/download/v1.9.1/SHA256SUMS.txt) | **Checksums:** SHA-256 verification hashes for both Windows executables |

When upgrading, keep the same data directory to open your existing library,
favorites, folders, play history, and covers. The installer remembers the
previously selected directory and supports Unicode paths.

### Requirements

| | |
|---|---|
| **Node.js** | ≥ 22.13.0 (`node --version`) |
| **npm** | ships with Node; workspaces are used |
| **Python ≥ 3.12, uv, ffmpeg, node** | only for running the *download engine from a repo checkout*. The installed app bundles all of them (see [Downloads](#downloads-youtube--library)). |

### Development

```bash
npm install          # install server + web + desktop workspaces
npm run dev          # two processes with hot reload
```

```bash
# server: http://localhost:3001   (API + built UI, if present)
# web:    http://localhost:5173   (open this one in dev — it proxies /api and /data)
```

Or run them separately for clearer logs:

```bash
npm run dev:server   # Express with tsx watch on :3001
npm run dev:web      # Vite dev server on :5173
```

### Production build & run

```bash
npm run build        # compiles server to dist/ and bundles the web app
npm start            # node server/dist/index.js  ->  http://localhost:3001
```

A single process then serves both the API and the built UI.

### Type-checking

```bash
npm run typecheck -w server
npm run typecheck -w web
npm run typecheck -w desktop
```

### Tests

```bash
npm test             # builds, then runs scripts/selfcheck.cjs
```

The end-to-end suite boots a real server against a **throwaway data directory** with
generated WAV/MP3 fixtures and a **stub download engine** (no Python, no network). It
covers scanning + dedup, Range streaming, folder hierarchy, settings sanitising, play
history, drag-drop import, covers, backup/restore round-trips (including the progress
API and folder-scope validation), the download resolve → preview → finalize flow, and
every regression case in [§13](#13--invariants-the-test-suite-locks-down).

The comprehensive **bug hunt** — one regression check per fixed bug, plus a sweep of
the whole API — runs the same way:

```bash
npm run test:hunt     # builds, then runs scripts/test_bug_hunt.cjs
```

It has two layers: **66 live** checks against a real server with the stub engine
(scanning, covers, Range streaming, folders/reorder scope, settings, downloads,
backup export/restore, the backup progress API and folder-scoped exports) and **27
static** checks that pin the exact code shape of the UI/Electron fixes a headless run
cannot observe (CoverArt recovery, keyboard guards, tray lifecycle, toast layout,
service worker, ARIA structure).

The **regression sweep** checks the 32 original structural/behavioral fixes,
all 20 fixes from the 1.8.4 audit, the 1.8.5 app-wide focus change, and the 1.8.9
security and library fixes:

```bash
npm run test:sweep        # runs scripts/test_fixes_sweep.cjs (66 + 1.8.9 checks)
node scripts/test_v189.cjs # v1.8.9 behavioral tests (requires npm run build)
```

The engine ships with its own 201-test pytest suite:

```bash
cd engine && uv run pytest -q
```

### CI & Automated Releases

Two GitHub Actions workflows keep every commit and release verified on `windows-latest`:

- **CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):** runs on every push/PR to `main` (and `workflow_dispatch`) — installs Node 24 + Python 3.12 + `uv`, typechecks `server`/`web`/`desktop`, runs `npm run build`, and executes `pytest`, `npm test`, `npm run test:hunt`, `npm run test:sweep`, and `node scripts/test_v189.cjs`.
- **Release ([`.github/workflows/release.yml`](.github/workflows/release.yml)):** triggers on `v*` tag pushes (or `workflow_dispatch`) — verifies version parity across all `package.json` manifests, runs the full test suite, builds the Windows NSIS + Portable installers via `npm run dist` (including the bare-`PATH` relocation smoke test), generates `SHA256SUMS.txt`, and publishes the GitHub Release.

### Exposing the app on your LAN

The API has **no login**, so it binds `127.0.0.1` by default. Sharing on the network is an
explicit opt-in:

```bash
OPERA_HOST=0.0.0.0 npm start     # then open http://<your-ip>:3001
```

Data still stays on your machine, but anyone who can reach that port has full control of
the library — only do this on a network you trust.

---

## 5 · Music playback logic

1. The UI calls `useApp().playSong(song, queue)` → `AppContext` sets the queue and the
   current track **id** (the index is derived, so queue mutations can never point the
   player at the wrong row) and calls `player.load(audioUrl(id))`.
2. The browser `<audio>` requests `GET /api/audio/:id`. Express stats the file and serves
   it; on a `Range:` header it returns `206 Partial Content` so the browser can seek.
3. `player.ts` emits typed events (`timeupdate`, `ended`, `play/pause`, `error`) which
   `AppContext` subscribes to and mirrors into React state (current time, playing flag).
4. On `ended`, `AppContext` advances using the queue: **repeat-one** replays (and counts a
   play); **shuffle** picks a random index; otherwise next (wrapping if **repeat-all**).
   Prev restarts the current track if > 3 s in, else goes back a track.
5. A file that will not decode is **skipped** instead of parking the queue; a streak cap
   stops repeat-all from spinning forever over a queue of broken files.
6. Every start is recorded (`POST /api/songs/:id/play`) with a **30-second de-dupe window**,
   which powers *Recently played* and *Top played* on Home.

Playback itself is pure browser functionality — format support is exactly what the user's
browser supports (typically mp3, flac, ogg, opus, aac/m4a, wav).

**Session restore.** Queue ids + current track + position are persisted (debounced) to
`localStorage` (`opera-session`), with a throttled position checkpoint every 5 s and a
final flush on `pagehide`/`beforeunload`. Reopening the app restores the queue **paused** —
never with unexpected audio.

**OS integration.** `navigator.mediaSession` exposes metadata, transport handlers, the
Windows Now-Playing flyout and its progress bar. On desktop the same commands also arrive
from the tray / hardware media keys; a 400 ms cross-source guard makes sure one keypress
never triggers both routes.

---

## 6 · Folder & favorites management

- **Source folders** (`/api/scan`): absolute folders you ask the app to scan. Registered in
  `music_folders`; songs keep a `folder_id` link. Removing a source folder forgets the
  registration but **keeps the songs**.
- **App folders** (`/api/folders`): internal categories you create *inside* the app
  (e.g. "Chill"), nestable without limit (`app_folders.parent_id`). Songs are assigned via
  `songs.app_folder_id`; deleting a folder sets those songs back to "No folder"
  (`ON DELETE SET NULL`) and removes descendant cover files. Songs are never moved on disk.
- **Move (drag-and-drop):** every song row is draggable — drop it onto a folder in the
  **sidebar** (works from any page), onto a folder card / "Unorganized" in the Folders
  page, or pick the folder from the edit modal or the Now-Playing panel.
  `POST /api/folders/move` sets `app_folder_id` and appends the song to the end of the
  destination's manual order.
- **Reorder (drag-and-drop):** inside a folder, drag rows to change their order;
  `POST /api/songs/reorder` persists `sort_order` (unlisted siblings are shifted past the
  new range instead of colliding with it). The queue drawer is also reorderable
  (client-side, no persistence).
- **Reorder folders:** the ↑/↓ buttons on a card move it among its siblings;
  `POST /api/folders/reorder` persists the order, and the grid, the sidebar and every
  breadcrumb follow it.
- **Spotify-style UI:** the Folders page is a grid of cover cards (folder cover, else a
  2×2 collage of its songs' covers — fetched for up to 300 folders in **one** batched
  request, else a default). Click a card to open it as a collection with the song list,
  cover upload, rename, subfolders and delete.
- **Favorites:** a boolean `songs.favorite`. Toggle via `POST /api/favorites/:id/toggle` or
  set it explicitly (`PUT`, real boolean required — the string `"false"` is a 400). The
  Favorites page lists `favoriteOnly=1`.
- **Play history:** `play_count` / `last_played_at` per song; `order=played` and
  `order=plays` also exclude never-played rows so history never shows filler.

---

## 7 · Cover art handling

- **Scanning:** `metadataService` extracts the embedded `picture` tag and `coverService`
  writes it to `data/covers/<songId>.<ext>`, storing the path on the song row.
  **`cover_modified` means "a person chose this"** — it is set to `1` only by an upload and
  stays `0` for scanner-extracted art, so a rescan refreshes embedded art whenever the
  file's tags change and never overwrites a cover you picked by hand.
- **Upload — songs:** `PUT /api/covers/:id` accepts raw bytes (image **or MP4**), capped at
  **25 MB enforced while the body streams** (never buffered unbounded).
- **Upload — folders:** `PUT /api/folders/:id/cover` sets a folder cover, stored as
  `data/covers/f-<folderId>.<ext>`.
- **Animated/live covers:** an uploaded **MP4** is stored with `.mp4`, flagged
  `cover_video`, and served as `video/mp4` with HTTP Range support. The `CoverArt`
  component renders it as a looping `<video autoplay muted loop playsinline>` — and honours
  `prefers-reduced-motion` by sitting on its first frame instead.
- **Serving:** `GET /api/covers/:id` (songs) and `GET /api/folders/:id/cover` (folders)
  stream the stored file with the right MIME type.
- **Fallback:** a 404 (no cover) makes `CoverArt` render an inline SVG placeholder; folder
  cards fall back to a song-cover collage. Covers persist in `data/covers/` and are carried
  by backups.
- **Cache keys are per-URL:** uploading one cover bumps only that cover's `?v=`, so a single
  change never refetches every thumbnail on screen.

---

## 8 · Scaling to 5,000+ tracks

- **Virtualized rendering** — the song table only mounts the rows visible in the viewport
  (±10 rows of overscan), so scrolling through thousands of tracks keeps the DOM light.
  Scroll work is coalesced to one `requestAnimationFrame` per frame.
- **Paginated fetching** — lists load in pages (300–400 rows) via `limit`/`offset` with a
  `count` of the total; infinite scroll fetches the next page near the bottom. There is no
  "load everything" call, and every request carries a sequence number so a stale response
  from rapid filter changes never overwrites the view.
- **Indexed queries** — SQLite indexes on `app_folder_id`, `(app_folder_id, sort_order)`,
  `favorite`, `folder_id`, `artist`, `album`, `display_title` and `content_hash` keep
  search and folder listing fast. (A 624-file scan completes in ~0.5 s and search across it
  in ~20 ms on a local disk.)
- **Folder hierarchies** — `app_folders.parent_id` supports unlimited nesting. The tree is
  served as a single nested document (`GET /api/folders/tree`) with **recursive** song
  counts (one `GROUP BY`, no N+1) and breadcrumb paths for navigation.
- **Sidebar "Your Library"** renders the tree (expandable, animated with
  `grid-template-rows` so collapsed branches leave the tab order), so large hierarchies stay
  browsable without opening a page.

---

## 9 · Typography

Opera Music ships **Manrope** (400, 500, 600, 700, 800) bundled locally in
`web/public/fonts/` and loaded via `@font-face` with `font-display: swap`. No external font
CDN — consistent typography even fully offline. The design system is built on CSS custom
properties (semantic slots per theme, one motion scale with a hard 350 ms ceiling, one
standard curve) with clamped display sizes for collection headers, letter-spaced uppercase
labels and `tabular-nums` on every number that ticks.

---

## Desktop app

```bash
npm run app          # build + run the desktop shell from the repo (dev mode)
npm run dist         # build → stage deps → stage engine runtime → electron-builder
```

`npm run dist` writes an **NSIS installer** and a **portable exe** to `release/`.

- **Data directory** — resolution order: `OPERA_DATA_DIR` → `resources/opera-music.conf`
  (written by the installer's custom page) → `%USERPROFILE%\Documents\Opera Music`.
  The installed app never writes into Program Files, and the installer refuses a drive
  root as the data folder.
- **Tray integration** — the tray icon shows the current track; its menu has
  Play/Pause, Next, Previous, Show and Quit. Closing the window minimizes to the tray
  (playback continues); quitting happens from the tray menu only.
- **Media keys** — `MediaPlayPause` / `MediaNextTrack` / `MediaPreviousTrack` are registered
  as global shortcuts **only while our audio is playing**, so a paused player leaves the
  keys to Windows (and to whatever else is playing).
- **Single instance** — a second launch restores the existing window instead of starting a
  second server.
- **Crash recovery** — if the server child exits, it is restarted with backoff (up to 3
  times) and only then surfaced as an error dialog.
- **Window state** — position/size/maximized are persisted and validated against the
  current displays, so a monitor change never reopens the window off-screen.
- **Startup toggle** — Settings → Startup flips launch-at-login through the shell bridge.
- **Icon** — `Icon/Opera Music Icon.png` is used everywhere: window, tray, installer and exe
  resources (`scripts/generate-icons.cjs` builds `build/icon.ico`;
  `desktop/scripts/after-pack.cjs` embeds it plus version metadata with `rcedit`).
- **Custom installer page** (`build/installer.nsh`) — asks where library data should live,
  writes `opera-music.conf`, and on uninstall offers to delete *only* the database and
  covers (never a `RMDir /r` over a folder the user pointed at their music).
---

## Scanner: dedup & single-flight safety

The scanner guarantees each audio file is imported exactly once, even across repeated and
overlapping scans:

- **Content fingerprinting** — every file gets a **SHA-256 of the whole file**. If an
  identical file already exists under another path, the copy is skipped (counted as
  `duplicates`) instead of imported, so a file is only ever represented by one row. (This
  used to hash only the first 256 KB + size, which dropped the second copy of two
  same-length album tracks forever — the regression test still locks this down.)
- **Canonical path dedup** — within a single scan, files are deduplicated by their resolved
  real path, so the same file reached via a symlink or overlapping source folders collapses
  to one entry. Symlinks are followed during the walk (they used to be silently skipped).
- **Idempotent re-scans** — files already imported are matched by `file_path` and refreshed
  in place (`upsert` with `COALESCE(*_override, excluded.…)`); unchanged files take a cheap
  pass that compares **size and mtime** against the stored fingerprint, so an in-place edit
  that keeps the file's byte length is still noticed.
- **Single-flight scan lock** — only one scan runs at a time. A second trigger rejects
  immediately with HTTP `409 { scanning: true }`; `GET /api/scan/status` reports the state.
  The Settings button additionally holds a synchronous ref guard.
- **Bounded walk** — recursion stops at depth 32 (logged when capped), hidden directories
  are skipped, files are ingested in batches of 24, and one unreadable file counts as
  `failed` without aborting the batch.
- **Drive roots are refused** — `C:\` (or `/`) is never registered as a source folder:
  scanning one is a **400**, and a stray loose file at the root fails instead, so a later
  backup can never be asked to walk an entire disk.
- **Drag & drop import** — `POST /api/scan/paths` accepts up to 200 mixed paths (folders +
  loose files); non-audio files are ignored, missing paths count as failed.

`ScanResult` reports `added · updated · unchanged · duplicates · failed · totalSongs · elapsedMs`.

---

## Downloads: YouTube → library

The **Download** page (sidebar) turns a link into a library track:

1. **Resolve + find** — `POST /api/download/resolve {url, find:true}` asks the engine for
   metadata **and**, in the same call, locates the audio page for every track (parallel,
   time-boxed). A **single song** prefills editable title/artist and an optional cover; an
   **album or playlist** (Spotify / Deezer / Apple Music / SoundCloud / YouTube) renders as
   a selectable track list with a **folder bar** — the folder's name and cover are editable
   and become a real app folder on save. Tracks whose audio could not be located come back
   with `find_error`, show a **red ⚠ row**, are unselectable and are excluded from the
   download; the rest arrive with `source_url` already set.
2. **Preview / fetch** — `POST /api/download/start {url, trackIds, sources}` creates an
   engine job; `sources` are the find phase's `source_url`s, so those tracks go straight to
   downloading instead of searching again. ▶ on any row fetches just that song and plays it
   back (`GET /api/download/preview/…`, Range-seekable) **before** anything enters the
   library. A per-row ⤓ saves a single track; the main **Download (n)** button saves the
   whole selection into the named folder.
3. **Download (finalize)** — `POST /api/download/finalize {jobId, trackId, title, artist,
   folderId?}` jail-checks the staged path, moves the file into `data/downloads/` under an
   unused name, imports it (the folder becomes a scanned source folder), applies the edited
   title/artist, and files the song under the given folder (collections) or the
   auto-created **Downloads** app folder. Without a custom cover, the artwork embedded in
   the file (catalog cover or YouTube thumbnail) is extracted on import. Identical content
   already in the library is reported as `duplicate` and the extra copy removed.

**Downloads never stop when you switch tabs.** The job runs server-side; a global store
(`web/src/downloadStore.ts`) keeps polling, survives page switches *and* reloads
(localStorage), arbitrates concurrent tabs with the Web Locks API, and auto-finalizes when
the fetch finishes. The header next to Home holds a **glass download bubble** — hollow when
idle, filling from the bottom with a waving green liquid while songs arrive, percent in the
middle and a count tag on its top-right corner; it is the Download entry itself.
**Pause** cancels the engine job (finished files are kept) and **Resume** re-queues the
rest inside the *same* job (`POST /api/download/job/:id/retry/:trackId`); **Discard**
cancels and wipes the staging folder (`…/discard`).

A **preview** is deliberately *not* a download: ▶ fetches one song into a separate
throwaway job (`PreviewState`) that never touches the bubble, never auto-saves, is never
persisted, and is cancelled on page hide — pressing Download on a previewed single song
promotes that same file instead of fetching twice.

### The engine

The engine is a vendored copy of [Unstream](https://github.com/amiralibg/unstream) created by [Amirali Beigi](https://github.com/amiralibg) and living
in this repo under [`engine/`](engine/) — a local Python (FastAPI) service. For complete engine documentation and internals, see [`engine/README.md`](engine/README.md); for licensing terms, see [`engine/LICENSE`](engine/LICENSE). The Node server
spawns it **lazily on first use** (importing yt-dlp is slow) on a free loopback port,
health-checks it for up to 45 s, and proxies its API; `OPERA_UNSTREAM_URL` points at an
already-running instance instead (the test suite uses this). Opera starts jobs at
**192 kbps mp3 with lyrics embedding off**, disables the engine's per-IP rate limits and
job caps (single user, 700+ track playlists are normal), stages files under
`data/unstream-jobs/` and lets the engine sweep abandoned folders after **72 hours**.

| Env | Meaning |
|-----|---------|
| `OPERA_UNSTREAM_DIR` | Run the engine from somewhere other than the bundled `engine/`. |
| `OPERA_UNSTREAM_URL` | Use an already-running engine instead of spawning one. |
| `OPERA_YTDLP_COOKIES` | Browser yt-dlp reads YouTube cookies from (default `firefox` — the documented fix for "sign in to confirm you're not a bot"). |

**The installed app needs nothing on the machine.** The installer bundles the engine's
whole runtime — a pre-synced Python environment (Python 3.12 + every package from
`engine/uv.lock`), `ffmpeg.exe` and `node.exe` — under `resources/engine-runtime` /
`resources/bin`. On first use the server copies the venv into the data directory
(`data/engine-venv`), points it at the bundled interpreter (one `pyvenv.cfg` rewrite),
verifies a release `BUNDLE` stamp so an app update refreshes the environment, and spawns
it: no Python, no uv, no ffmpeg, no node and **no first-run download** on the target
machine. `npm run dist` assembles this via `scripts/stage-engine-runtime.cjs`, which ends
with a relocation smoke test against a bare `PATH`, so an installer that would fail on a
clean PC never gets built.

Developers running from the repo stage nothing: with **Python ≥ 3.12**, **`uv`**, ffmpeg
and node on PATH, `engine/.venv` is created with `uv sync` on first use instead (the old
path, kept as fallback).

> **Legal Notice & Fair Use:** Only download content you own or have explicit rights to archive.
> Metadata is resolved from public web APIs (no private API keys, no DRM circumvention, and
> no decryption of proprietary streams); audio is retrieved solely from public web sources via
> yt-dlp. Users are solely responsible for compliance with applicable local copyright laws.

New endpoints: `GET /api/download/engine` · `POST /api/download/resolve` ·
`POST /api/download/start` · `GET /api/download/job/:id` ·
`POST /api/download/job/:id/cancel` · `POST /api/download/job/:id/retry/:trackId` ·
`POST /api/download/job/:id/discard` · `GET /api/download/preview/:jobId/:trackId` ·
`POST /api/download/finalize`.

---

## Backup & restore

Everything the app owns can be moved as **one zip**:

```bash
# Export — or use Settings → Backup & restore → Export backup
GET /api/settings/export        # streamed straight from disk, never buffered in JS
GET /api/settings/export?folders=1,2   # …or only the chosen app folders
GET /api/settings/export/status        # live progress while it streams
# Import — or use Settings → Backup & restore → Import backup
POST /api/settings/restore      # body: the zip, Content-Type: application/zip
```

**Progress.** While the zip streams, `/export/status` reports `phase`
(`preparing` → `streaming`), `bytes`/`total` and `startedAt`. The Settings card
draws a percent bar with elapsed time and an ETA (the total is computed from
the payload before the first byte moves), and a toast gives the size and
duration the moment the server finishes writing. Exports are single-flight — a
second request while one runs gets **409** — and an aborted download surfaces
as `cancelled: true`.

**Scope.** `/export?folders=…` backs up **only** those app folders: the
snapshot is trimmed to their subtrees (plus the ancestor chain, so breadcrumbs
still resolve) before it is zipped, and the payload then carries just their
songs' audio, covers and folder structure. Restoring such a zip brings back
exactly that set — in the UI this is **Choose folders…** next to *Export
backup*, with a checkbox list of every folder.

**What's inside (format 2):**

| Entry | Contents |
|-------|----------|
| `manifest.json` | app id, format, the exporting data dir, internal + external source folders |
| `library.db` | a `VACUUM INTO` snapshot — consistent even mid-scan |
| `covers/` | every cover art file |
| `downloads/` | every song the app downloaded |
| `<rel>/` | internal source folders that live under the data dir |
| `external/<name>/` | audio from every scanned folder **outside** the data dir, carried under its folder name |

A **scoped** export (`?folders=…`, or *Choose folders…* in Settings) ships this same
layout with a subset: the database holds only the chosen folders' songs plus their
breadcrumb ancestors, and every payload list above is filtered to match — so the zip is
as small as the folders you picked and restores as exactly that set.

**Restore** is built for the "new machine, empty app" case:

1. The manifest is read first (nothing is written until it verifies).
2. The payload is extracted with a **zip-slip jail** under the data dir.
3. The incoming database is swapped in, and the previous one is kept as
   `library.db.before-restore`; if the imported db cannot be opened, the rollback restores
   your library automatically before the error is reported.
4. Every absolute path (songs, source folders, scan dir) is **remapped** — longest prefix
   wins, each path claimed once — so external folders land in
   `<data-dir>/<folder-name>/` and the library plays immediately on the new machine.
5. A summary comes back: `songs · folders · covers · downloads · remapped · external`.

The original audio files are never modified, format-1 zips still restore, and the upload is
capped at 64 GB (streamed to disk with backpressure). A running download blocks the import
in the UI so file handles cannot race the swap.

---

## 10 · Local storage logic

All persistence is **`node:sqlite`** (`DatabaseSync`), opened once in `db.ts` (WAL mode,
`foreign_keys = ON`):

| Table | Purpose |
|-------|---------|
| `settings` | key/value JSON blob (`volume`, `repeatMode`, `shuffle`, `scanDir`, `shortcuts`) |
| `music_folders` | configured source folders (`path` UNIQUE) |
| `app_folders` | internal categories: name, `parent_id`, cover, `position` |
| `songs` | one row per track: path (UNIQUE), tags, duration, favorite, folder assignment, cover, sort order, play history |

**Migrations are additive and guarded:** `ensureColumn()` adds any missing column before
indexes are created, and — because installing a new version must never cost the library —
a **rolling `library.db.bak` snapshot is taken before the first schema upgrade** of a
session (fresh databases and no-op boots skip it).

**Updating is in-place.** 1.8.4–1.9.1 add no breaking table or column changes, so an
existing 1.8.x `library.db` opens unchanged; the installer keeps the data folder
chosen previously, and the pre-update snapshot still runs before any future
column migration.

**App-level metadata editing:** user edits (display title, artist, album) are written to our
own `songs` table, **never back into the audio file**. Each edited field records an
override (`title_override`, `artist_override`, `album_override`) and the rescan upsert
prefers the override over the file's tag — so an edit survives the file itself changing on
disk, while an unedited song keeps tracking its tags. Editing is safe and reversible.

Cover bytes are stored as plain files in `data/covers/` (referenced by a forward-slash
relative path, so a `data/` folder copied across platforms still resolves) — simpler and
lighter than blobs in SQLite.

---

## 11 · Extending the app

- **New metadata fields:** add a column in `db.ts`, expose it in `libraryService` +
  `routes/library.ts`, and surface it in `EditSongModal`.
- **Playlists:** add `playlists` + `playlist_songs` tables and a couple of routes; reuse
  `SongList` and `playQueue`.
- **More formats:** add extensions to `AUDIO_EXTENSIONS` in `config.ts`.
- **Streaming cache / transcoding:** swap the `audio.ts` handler; the UI doesn't change.
- **Album / artist views:** add pages that group by `album`/`artist` and reuse `SongList`.
- **New download providers:** they live in the engine (`engine/app/*.py`); the Node side
  only proxies `resolve`/`download`/`jobs` and needs no change.

---

## REST API reference

Base URL in development: `http://localhost:3001` (the Vite dev server proxies `/api` and
`/data`). All responses are JSON; errors are `{ "error": "…" }`.

### Songs & playback

| Method & path | Purpose |
|---------------|---------|
| `GET /api/songs` | List (`?search=&appFolderId=&favoriteOnly=&order=&limit=&offset=&count=1`) |
| `GET/PATCH/DELETE /api/songs/:id` | Read / edit metadata + favorite + folder / remove (missing id → 404) |
| `POST /api/songs/reorder` | Persist manual drag-and-drop order (`{ ids: [] }`) |
| `POST /api/songs/by-ids` | Rehydrate a saved queue in id order (`{ ids: [] }`, max 20000) |
| `POST /api/songs/:id/play` | Record a play (30 s de-dupe) — powers Recently / Top played |
| `GET /api/audio/:id` | Stream audio with Range support |

`order`: `manual` (sort_order) · `recent` (created_at) · `played` (last_played_at, played
only) · `plays` (play_count, played only) · default (artist, album, track, title).

### Favorites

| Method & path | Purpose |
|---------------|---------|
| `POST /api/favorites/:id/toggle` | Toggle favorite |
| `PUT /api/favorites/:id` | Set favorite — body must be a real boolean |

### Folders

| Method & path | Purpose |
|---------------|---------|
| `GET/POST /api/folders` · `PATCH/DELETE /api/folders/:id` | Flat list / create / rename / delete (cascades children) |
| `GET /api/folders/tree` | Nested hierarchy with recursive counts |
| `GET /api/folders/roots` · `/:id/children` · `/:id/path` · `/:id/songs` | Roots, children, breadcrumbs, paginated folder songs |
| `GET /api/folders/collages?ids=1,2,3` | Up to 4 sample songs per folder in one batched request (max 300 ids) |
| `POST /api/folders/move` | Move a song into/out of a folder (`{ songId, appFolderId }`) |
| `POST /api/folders/reorder` | Persist manual card ordering (`{ ids: [] }`) |
| `GET/PUT /api/folders/:id/cover` | Fetch / upload a folder cover (image or MP4) |

### Scanning

| Method & path | Purpose |
|---------------|---------|
| `POST /api/scan` | Scan a folder (`{ path }`) — 409 while another scan runs |
| `POST /api/scan/paths` | Import a dropped path list (`{ paths: [] }`, max 200) |
| `GET /api/scan/status` | `{ scanning: boolean }` |
| `GET /api/scan/folders` · `DELETE /api/scan/folders/:id` | List / forget source folders (songs are kept) |

### Covers & settings

| Method & path | Purpose |
|---------------|---------|
| `GET/PUT /api/covers/:id` | Fetch / upload a song cover (image or MP4, ≤ 25 MB) |
| `GET/PATCH /api/settings` | Read / update settings (whitelisted keys, clamped values) |
| `GET /api/settings/export` | Stream a full backup zip (everything) |
| `GET /api/settings/export?folders=1,2` | The same, scoped to those app folders — only their songs, covers and structure go into the zip |
| `GET /api/settings/export/status` | Live backup progress: `phase`, `bytes`/`total`, `startedAt`, `finishedAt`, `cancelled`/`error` |
| `POST /api/settings/restore` | Replace the library from an uploaded backup zip |
| `GET /api/health` | Liveness + which shell (`platform`) hosts the UI |

### Downloads (engine proxy)

| Method & path | Purpose |
|---------------|---------|
| `GET /api/download/engine` | Sidecar status for the Downloads banner |
| `POST /api/download/resolve` | `{ url, find? }` → collection (+ per-track `source_url` / `find_error`) |
| `POST /api/download/start` | `{ url, trackIds, sources? }` → `{ jobId }` (max 2000 ids) |
| `GET /api/download/job/:id` | Poll one job (per-track status/progress) |
| `POST /api/download/job/:id/cancel` | Stop a running fetch (the "pause" hit) |
| `POST /api/download/job/:id/retry/:trackId` | Re-queue one track inside the same job ("resume") |
| `POST /api/download/job/:id/discard` | Cancel + delete the staging folder |
| `GET /api/download/preview/:jobId/:trackId` | Stream the fetched file (Range-seekable) |
| `POST /api/download/finalize` | `{ jobId, trackId, title, artist, folderId? }` → import into the library |

---

## Configuration (environment variables)

| Variable | Default | Effect |
|----------|---------|--------|
| `OPERA_PORT` | `3001` | Server port (the desktop shell spawns with `0` for a free port) |
| `OPERA_HOST` | `127.0.0.1` | Bind host — set `0.0.0.0` to expose the app on your LAN |
| `OPERA_DATA_DIR` | `<project>/data` (dev) · `%USERPROFILE%\Documents\Opera Music` (desktop) | Where `library.db`, covers, downloads and staging live |
| `OPERA_WEB_DIR` | `<project>/web/dist` | Where the built web UI is served from (desktop points at packaged resources) |
| `OPERA_UNSTREAM_DIR` | bundled `engine/` | Alternative engine checkout |
| `OPERA_UNSTREAM_URL` | unset | Use an already-running engine instead of spawning one |
| `OPERA_YTDLP_COOKIES` | `firefox` | Browser whose YouTube cookies yt-dlp reads (bot-check workaround) |

---

## 12 · Security & privacy notes

- No external calls at runtime for playback or library features; no analytics, no
  telemetry, no cloud, no accounts.
- The API binds `127.0.0.1` by default precisely because it has **no authentication**;
  LAN exposure is an explicit `OPERA_HOST` opt-in (see [LAN](#exposing-the-app-on-your-lan)).
  Even with LAN mode enabled, the Host/Origin gate only accepts loopback, the machine's
  `<host>.local` mDNS name, and bracketed IPv6 literals — spoofed host headers return `403`.
- `express.json({ limit: "1mb" })` caps request bodies; cover uploads are capped at 25 MB
  **while streaming** and validated against both MIME type and magic bytes (`415` on invalid
  uploads such as SVG); backup uploads are capped at 64 GB (streamed to disk, never held in memory).
- `POST /api/download/start` validates `sources` URLs against an explicit `http:`/`https:`
  allowlist before forwarding to the engine.
- Audio and cover routes resolve paths from the DB (never from user-supplied path strings),
  avoiding arbitrary file reads.
- Download paths coming back from the engine over HTTP are **jailed** to
  `data/unstream-jobs/` before preview/finalize moves anything.
- Restore extraction is **zip-slip jailed** under the data dir, and the manifest is read
  before a single byte is written; a failed swap rolls the previous library back.
- `x-powered-by` is disabled; unexpected errors return generic JSON for 5xx (full detail
  stays in the server log), so nothing leaks to the LAN.
- Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer` and a **Content-Security-Policy** that locks scripts, styles, fonts and
  media to this origin (remote `img` stays allowed only for catalog artwork on the
  Download page); `frame-ancestors 'none'` keeps the app from being embedded.
- The original music files are never written to — the app only reads them (plus writes to
  its own `data/` directory).
- The engine keeps its own guards: an origin check before every handler, unguessable job
  ids as the capability model, rate limits (off for Opera's single-user mode), and a path
  jail for library file ids.
- The service worker never caches `/api` or `/data` responses, and is never registered
  inside the Electron shell (each boot binds a fresh port, i.e. a fresh origin).

---

## 13 · Invariants the test suite locks down

`npm test` builds and then runs `scripts/selfcheck.cjs` against a throwaway data
directory. Beyond the CRUD/streaming happy paths it asserts the behaviours below — each one
previously regressed, and each fails the suite if it is reintroduced:

| Invariant | Why it matters |
|-----------|----------------|
| An older `library.db` is backed up before migration and keeps its rows | Installing a new version must never cost the library |
| A retitled file's `display_title` updates on rescan | `artist` refreshed while `display_title` did not → the list showed a stale title next to fresh metadata |
| Scanner-extracted art leaves `cover_modified = 0` | Otherwise embedded art froze after the first extraction, and the flag stopped meaning "the user chose this" |
| Embedded art re-extracts when the file's art changes | Rescans silently kept the old cover |
| A user-chosen cover survives a rescan | Manual covers must never be overwritten by tag extraction |
| Two same-length files differing after 256 KB are both imported | The old fingerprint hashed only the leading 256 KB + size, so the second copy was dropped as a "duplicate" forever |
| `PATCH`/`DELETE` of a missing id returns `404` | They used to return `200 {}` and `204` respectively |
| Renaming a missing folder returns `404`, not `{ok:true}` | The route ran a no-op UPDATE and confirmed it — same bug class as the song routes |
| `children`/`path`/`songs` of a missing folder return `404` | An empty list would be indistinguishable from "folder exists, no children" |
| `DELETE` of a missing source folder returns `404` | It answered `204` for an id that never existed |
| A user-edited **artist/album** survives a rescan | Only the title had an override; any file change silently reverted the edit |
| A same-size in-place file edit refreshes on rescan | The cheap "unchanged" pass compared only size — mtime is compared too now |
| `displayTitle` cannot be saved empty; `PUT /favorites` needs a real boolean | A blank title rendered a dead row; the string `"false"` coerced to `true` |
| Folder collage samples come back in one batched request | The grid used to fire one request per folder on every refresh |
| `POST /api/folders` validates `parentId` | `Number("abc")` is `NaN` and an unknown id tripped the FK constraint — both surfaced as `500` |
| `search=%` and `search=_` match nothing | Unescaped `LIKE` wildcards made `%` return the whole library |
| Range streaming: 206 slices, suffix/open-ended ranges, 416 for unsatisfiable and inverted | Browsers seek with all three shapes; any wrong answer breaks scrubbing |
| The resolve `sources` map travels through to the engine | The find phase's results must skip the per-track search entirely |
| A staged file outside `data/unstream-jobs/` is refused (400) | The engine's path is untrusted input |
| Export → break → restore brings the library back exactly | The backup is only worth what a restore can prove |
| A backup carries an external scanned folder back inside the data dir | "New machine, empty app" is the whole point of the feature |
| A cancel settles immediately, never feeds retries, and cannot be revived by a concurrent retry | The engine's generation-counter contract (see `engine/tests/test_jobs_cancel.py`) |
| `GET /api/settings/export/status` reports the finished export (`bytes`, `total`, `finishedAt`) | The progress bar and the finish toast are driven entirely by this endpoint |
| `?folders=abc` → 400 and `?folders=999999` → 404 on export | A scoped export must never silently fall back to "everything" |
| mDNS `<machine>.local` and IPv6 literals pass the LAN Host gate while spoofed `evil.<machine>` returns `403` | Prevents DNS-rebinding / host-spoofing without breaking local LAN playback |
| Invalid `appFolderId` query parameter returns `400` | Avoids silently dropping the filter and returning the whole library |
| Untrusted `sources` URLs in `POST /api/download/start` are rejected with `400` | Prevents non-HTTP/unsupported URLs from reaching the download engine |
| Invalid cover MIME types or magic bytes (e.g. `image/svg+xml`) return `415` | Rejects active SVG/script payloads and mismatched binary uploads |
| Blank `artist` / `album` overrides survive rescans (`""` stored) | Clearing a tag in the app must not silently revert to file tags on rescan |
| Cyclic `app_folders` references cannot crash `getFolderTree()` | Guards against stack overflow if parent pointers form a cycle |
| `reorderSongs` deduplicates IDs cleanly | Prevents duplicate IDs in reorder payloads from corrupting `sort_order` |

`display_title` also survives user edits: the rescan upsert uses
`COALESCE(title_override, excluded.display_title)`, so a rename made in the app is
preserved while unedited songs keep tracking their tags.

---

## Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| `npm start` crashes mentioning `node:sqlite` | Node is older than **22.13** — `node --version` and upgrade. |
| Scan says *"A scan is already in progress"* (HTTP 409) | Expected: scans are single-flight. Wait for `GET /api/scan/status` to report `false`. |
| Files in the folder are not imported | Only `AUDIO_EXTENSIONS` count (`.mp3 .m4a .aac .flac .ogg .opus .wav .aiff .aif .wma .mp4`); hidden directories are skipped and recursion stops at depth 32. |
| Scanning a whole drive is refused (HTTP 400) | A drive root is never a source folder — the next backup would walk (and archive) an entire disk. Pick a folder *inside* the drive. |
| A song's title/artist keeps reverting after a scan | Edits made **in the app** are stored as overrides and always win over the file's tags. If a title still reverts, that row has no override yet — open *Edit…* and save it once. |
| Cover does not change after replacing art in the file | Only if you set that cover by hand (`cover_modified = 1`): user-set art is deliberately never overwritten by rescans. Use **Change cover** in the edit modal to pick the new art. |
| Downloads fail with *"sign in to confirm you're not a bot"* | YouTube bot-check. The engine reads cookies from the browser named by `OPERA_YTDLP_COOKIES` (default `firefox`) — point it at a browser signed into YouTube. The installed app bundles everything else. |
| Downloads fail with *"The page needs to be reloaded"* | A broken yt-dlp/YouTube interaction (yt-dlp #17389): with cookies active, the `tv_downgraded` player client fails. Fixed by the bundled yt-dlp 2026.11.23 and by the engine dropping that client from the signed-in defaults — update to 1.8.7+. A custom client list (`YTDLP_PLAYER_CLIENTS`) always wins over the fix. |
| Downloads page says the engine is unavailable (repo checkout) | The engine needs **Python ≥ 3.12 + uv + ffmpeg + node** on PATH; the first run builds `engine/.venv` with `uv sync`. The installed app instead copies its bundled runtime (no Python/uv/network needed). |
| *"The download engine restarted, so this download session is gone"* | The engine is in-memory; a restart loses job state. Songs already finalized are untouched — start the download again. |
| Port already in use | `OPERA_PORT=3456 npm start` (the desktop shell always picks a free port itself). |
| Nothing loads from another device | By design: the server binds `127.0.0.1`. Opt in with `OPERA_HOST=0.0.0.0` — see [LAN](#exposing-the-app-on-your-lan). |
| A restore failed / wrong zip | The previous library is restored automatically from `library.db.before-restore`; the error message says so. Re-import a valid `opera-music-backup-*.zip`. |
| Backup import button disabled | A download is currently fetching or finalizing (it holds file handles). Wait for it to finish or pause/discard it first. |
| Where is my data? | Settings → About shows the active data directory (or `npm run db:path` in the repo): `library.db`, `covers/`, `downloads/`. |

---

## License

- **Source Code & Software:** Licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE). Copyright © 2026 **ヨルヌイ|Yorunuito**.
- **Vendored Download Engine (Unstream):** Vendored from [Unstream](https://github.com/amiralibg/unstream) by [Amirali Beigi](https://github.com/amiralibg), licensed under the [MIT License](engine/LICENSE). Technical documentation lives in [`engine/README.md`](engine/README.md).
- **Bundled Font (Manrope):** Licensed under the [SIL Open Font License 1.1](web/public/fonts/LICENSE-FONTS.txt). Copyright © 2018–2021 The Manrope Project Authors.
- **Trademarks & Fair Use:** Spotify, Apple Music, Deezer, YouTube, and SoundCloud are registered trademarks of their respective owners. Opera Music is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any of these entities. Links from catalog services are used solely to query publicly available metadata; no DRM circumvention or proprietary stream decryption is performed.

---

## A Small Disclaimer Before You Use This

This entire project was built with AI.

I’m not a professional software engineer, and I make absolutely no promise that this code is perfect, bug-free, elegant, or even remotely sane. There may be bugs. There may be weird decisions. There may be moments where you look at the code and quietly question every life choice that led you here.

That said, your computer probably isn’t going to explode.

If it does, though, remember: **I’d be the first person to find out, because I built this thing and I use it myself.**

So please, use the app, enjoy it, experiment with it, break it, improve it, and have fun.

What I **don’t** promise is ongoing maintenance, support, bug fixes, or future updates. I may continue developing this project, I may come back to it later, or I may abandon it and disappear into the digital wilderness. No promises.

And please don’t spend 47 paragraphs explaining that the project has a bug.

**It’s open source. It’s licensed under the GNU GPL v3.0 License.**

Found something broken? Fix it.  
Want a different implementation? Make a fork.  
Think you can do it better? Prove it.

That’s literally what GitHub is for.

Most importantly: **this project is here to be used and enjoyed, not to win a software engineering award.**

Have fun.

