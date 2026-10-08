import { Router } from "express";
import fs from "node:fs";
import { getSong } from "../services/libraryService.js";
import { contentTypeFor } from "../services/metadataService.js";
import { handle, intParam, streamFile } from "./helpers.js";

export const audioRouter = Router();

/**
 * Stream an audio file to the browser with HTTP Range support so the <audio>
 * element can seek. This is the playback source: the browser never touches the
 * local filesystem directly, the server does.
 */
audioRouter.get(
  "/:id",
  // Wrapped in handle(): fs.existsSync/statSync can still throw on a path the
  // user lacks permission for, and this handler used to be the only unwrapped
  // one in the app.
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const song = getSong(id);
    if (!song || !fs.existsSync(song.filePath)) {
      return res.status(404).json({ error: "Audio file not found" });
    }
    streamFile(req, res, song.filePath, song.mime ?? contentTypeFor(song.filePath));
  }),
);
