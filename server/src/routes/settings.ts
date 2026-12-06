import { Router } from "express";
import { handle } from "./helpers.js";
import { getAppFolder } from "../services/libraryService.js";
import {
  getSettings,
  sanitizeSettingsPatch,
  trimServerMemory,
  updateSettings,
} from "../services/settingsService.js";
import {
  getBackupProgress,
  receiveAndRestore,
  RestoreError,
  streamBackup,
} from "../services/restoreService.js";

export const settingsRouter = Router();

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
    const patch = sanitizeSettingsPatch(req.body);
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
