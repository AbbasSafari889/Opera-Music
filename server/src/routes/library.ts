import { Router } from "express";
import { handle, intParam, num } from "./helpers.js";
import type { SongFilters } from "../services/libraryService.js";
import {
  deleteSong,
  getAppFolder,
  getSong,
  getSongsByIds,
  listSongs,
  listSongsPage,
  recordPlay,
  reorderSongs,
  updateSong,
} from "../services/libraryService.js";

export const libraryRouter = Router();

// GET /api/songs?search=&favoriteOnly=&appFolderId=&order=&limit=
libraryRouter.get(
  "/",
  handle(async (req, res) => {
    const { search, favoriteOnly, appFolderId, order, count } = req.query;
    let parsedFolderId: number | null | undefined;
    if (appFolderId !== undefined) {
      if (appFolderId === "null") {
        parsedFolderId = null;
      } else {
        const n = num(appFolderId as string);
        if (n === undefined || !Number.isInteger(n) || n < 1) {
          return res.status(400).json({ error: "Invalid appFolderId" });
        }
        parsedFolderId = n;
      }
    }
    const filters: SongFilters = {
      search: typeof search === "string" ? search : undefined,
      favoriteOnly: favoriteOnly === "1" || favoriteOnly === "true",
      // "null" explicitly means the "unorganized" filter (app_folder_id IS NULL);
      // absent means no folder filter at all.
      appFolderId: parsedFolderId,
      order:
        order === "manual" || order === "recent" || order === "played" || order === "plays"
          ? order
          : undefined,
      offset: num(req.query.offset as string),
      limit: num(req.query.limit as string),
    };
    // With ?count=1 we also return the total for pagination.
    if (count === "1") {
      const page = listSongsPage(filters);
      return res.json({ songs: page.songs, total: page.total });
    }
    const songs = listSongs(filters);
    res.json({ songs });
  }),
);

// POST /api/songs/by-ids  { ids: number[] } — fetch specific songs in id order
// (session restore: the stored queue is rehydrated with fresh row data).
libraryRouter.post(
  "/by-ids",
  handle(async (req, res) => {
    const ids = req.body?.ids;
    // "Play all" can legitimately queue a whole 5,000+ library, and session
    // restore then sends those ids back. 20,000 stays under SQLite's variable
    // cap (32,766) while covering the documented scale.
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 20_000 || ids.some((v) => !Number.isInteger(v))) {
      return res.status(400).json({ error: "A non-empty array of integer ids is required (max 20000)" });
    }
    res.json({ songs: getSongsByIds(ids as number[]) });
  }),
);

// POST /api/songs/reorder  { ids: number[] } — persist manual drag-and-drop order
libraryRouter.post(
  "/reorder",
  handle(async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.some((v) => !Number.isInteger(v) || (v as number) < 1)) {
      return res.status(400).json({ error: "An array of song ids is required" });
    }
    reorderSongs(ids as number[]);
    res.json({ ok: true });
  }),
);

// POST /api/songs/:id/play — record a play (powers Recently played / Top played).
libraryRouter.post(
  "/:id/play",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const result = recordPlay(id);
    if (!result) return res.status(404).json({ error: "Song not found" });
    res.json(result);
  }),
);

// GET /api/songs/:id
libraryRouter.get(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const song = getSong(id);
    if (!song) return res.status(404).json({ error: "Song not found" });
    res.json({ song });
  }),
);

// PATCH /api/songs/:id
libraryRouter.patch(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    // Without this, updateSong ran a no-op UPDATE and getSong returned
    // undefined → res.json({ song: undefined }) serialised as `{}` with a 200.
    if (!getSong(id)) return res.status(404).json({ error: "Song not found" });
    const { displayTitle, artist, album, favorite, appFolderId } = req.body ?? {};
    if (
      displayTitle === undefined &&
      artist === undefined &&
      album === undefined &&
      favorite === undefined &&
      appFolderId === undefined
    ) {
      return res.status(400).json({ error: "Nothing to update" });
    }
    // A blank title renders an unplayable-looking row; the edit modal refuses
    // it too, but the API is the trust boundary and enforces it itself.
    if (displayTitle !== undefined && (typeof displayTitle !== "string" || !displayTitle.trim())) {
      return res.status(400).json({ error: "displayTitle must be a non-empty string" });
    }
    // Type-validate every PROVIDED field. A wrong type used to be silently
    // coerced to `undefined`, the UPDATE became a no-op, and the route still
    // answered 200 — the client believed an edit was saved. (PUT /favorites
    // already rejected its own bad types; PATCH must do the same.)
    if (artist !== undefined && typeof artist !== "string") {
      return res.status(400).json({ error: "artist must be a string" });
    }
    if (album !== undefined && typeof album !== "string") {
      return res.status(400).json({ error: "album must be a string" });
    }
    if (favorite !== undefined && typeof favorite !== "boolean") {
      return res.status(400).json({ error: "favorite must be a boolean" });
    }
    // Validate the folder up front: a non-integer or unknown id must never
    // reach SQLite (it would blow up as a 500 FK/type error instead of a 4xx).
    if (
      appFolderId !== undefined &&
      appFolderId !== null &&
      (typeof appFolderId !== "number" ||
        !Number.isInteger(appFolderId) ||
        appFolderId < 1 ||
        !getAppFolder(appFolderId))
    ) {
      return res.status(400).json({ error: "appFolderId must be an existing folder id or null" });
    }
    const song = updateSong(id, {
      displayTitle: typeof displayTitle === "string" ? displayTitle : undefined,
      artist: typeof artist === "string" ? artist : undefined,
      album: typeof album === "string" ? album : undefined,
      favorite: typeof favorite === "boolean" ? favorite : undefined,
      appFolderId:
        appFolderId === null ? null : typeof appFolderId === "number" ? appFolderId : undefined,
    });
    res.json({ song });
  }),
);

// DELETE /api/songs/:id
libraryRouter.delete(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    // 204 for a row that never existed hides typos and double-deletes.
    if (!getSong(id)) return res.status(404).json({ error: "Song not found" });
    deleteSong(id);
    res.status(204).end();
  }),
);
