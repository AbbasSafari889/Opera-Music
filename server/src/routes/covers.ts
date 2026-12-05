import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { handle, intParam, MAX_COVER_BYTES, readBodyLimited, streamFile } from "./helpers.js";
import { getSong } from "../services/libraryService.js";
import { validateCoverUpload } from "../services/metadataService.js";
import { coverContentType, saveSongCover } from "../services/coverService.js";
import { DATA, insideDataDir } from "../config.js";

export const coversRouter = Router();

function resolveSongCoverAbs(song: { coverPath: string | null }): string | null {
  if (!song.coverPath) return null;
  const abs = path.join(DATA.dir, song.coverPath);
  // cover_path comes from the database, which a restore installs wholesale —
  // a tampered backup must not be able to point this route (or the deletes in
  // coverService) at an arbitrary file outside the data dir. Legitimate
  // covers always live under covers/.
  if (!insideDataDir(abs)) return null;
  return fs.existsSync(abs) ? abs : null;
}

// GET /api/covers/:id — stream the song's cover (image or animated MP4).
// 404 signals the UI to fall back to a default placeholder.
coversRouter.get(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const song = getSong(id);
    const abs = song ? resolveSongCoverAbs(song) : null;
    if (!abs || !song) {
      return res.status(404).json({ error: "No cover" });
    }
    streamFile(req, res, abs, coverContentType(abs, song.coverPath));
  }),
);

// PUT /api/covers/:id — set a song cover from raw bytes in the request body.
// Accepts images (jpg/png/webp/gif) and MP4 videos (animated/live covers).
coversRouter.put(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const song = getSong(id);
    if (!song) return res.status(404).json({ error: "Song not found" });

    const bytes = await readBodyLimited(req, MAX_COVER_BYTES);
    if (bytes === null) {
      // Body fully drained by the reader (memory never held past the cap) —
      // answer on a healthy connection.
      return res.status(413).json({ error: "Cover too large (max 25 MB)" });
    }
    if (bytes.length === 0) {
      return res.status(400).json({ error: "Empty cover upload" });
    }
    const mime = (req.headers["content-type"] as string | undefined) ?? "";
    const validated = validateCoverUpload(bytes, mime);
    if (!validated) {
      return res
        .status(415)
        .json({ error: "Unsupported cover format. Use JPG, PNG, WebP, GIF, or MP4." });
    }
    const { ext, video } = validated;
    const rel = saveSongCover(id, bytes, ext, video);
    res.json({ coverPath: rel, coverVideo: video });
  }),
);
