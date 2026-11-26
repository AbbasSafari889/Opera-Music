import fs from "node:fs";
import path from "node:path";
import { DATA, insideDataDir } from "../config.js";
import { getDb } from "../db.js";
import { coverExtForMime } from "./metadataService.js";

export type CoverKind = "song" | "folder";

const FILENAME_PREFIX: Record<CoverKind, string> = { song: "", folder: "f-" };

/** True if a stored cover path points at an animated MP4 video. */
export function isVideoCover(coverPath: string | null): boolean {
  return !!coverPath && coverPath.toLowerCase().endsWith(".mp4");
}

/** Image/video content types for stored cover files — shared by both routes. */
const COVER_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".tiff": "image/tiff",
  ".bmp": "image/bmp",
};

/** Content type for a cover file path (falls back to the mp4 flag). */
export function coverContentType(pathName: string, coverPath?: string | null): string {
  const ext = path.extname(pathName).toLowerCase();
  return COVER_MIME_BY_EXT[ext] ?? (coverPath && isVideoCover(coverPath) ? "video/mp4" : "application/octet-stream");
}

/**
 * Relative cover path, always with forward slashes.
 * `path.join` here produced `covers\1.png` on Windows, which made the stored
 * value platform-specific — a `data/` folder copied to Linux stopped resolving.
 * Readers use `path.join(DATA.dir, …)`, which accepts `/` on every platform.
 */
export function coverRelPath(fileName: string): string {
  return `covers/${fileName}`;
}

/**
 * Save cover bytes for a song or folder.
 * Writes to <data>/covers/<prefix><id>.<ext> and stores the relative path.
 *
 * `userSet` distinguishes the two writers of this column:
 *   - true  (a person picking a file in the UI)  → cover_modified = 1, and the
 *     scanner must stop overwriting it with embedded art.
 *   - false (the scanner extracting embedded art) → cover_modified stays 0, so
 *     the next rescan can refresh it when the file's tags change.
 * Previously both paths set it to 1, which froze embedded art forever after the
 * first extraction — see scannerService.ingest.
 * Returns the relative cover path.
 */
export function saveCover(
  kind: CoverKind,
  id: number,
  bytes: Buffer,
  ext: string,
  video: boolean,
  userSet = true,
): string {
  const cleanExt = ext.replace(/^\./, "");
  const fileName = `${FILENAME_PREFIX[kind]}${id}.${cleanExt}`;
  const absPath = path.join(DATA.coversDir, fileName);
  const now = Date.now();

  // Order matters on the failure path: write the NEW file first, then update
  // the row, and only THEN unlink the old one. Deleting the old cover before
  // a write that could fail (ENOSPC, AV lock) left the row pointing at a file
  // that no longer existed — the cover was simply gone.
  const prev = getDb()
    .prepare(
      kind === "song"
        ? "SELECT cover_path FROM songs WHERE id = ?"
        : "SELECT cover_path FROM app_folders WHERE id = ?",
    )
    .get(id) as { cover_path: string | null } | undefined;
  let prevAbs = prev?.cover_path ? path.join(DATA.dir, prev.cover_path) : null;
  // Same jail as the delete below: an old row could carry a hostile path.
  if (prevAbs && !insideDataDir(prevAbs)) prevAbs = null;

  fs.writeFileSync(absPath, bytes);
  const rel = coverRelPath(fileName);

  const table = kind === "song" ? "songs" : "app_folders";
  getDb()
    .prepare(
      `UPDATE ${table} SET cover_path = ?, cover_modified = ?, cover_video = ?, updated_at = ? WHERE id = ?`,
    )
    .run(rel, userSet ? 1 : 0, video ? 1 : 0, now, id);

  // Remove the previous cover file if it differs (e.g. an extension changed),
  // so changing a cover never orphans the old file on disk.
  if (prevAbs && prevAbs !== absPath && fs.existsSync(prevAbs)) {
    try {
      fs.unlinkSync(prevAbs);
    } catch {
      /* ignore */
    }
  }
  return rel;
}

/** Convenience: save a song cover (kind = "song"). */
export function saveSongCover(
  songId: number,
  bytes: Buffer,
  ext: string,
  video = false,
  userSet = true,
): string {
  return saveCover("song", songId, bytes, ext, video, userSet);
}

/** Convenience: save a folder cover (kind = "folder"). */
export function saveFolderCover(folderId: number, bytes: Buffer, ext: string, video = false): string {
  return saveCover("folder", folderId, bytes, ext, video, true);
}

/** Delete a cover file by its relative path (no-op if absent).
 *  The path is DB-supplied — a tampered backup must not be able to make a
 *  routine delete unlink a file outside the data dir. */
export function deleteCover(relPath: string | null): void {
  if (!relPath) return;
  const abs = path.join(DATA.dir, relPath);
  if (!insideDataDir(abs)) return;
  try {
    fs.unlinkSync(abs);
  } catch {
    /* not present — fine */
  }
}

/** Delete a song's cover file if present. */
export function deleteCoverForSong(song: { coverPath: string | null }): void {
  deleteCover(song.coverPath);
}

/** Delete a folder's cover file if present. */
export function deleteCoverForFolder(folder: { coverPath: string | null }): void {
  deleteCover(folder.coverPath);
}
