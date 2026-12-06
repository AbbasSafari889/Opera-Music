import { Router } from "express";
import { handle } from "./helpers.js";
import { getAppFolder } from "../services/libraryService.js";
import { getSettings, trimServerMemory, updateSettings } from "../services/settingsService.js";
import {
  getBackupProgress,
  receiveAndRestore,
  RestoreError,
  streamBackup,
} from "../services/restoreService.js";
import type { Settings, ShortcutAction } from "../types.js";

export const settingsRouter = Router();

// Allow only known settings keys through — prevents arbitrary keys from
// polluting the JSON blob in the database.
const ALLOWED_KEYS: ReadonlyArray<keyof Settings> = [
  "volume",
  "repeatMode",
  "shuffle",
  "gamingMode",
  "scanDir",
  "shortcuts",
];

const SHORTCUT_ACTIONS: ReadonlyArray<ShortcutAction> = [
  "togglePlay",
  "next",
  "prev",
  "seekBack",
  "seekFwd",
  "search",
];

function sanitizePatch(body: unknown): Partial<Settings> {
  if (!body || typeof body !== "object") return {};
  const src = body as Record<string, unknown>;
  const out: Partial<Settings> = {};
  for (const key of ALLOWED_KEYS) {
    if (!(key in src)) continue;
    const v = src[key];
    switch (key) {
      case "volume":
        if (typeof v === "number" && Number.isFinite(v)) out.volume = Math.max(0, Math.min(1, v));
        break;
      case "repeatMode":
        if (v === "off" || v === "all" || v === "one") out.repeatMode = v;
        break;
      case "shuffle":
        if (typeof v === "number") out.shuffle = v ? 1 : 0;
        else if (typeof v === "boolean") out.shuffle = v ? 1 : 0;
        break;
      case "gamingMode":
        if (typeof v === "number") out.gamingMode = v ? 1 : 0;
        else if (typeof v === "boolean") out.gamingMode = v ? 1 : 0;
        break;
      case "scanDir":
        // Cap the length so an unbounded string can never bloat the settings
        // blob (Windows paths are well under 1 KB even for deep trees).
        if (typeof v === "string" && v.length <= 4096) out.scanDir = v;
        break;
      case "shortcuts": {
        // Only known actions, only sane combo strings — no arbitrary keys/values.
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const src2 = v as Record<string, unknown>;
          const clean: Partial<Record<ShortcutAction, string>> = {};
          for (const action of SHORTCUT_ACTIONS) {
            const combo = src2[action];
            if (typeof combo === "string") {
              const trimmed = combo.trim();
              if (trimmed.length >= 1 && trimmed.length <= 40) clean[action] = trimmed;
            }
          }
          out.shortcuts = clean;
        }
        break;
      }
    }
  }
  return out;
}

// GET /api/settings
settingsRouter.get(
  "/",
  handle(async (_req, res) => {
    res.json({ settings: getSettings() });
  }),
);

// PATCH /api/settings  — merge a partial patch
settingsRouter.patch(
  "/",
  handle(async (req, res) => {
    const patch = sanitizePatch(req.body);
    const settings = updateSettings(patch);
    res.json({ settings });
  }),
);

// POST /api/settings/trim — release SQLite pages, run GC, and stop idle engine
settingsRouter.post(
  "/trim",
  handle(async (_req, res) => {
    await trimServerMemory();
    res.json({ ok: true });
  }),
);

// GET /api/settings/export[?folders=1,2] — stream a backup zip (db + covers +
// downloads + every scanned folder). With `folders`, the snapshot is trimmed
// to those app folders' subtrees first, so only their songs' audio, covers
// and structure go into the zip (a smaller, self-consistent subset).
settingsRouter.get(
  "/export",
  handle(async (req, res) => {
    let appFolderIds: number[] | undefined;
    const raw = typeof req.query.folders === "string" ? req.query.folders.trim() : "";
    if (raw) {
      appFolderIds = [
        ...new Set(
          raw
            .split(",")
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n >= 1),
        ),
      ];
      if (appFolderIds.length === 0) {
        return res
          .status(400)
          .json({ error: "folders must be a comma-separated list of folder ids" });
      }
      // One ? per kept folder lands in two NOT IN clauses inside applyScope;
      // an unbounded list used to be able to cross SQLite's variable cap and
      // surface as a generic 500 mid-prepare.
      if (appFolderIds.length > 1000) {
        return res.status(400).json({ error: "Too many folders in one export (max 1000)" });
      }
      for (const id of appFolderIds) {
        if (!getAppFolder(id)) return res.status(404).json({ error: `Folder ${id} not found` });
      }
    }
    await streamBackup(res, { appFolderIds });
  }),
);

// GET /api/settings/export/status — polled by the Settings page while an
// export runs (percent / elapsed / ETA) and right after it to confirm finish.
settingsRouter.get(
  "/export/status",
  handle(async (_req, res) => {
    res.json(getBackupProgress());
  }),
);

// POST /api/settings/restore — replace the library from an uploaded backup zip
settingsRouter.post(
  "/restore",
  handle(async (req, res) => {
    try {
      res.json(await receiveAndRestore(req));
    } catch (err) {
      if (err instanceof RestoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }
  }),
);
