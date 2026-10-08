import { Router } from "express";
import { handle, intParam } from "./helpers.js";
import { getSong, updateSong } from "../services/libraryService.js";

export const favoritesRouter = Router();

// PUT /api/favorites/:id  { favorite: boolean }
favoritesRouter.put(
  "/:id",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    if (!getSong(id)) return res.status(404).json({ error: "Song not found" });
    // Boolean() would turn the string "false" (and any non-empty value) into
    // true — require the actual type so the field means what it says.
    const favorite = req.body?.favorite;
    if (typeof favorite !== "boolean") {
      return res.status(400).json({ error: "favorite must be a boolean" });
    }
    const song = updateSong(id, { favorite });
    res.json({ song });
  }),
);

// POST /api/favorites/:id/toggle
favoritesRouter.post(
  "/:id/toggle",
  handle(async (req, res) => {
    const id = intParam(req.params.id, res);
    if (id === null) return;
    const current = getSong(id);
    if (!current) return res.status(404).json({ error: "Song not found" });
    const song = updateSong(id, { favorite: !current.favorite });
    res.json({ song });
  }),
);
