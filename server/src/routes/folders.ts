import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { handle, intParam, MAX_COVER_BYTES, num, readBodyLimited, streamFile } from "./helpers.js";
import {
  createAppFolder,
  deleteAppFolder,
  getAppFolder,
  getFolderPath,
  getFolderSamples,
  getFolderTree,
  getSong,
  listAppFolders,
  listFolderChildren,
  listSongsPage,
  moveSongToFolder,
  renameAppFolder,
  reorderAppFolders,
} from "../services/libraryService.js";
import { validateCoverUpload } from "../services/metadataService.js";
import { coverContentType, saveFolderCover } from "../services/coverService.js";
import { DATA, insideDataDir } from "../config.js";

export const foldersRouter = Router();

// GET /api/folders — flat list
foldersRouter.get(
  "/",
  handle(async (_req, res) => {
    res.json({ folders: listAppFolders() });
  }),
);

// GET /api/folders/tree — nested hierarchy
foldersRouter.get(
  "/tree",
  handle(async (_req, res) => {
    res.json({ tree: getFolderTree() });
  }),
);

// GET /api/folders/collages?ids=1,2,3 — up to 4 sample songs per folder in ONE
// query. The grid used to fire a request per folder (50 folders = 50 round
// trips on every tree refresh). Static segment, so no conflict with /:id/….
foldersRouter.get(
  "/collages",
  handle(async (req, res) => {
    const raw = typeof req.query.ids === "string" ? req.query.ids.split(",") : [];
    const ids = raw.map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1);
    if (ids.length === 0) return res.status(400).json({ error: "ids must be a comma-separated list of folder ids" });
    const samples = getFolderSamples(ids.slice(0, 300));
    res.json({
      collages: Object.fromEntries([...samples].map(([id, songs]) => [id, songs])),
    });
  }),
);

// GET /api/folders/:id/children — direct children (404 for a folder that
// never existed: an empty list would be indistinguishable from "no children").
foldersRouter.get(
  "/:id/children",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });
    res.json({ folders: listFolderChildren(id) });
  }),
);

// GET /api/folders/:id/path — ancestor breadcrumb chain
foldersRouter.get(
  "/:id/path",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });
    res.json({ path: getFolderPath(id) });
  }),
);

// GET /api/folders/:id/songs — paginated songs in a folder
foldersRouter.get(
  "/:id/songs",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });
    const page = listSongsPage({
      appFolderId: id,
      order: "manual",
      offset: num(req.query.offset as string),
      limit: num(req.query.limit as string),
    });
    res.json({ songs: page.songs, total: page.total });
  }),
);

// GET /api/folders/roots — top-level folders (must be registered before /:id)
foldersRouter.get(
  "/roots",
  handle(async (_req, res) => {
    res.json({ folders: listFolderChildren(null) });
  }),
);

// POST /api/folders  { name, parentId? }
foldersRouter.post(
  "/",
  handle(async (req, res) => {
    const name = req.body?.name;
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "A name is required" });
    }
    // Validate before touching SQLite: Number("abc") is NaN and an unknown id
    // trips the FK constraint, both of which used to surface as HTTP 500.
    // Type-check BEFORE coercion — Number(true) === 1 must not silently
    // create the folder under id 1.
    const rawParent = req.body?.parentId;
    let parentId: number | null = null;
    if (rawParent !== null && rawParent !== undefined) {
      if (typeof rawParent !== "number") {
        return res.status(400).json({ error: "parentId must be an integer folder id or null" });
      }
      parentId = rawParent;
      if (!Number.isInteger(parentId) || parentId < 1) {
        return res.status(400).json({ error: "parentId must be an integer folder id or null" });
      }
      if (!getAppFolder(parentId)) {
        return res.status(404).json({ error: "Parent folder not found" });
      }
    }
    res.status(201).json({ folder: createAppFolder(name.trim(), parentId) });
  }),
);

// PATCH /api/folders/:id  { name }
foldersRouter.patch(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    // Without this, renaming a folder that does not exist ran a no-op UPDATE
    // and still answered {ok:true} — same bug class the song routes fixed.
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });
    const name = req.body?.name;
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "A name is required" });
    }
    renameAppFolder(id, name.trim());
    res.json({ ok: true });
  }),
);

// DELETE /api/folders/:id
foldersRouter.delete(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });
    deleteAppFolder(id);
    res.status(204).end();
  }),
);

// POST /api/folders/reorder — body { ids: [] } — manual up/down ordering of
// the cards (positions are assigned by list index; same id rules as songs).
foldersRouter.post(
  "/reorder",
  handle(async (req, res) => {
    const ids = req.body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > 1000 ||
      ids.some((v) => !Number.isInteger(v) || (v as number) < 1)
    ) {
      return res.status(400).json({ error: "ids must be a non-empty array of folder ids" });
    }
    reorderAppFolders(ids as number[]);
    res.json({ ok: true });
  }),
);

// POST /api/folders/move — body { songId, appFolderId } (move a song into/out of a folder)
foldersRouter.post(
  "/move",
  handle(async (req, res) => {
    // Booleans/strings must not coerce into ids (Number(true) === 1 accepted a
    // "move to folder 1" that the caller never meant).
    const rawSong = req.body?.songId;
    if (typeof rawSong !== "number" || !Number.isInteger(rawSong) || rawSong <= 0) {
      return res.status(400).json({ error: "A valid songId is required" });
    }
    const songId = rawSong;
    const rawFolder = req.body?.appFolderId;
    if (rawFolder !== null && rawFolder !== undefined && typeof rawFolder !== "number") {
      return res.status(400).json({ error: "A valid appFolderId is required" });
    }
    const appFolderId = (rawFolder ?? null) as number | null;
    if (appFolderId !== null && (!Number.isInteger(appFolderId) || appFolderId <= 0)) {
      return res.status(400).json({ error: "A valid appFolderId is required" });
    }
    const existing = getSong(songId);
    if (!existing) return res.status(404).json({ error: "Song not found" });
    if (appFolderId !== null && !getAppFolder(appFolderId)) {
      return res.status(404).json({ error: "Folder not found" });
    }
    const song = moveSongToFolder(songId, appFolderId);
    res.json({ song });
  }),
);

// GET /api/folders/:id/cover — folder cover (image or animated MP4), or 404.
foldersRouter.get(
  "/:id/cover",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const folder = getAppFolder(id);
    if (!folder?.coverPath) return res.status(404).json({ error: "No folder cover" });
    const abs = path.join(DATA.dir, folder.coverPath);
    // cover_path is DB-supplied (a restore installs it wholesale) — jail it to
    // the data dir exactly like the song-cover route.
    if (!insideDataDir(abs) || !fs.existsSync(abs)) {
      return res.status(404).json({ error: "No folder cover" });
    }
    streamFile(req, res, abs, coverContentType(abs, folder.coverPath));
  }),
);

// PUT /api/folders/:id/cover — set a folder cover from raw bytes (image or MP4).
foldersRouter.put(
  "/:id/cover",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getAppFolder(id)) return res.status(404).json({ error: "Folder not found" });

    const bytes = await readBodyLimited(req, MAX_COVER_BYTES);
    if (bytes === null) {
      // Body fully drained by the reader (memory never held past the cap).
      return res.status(413).json({ error: "Cover too large (max 25 MB)" });
    }
    if (bytes.length === 0) return res.status(400).json({ error: "Empty cover upload" });
    const mime = (req.headers["content-type"] as string | undefined) ?? "";
    const validated = validateCoverUpload(bytes, mime);
    if (!validated) {
      return res
        .status(415)
        .json({ error: "Unsupported cover format. Use JPG, PNG, WebP, GIF, or MP4." });
    }
    const { ext, video } = validated;
    const rel = saveFolderCover(id, bytes, ext, video);
    res.json({ coverPath: rel, coverVideo: video });
  }),
);
