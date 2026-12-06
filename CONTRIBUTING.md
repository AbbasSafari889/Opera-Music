# Contributing to Opera Music

Thank you for contributing to **Opera Music**! This guide explains how the monorepo is structured and how to extend it cleanly.

## Workspace Layout

| Workspace / Directory | Tech | Purpose |
|---|---|---|
| `server/` | Node.js ≥ 22.13, TypeScript, Express, `node:sqlite` | Local REST API, SQLite WAL storage, file scanner, cover persistence, backup/restore, and engine proxy |
| `web/` | React 18, Vite, TypeScript | Single-page UI, HTML5 `<audio>` player, virtualized song table, PWA shell |
| `desktop/` | Electron, CommonJS (`.cjs`) | Native Windows shell, tray integration, media keys, `desktop/lib/` stores, NSIS/Portable packaging |
| `engine/` | Python ≥ 3.12, FastAPI, `uv`, `yt-dlp` | Vendored Unstream download & metadata sidecar (MIT-licensed, see `engine/LICENSE`) |
| `scripts/` | Node.js `.cjs` | Build staging (`stage-server-deps`, `stage-engine-runtime`), regression suites, icon generator |
| `build/` | NSIS + icons | `installer.nsh`, `icon.ico`, `icon.png` |

## Development Commands

```bash
npm install          # install all npm workspaces
npm run dev          # run server (:3001) + Vite web dev server (:5173)
npm run app          # build and launch the Electron desktop shell
npm run check        # typecheck all workspaces + build + regression sweep
npm run test:all     # typecheck + selfcheck + bug hunt + sweep + behavioral tests
cd engine && uv run pytest -q
```

## Extending Opera Music

- **Adding a Server Route & Service:**
  1. Put business logic and SQL in `server/src/services/`.
  2. Expose a thin controller in `server/src/routes/` wrapped with `handle(...)`.
  3. Mount the router in `server/src/app.ts`.
  4. Never touch SQL directly inside route files.
- **Adding a Setting:**
  1. Add the field to `Settings` in `server/src/types.ts` and `web/src/types.ts`.
  2. Add its default and validation in `server/src/services/settingsService.ts` (`DEFAULTS`, `ALLOWED_KEYS`, `sanitizeSettingsPatch`).
  3. Add the default to `initialSettings` in `web/src/state/AppContext.tsx` and surface it in `web/src/pages/Settings.tsx`.
- **Adding a Web Page or Component:**
  1. Add pages under `web/src/pages/` and reusable components under `web/src/components/`.
  2. Route through `api.ts` so the `live.ts` event bus stays synchronized across views.
- **Adding Desktop IPC:**
  1. Register validated handlers (`isAppFrame(event)`) in `desktop/main.cjs` (and helper modules under `desktop/lib/`).
  2. Expose typed methods through `contextBridge` in `desktop/preload.cjs` and `web/src/desktop.d.ts`.

## Pull Request Checklist

- [ ] `npm run check` passes cleanly.
- [ ] `npm run test:all` passes cleanly (and `pytest` if `engine/` changed).
- [ ] New invariants or bug fixes include a regression test in `scripts/` or `engine/tests/`.
- [ ] `engine/LICENSE` and `web/public/fonts/LICENSE-FONTS.txt` remain untouched.
