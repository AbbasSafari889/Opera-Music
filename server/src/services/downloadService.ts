import fs from "node:fs";
import path from "node:path";
import { AUDIO_EXTENSIONS, DOWNLOADS_DIR, UNSTREAM_JOBS_DIR } from "../config.js";
import {
  createAppFolder,
  findSongByPath,
  getAppFolder,
  listAppFolders,
  moveSongToFolder,
  updateSong,
} from "./libraryService.js";
import type { SongPatch } from "./libraryService.js";
import { canonicalPath, importSingleFile } from "./scannerService.js";
import { beginFinalize, endFinalize, isRestoreActive } from "./libraryExclusive.js";
import { cancelJob, getJob, getTrackPath } from "./unstreamService.js";

/** The app folder finished downloads land in (created on first download). */
export const DOWNLOADS_FOLDER_NAME = "Downloads";

/** A client-error class: routes turn this into a 400. */
export class DownloadError extends Error {}

export interface FinalizeResult {
  songId?: number;
  duplicate?: boolean;
  /** The folder the song landed in (given, auto-created, or "Downloads"). */
  folderId?: number;
}

/** Canonicalize a path for jail comparisons: realpath when it exists (expands
 *  junctions/symlinks, normalizes case on Windows), resolve otherwise. */
function canonicalForJail(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Is `child` inside `root` (or equal to it)? Boundary-safe (`C:\data` never
 * claims `C:\data-old`) and case-insensitive on Windows: the engine returns
 * Python-resolved paths (real case, junctions expanded) while our root comes
 * from config — a pure string compare refused legitimate files whenever the
 * two spellings differed, killing finalize and preview until the path form
 * changed.
 */
function jailedInside(child: string, root: string): boolean {
  const c = process.platform === "win32" ? canonicalForJail(child).toLowerCase() : canonicalForJail(child);
  const r = process.platform === "win32" ? canonicalForJail(root).toLowerCase() : canonicalForJail(root);
  return c === r || c.startsWith(r + path.sep);
}

/**
 * Absolute path of a finished engine track, jailed to the staging folder.
 *
 * The path comes back from the sidecar over HTTP, so it is treated as
 * untrusted: anything outside UNSTREAM_JOBS_DIR (a symlink trick, a buggy or
 * hostile engine) is refused rather than moved into the library.
 */
export async function stagedFile(jobId: string, trackId: string): Promise<string> {
  const info = await getTrackPath(jobId, trackId);
  const abs = path.resolve(info.path);
  if (!jailedInside(abs, UNSTREAM_JOBS_DIR)) {
    throw new DownloadError("Refusing a file outside the download staging folder.");
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new DownloadError("The downloaded file is no longer on disk — download it again.");
  }
  return abs;
}

/**
 * Mirror of unstream's safe_filename: one component, no path separators.
 *
 * Capped at 120 code points (not UTF-16 units, so an emoji is never split).
 * Both title and artist may be 300 characters, and Windows refuses a filename
 * segment over 255 — the rename used to fail as a generic 500 after the
 * download had already been staged.
 */
function safeName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|]/g, "_").trim();
  return [...clean].slice(0, 120).join("").replace(/[. ]+$/, "") || "track";
}

async function move(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.rename(src, dest);
  } catch (err) {
    // Different volume (staging on another drive) — copy, then drop the source.
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await fs.promises.copyFile(src, dest);
      try {
        await fs.promises.unlink(src);
      } catch {
        // The copy already succeeded; a source locked by an AV scanner must
        // not fail the move. placeUnique's retry loop used to classify the
        // EPERM as "destination exists" and copy the SAME file again — up to
        // 100 duplicates per finalize. Staging is swept by the engine's TTL.
      }
      return;
    }
    throw err;
  }
}

/**
 * Move a staged file into the downloads folder under an unused name.
 *
 * Serialized within this process: finalize calls (two tabs, or a collection
 * saving rows one by one) interleave only at `await`s, so a bare
 * check-then-rename could have two callers pick the same "name.ext" — the
 * loser either overwrites a finished download (POSIX) or dies on Windows.
 * The chain makes check+move atomic per server; the existsSync/EEXIST loop
 * covers a second process touching the same folder.
 */
let placeChain: Promise<unknown> = Promise.resolve();

function placeUnique(src: string, base: string, ext: string): Promise<string> {
  const run = placeChain.then(async () => {
    for (let n = 1; n <= 100; n++) {
      const dest = path.join(DOWNLOADS_DIR, n === 1 ? `${base}${ext}` : `${base} (${n})${ext}`);
      if (fs.existsSync(dest)) continue;
      try {
        await move(src, dest);
        return dest;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Windows reports "target exists" as EACCES/EPERM as often as EEXIST —
        // only retry when a file really is sitting at the destination, so a
        // genuine permission problem still surfaces instead of looping.
        if (fs.existsSync(dest) && (code === "EEXIST" || code === "EACCES" || code === "EPERM")) {
          continue;
        }
        throw err;
      }
    }
    throw new DownloadError("The downloads folder already holds 100 files of that name.");
  });
  placeChain = run.catch(() => undefined);
  return run;
}

/**
 * Move a finished engine track into the downloads folder, import it into the
 * library, apply the user's edited title/artist, and file it under the
 * "Downloads" app folder (from where it can be moved anywhere by drag-drop).
 *
 * The cover is whatever is already embedded in the file — unstream tags the
 * YouTube thumbnail in — unless the client uploads its own right after this
 * returns (the existing PUT /api/covers/:id path, which marks it user-set).
 */
export async function finalizeDownload(
  jobId: string,
  trackId: string,
  title: string,
  artist: string,
  folderId?: number,
): Promise<FinalizeResult> {
  // A restore closes and swaps the database; importing a row into that window
  // leaves a moved file with no entry (or an error after the move).
  if (isRestoreActive()) {
    throw new DownloadError("A restore is in progress — try again when it finishes.");
  }
  beginFinalize();
  try {
    return await finalizeDownloadUnlocked(jobId, trackId, title, artist, folderId);
  } finally {
    endFinalize();
  }
}

async function finalizeDownloadUnlocked(
  jobId: string,
  trackId: string,
  title: string,
  artist: string,
  folderId?: number,
): Promise<FinalizeResult> {
  const src = await stagedFile(jobId, trackId);
  const ext = path.extname(src).toLowerCase();
  if (!(AUDIO_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new DownloadError(`Unsupported audio format: ${ext || "(none)"}`);
  }

  // Validate the destination BEFORE the file leaves staging. It used to be
  // checked only after the move + import, so a folder deleted mid-download
  // left the song in the library while the client was told the save failed
  // (and a retry could no longer find the staged file).
  const presetFolder = folderId === undefined ? null : getAppFolder(folderId);
  if (folderId !== undefined && !presetFolder) {
    throw new DownloadError("That folder no longer exists.");
  }

  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  const dest = await placeUnique(src, safeName(`${artist} - ${title}`), ext);

  // If this throws the file stays in the downloads folder — a real download
  // the user can re-import — and the route reports why.
  //
  // importSingleFile (NOT importPaths): a single placed file must not be
  // refused with 409 just because a folder scan is running — the two never
  // overlap (no walk, synchronous SQLite, upsert keyed by file_path).
  const result = await importSingleFile(dest);
  // The scanner stores the CANONICAL path (realpathSync): on a redirected or
  // junctioned data dir (OneDrive-known-folder, subst) the raw `dest` differs
  // and the lookup missed, making finalize report "no song row" forever. Ask
  // for both forms.
  const song = findSongByPath(dest) ?? findSongByPath(canonicalPath(dest));
  if (!song) {
    // Same content already in the library — the row points at the old copy,
    // so the file we just moved in would be an orphan the scanner refuses
    // forever. Drop it and tell the client plainly.
    if (result.duplicates > 0) {
      fs.promises.unlink(dest).catch(() => undefined);
      return { duplicate: true, folderId };
    }
    if (result.failed > 0) {
      throw new DownloadError("The file could not be imported into the library.");
    }
    throw new DownloadError("The file was imported but no song row was created.");
  }

  const patch: SongPatch = {};
  if (title && song.displayTitle !== title) patch.displayTitle = title;
  if (artist && song.artist !== artist) patch.artist = artist;
  if (Object.keys(patch).length > 0) updateSong(song.id, patch);

  // A collection download names its own folder (created by the client before
  // the first finalize); a single song lands in the default Downloads folder.
  // The folder can be deleted during the two awaits above (place + import):
  // the FK write then surfaced as a raw 500 even though the import itself
  // succeeded. Fall back to the default Downloads folder instead.
  let target = presetFolder;
  if (!target) {
    target =
      listAppFolders().find((f) => f.parentId === null && f.name === DOWNLOADS_FOLDER_NAME) ??
      createAppFolder(DOWNLOADS_FOLDER_NAME);
  }
  try {
    if (song.appFolderId !== target.id) moveSongToFolder(song.id, target.id);
  } catch {
    // The named folder vanished mid-import — the song stays unorganized
    // rather than failing a download that is already in the library.
    try {
      const fallback =
        listAppFolders().find((f) => f.parentId === null && f.name === DOWNLOADS_FOLDER_NAME) ??
        createAppFolder(DOWNLOADS_FOLDER_NAME);
      if (song.appFolderId !== fallback.id) moveSongToFolder(song.id, fallback.id);
      target = fallback;
    } catch {
      target = undefined;
    }
  }

  return { songId: song.id, folderId: target?.id };
}

/**
 * Forget an engine job completely: stop it and delete its staging folder
 * (jail-checked) so abandoned previews never pile up on disk. The engine
 * keeps its own job entry in memory; that is small and dies on restart.
 */
export async function discardJob(jobId: string): Promise<void> {
  let dir: string | null = null;
  try {
    dir = (await getJob(jobId)).dir;
  } catch {
    // Engine already forgot it (or is down) — fallback to default staging folder
    dir = path.join(UNSTREAM_JOBS_DIR, jobId);
  }
  try {
    await cancelJob(jobId);
  } catch {
    /* already settled or gone — discarding is best-effort */
  }
  if (dir) {
    const abs = path.resolve(dir);
    // Same canonical/case-insensitive jail as stagedFile (a path spelled
    // differently by Python must still match, or cleanup silently no-ops),
    // but STRICTLY inside: equal-to-root must never rm the staging root.
    const norm = (p: string) => {
      const c = canonicalForJail(p);
      return process.platform === "win32" ? c.toLowerCase() : c;
    };
    if (
      jailedInside(abs, UNSTREAM_JOBS_DIR) &&
      norm(abs) !== norm(UNSTREAM_JOBS_DIR) &&
      fs.existsSync(abs)
    ) {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.rmSync(abs, { recursive: true, force: true });
          break;
        } catch (err) {
          if (attempt === 3) {
            console.warn(
              "[download] could not remove staging dir (TTL sweeper will collect it):",
              abs,
              err,
            );
            break;
          }
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }
    }
  }
}
