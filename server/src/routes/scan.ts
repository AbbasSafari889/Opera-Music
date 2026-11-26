import { Router } from "express";
import fs from "node:fs";
import { handle, intParam } from "./helpers.js";
import {
  getScanStatus,
  importPaths,
  listMusicFolders,
  removeMusicFolder,
  ScanInProgressError,
  scanMusicFolder,
} from "../services/scannerService.js";
import { isRestoreActive } from "../services/restoreService.js";
import { updateSettings } from "../services/settingsService.js";

export const scanRouter = Router();

/** 409 when a restore owns the database — scans must not interleave with it. */
function restoreBusy(res: import("express").Response): boolean {
  if (!isRestoreActive()) return false;
  res.status(409).json({ error: "A restore is in progress — try again when it finishes." });
  return true;
}

// GET /api/scan/status — is a scan currently running?
scanRouter.get(
  "/status",
  handle(async (_req, res) => {
    res.json(getScanStatus());
  }),
);

// GET /api/scan/folders — list configured source folders
scanRouter.get(
  "/folders",
  handle(async (_req, res) => {
    res.json({ folders: listMusicFolders() });
  }),
);

// POST /api/scan  { path }
// Deduplicated + single-flight: a scan that is already running causes a 409,
// so repeated user triggers never stack duplicate work.
scanRouter.post(
  "/",
  handle(async (req, res) => {
    if (restoreBusy(res)) return;
    const dirPath = req.body?.path;
    if (typeof dirPath !== "string" || !dirPath.trim()) {
      return res.status(400).json({ error: "A folder path is required" });
    }
    // Validate early so a bad path is a 400 (client error), not a 500 —
    // including a stat that fails on an existing-but-locked path (EPERM).
    let isDir = false;
    try {
      isDir = fs.statSync(dirPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      return res.status(400).json({ error: `Not a readable directory: ${dirPath}` });
    }
    try {
      const result = await scanMusicFolder(dirPath);
      // Remember it as the default scan target for convenience.
      updateSettings({ scanDir: dirPath });
      res.json(result);
    } catch (err) {
      if (err instanceof ScanInProgressError) {
        return res.status(409).json({ error: err.message, scanning: true });
      }
      throw err;
    }
  }),
);

// POST /api/scan/paths  { paths: string[] }
// Drag & drop import: a mixed list of directories and loose audio files.
scanRouter.post(
  "/paths",
  handle(async (req, res) => {
    if (restoreBusy(res)) return;
    const paths = req.body?.paths;
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      paths.length > 200 ||
      paths.some((p) => typeof p !== "string" || !p.trim())
    ) {
      return res
        .status(400)
        .json({ error: "A non-empty array of path strings is required (max 200)" });
    }
    try {
      const result = await importPaths((paths as string[]).map((p) => p.trim()));
      res.json(result);
    } catch (err) {
      if (err instanceof ScanInProgressError) {
        return res.status(409).json({ error: err.message, scanning: true });
      }
      throw err;
    }
  }),
);

// DELETE /api/scan/folders/:id — forget a source folder (songs remain)
scanRouter.delete(
  "/folders/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    // 204 for a row that never existed hides typos — same rule as songs/folders.
    if (!removeMusicFolder(id)) return res.status(404).json({ error: "Source folder not found" });
    res.status(204).end();
  }),
);
