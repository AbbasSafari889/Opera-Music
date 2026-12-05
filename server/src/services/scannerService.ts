import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { isAudioFile } from "../config.js";
import { getDb } from "../db.js";
import { fileSize, fileMtime, readMetadata, coverExtForMime } from "./metadataService.js";
import { saveSongCover } from "./coverService.js";
import { deleteSong } from "./libraryService.js";
import type { ScanResult } from "../types.js";

const MAX_DEPTH = 32;

/** Thrown when a scan is requested while another is already running. */
export class ScanInProgressError extends Error {
  constructor() {
    super("A scan is already in progress");
    this.name = "ScanInProgressError";
  }
}

interface ScanCounts {
  added: number;
  updated: number;
  unchanged: number;
  duplicates: number;
  failed: number;
}

/** Holds the currently running scan so repeated triggers don't overlap. */
let activeScan: Promise<ScanResult> | null = null;

export function getScanStatus(): { scanning: boolean } {
  return { scanning: activeScan !== null };
}

const getOrCreateFolderStmt = () =>
  getDb().prepare(
    "INSERT INTO music_folders (name, path, created_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(path) DO UPDATE SET name = excluded.name RETURNING id",
  );

/** True when `p` is a filesystem root (`C:\`, `/`). */
function isDriveRoot(p: string): boolean {
  const abs = path.resolve(p);
  return path.parse(abs).root === abs;
}

/** True when `p` is the user profile root directory. */
function isUserHome(p: string): boolean {
  return samePath(p, os.homedir());
}

/** Same directory identity, ignoring drive-letter case and symlinks/junctions. */
function samePath(a: string, b: string): boolean {
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  return process.platform === "win32" ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

/**
 * Register (or refresh) the source-folder row for a directory; null when the
 * directory is a drive root or user home directory.
 *
 * A whole drive or user home must never become a source folder: dropping one loose audio
 * file at `C:\` or home used to register it, and the next backup would walk
 * (and archive) the entire disk. Callers treat null as "this path is refused".
 *
 * The path is canonicalized and matched case-insensitively on Windows: the
 * same folder reached as `C:\Music`, `c:\music` or through a junction used to
 * insert a SECOND row, re-read every song once (its folder_id changed) and
 * classify the same tree twice in backups.
 */
function registerSourceFolder(dir: string): number | null {
  const abs = canonicalPath(path.resolve(dir));
  if (isDriveRoot(abs) || isUserHome(abs)) return null;
  const existing = getDb()
    .prepare("SELECT id, path FROM music_folders")
    .all() as Array<{ id: number; path: string }>;
  const match = existing.find((row) => samePath(row.path, abs));
  if (match) return match.id;
  try {
    const row = getOrCreateFolderStmt().get(path.basename(abs), abs, Date.now()) as
      | { id: number }
      | undefined;
    return row ? row.id : null;
  } catch (err) {
    // importSingleFile (a download finalize) legitimately runs alongside a
    // scan; both SELECT-then-INSERT racers can reach the UNIQUE insert. When
    // realpath resolution failed for one of them (transient FS error), the
    // loser keeps the caller's casing and collides here — re-resolve against
    // the fresh rows instead of surfacing a 500.
    const rows = getDb()
      .prepare("SELECT id, path FROM music_folders")
      .all() as Array<{ id: number; path: string }>;
    const winner = rows.find((row) => samePath(row.path, abs));
    if (winner) return winner.id;
    throw err;
  }
}

const upsertSongStmt = () =>
  getDb().prepare(
    `INSERT INTO songs (
       file_path, file_name, folder_id, display_title, artist, album, track,
       duration, mime, size_bytes, content_hash, file_mtime, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(file_path) DO UPDATE SET
       -- Refresh EVERY tag-derived column on rescan, except the three fields a
       -- human can edit: those keep the person's choice while an unedited song
       -- keeps tracking its file (COALESCE prefers the non-null override).
       display_title = COALESCE(songs.title_override, excluded.display_title),
       artist        = COALESCE(songs.artist_override, excluded.artist),
       album         = COALESCE(songs.album_override, excluded.album),
       file_name     = excluded.file_name,
       folder_id     = excluded.folder_id,
       track         = excluded.track,
       duration      = excluded.duration,
       mime          = excluded.mime,
       size_bytes    = excluded.size_bytes,
       content_hash  = excluded.content_hash,
       file_mtime    = excluded.file_mtime,
       -- A full metadata pass just ran, so the embedded-art question is
       -- answered for this file; a failed extraction flips this back to 0
       -- (see ingest) so the next scan retries instead of skipping forever.
       cover_checked = 1,
       updated_at    = excluded.updated_at
     RETURNING id, cover_path, cover_modified`,
  );

/**
 * Walk a music folder recursively and import every recognized audio file.
 *
 * Uniqueness guarantees:
 *  - Files are deduplicated by their **canonical path** (symlinks / overlapping
 *    source folders collapse to one entry) *and* by a **content fingerprint**, so
 *    an identical file already present in the library is never imported twice.
 *  - The same physical file encountered in a later scan (after new files are added)
 *    is matched by `file_path` and refreshed in place rather than re-inserted.
 *
 * Concurrency: only one scan runs at a time. A second trigger rejects immediately
 * instead of stacking duplicate work.
 */
export function scanMusicFolder(dirPath: string): Promise<ScanResult> {
  if (activeScan) {
    return Promise.reject(new ScanInProgressError());
  }
  const started = Date.now();
  const p = doScan(dirPath, started).finally(() => {
    activeScan = null;
  });
  activeScan = p;
  return p;
}

/**
 * Import a mixed list of dropped paths (drag & drop from the OS file manager):
 * directories are scanned recursively; loose audio files are imported under
 * their parent folder. Non-audio files are ignored; unreadable paths count as
 * failed. Single-flight like scanMusicFolder.
 */
export function importPaths(paths: string[]): Promise<ScanResult> {
  if (activeScan) {
    return Promise.reject(new ScanInProgressError());
  }
  const started = Date.now();
  const p = doImport(paths, started).finally(() => {
    activeScan = null;
  });
  activeScan = p;
  return p;
}

async function doImport(rawPaths: string[], started: number): Promise<ScanResult> {
  const counts: ScanCounts = { added: 0, updated: 0, unchanged: 0, duplicates: 0, failed: 0 };
  const walkStats = { depthCapped: false };

  // Register a music folder row for a directory and return its id (or null).
  // A drive root comes back null — never a source folder (see registerSourceFolder).
  const folderIdFor = (dir: string): number | null => registerSourceFolder(dir);

  // Collect (file, folderId) jobs from dirs and loose files.
  const jobs: Array<{ file: string; folderId: number }> = [];
  for (const raw of rawPaths) {
    const normalized = path.resolve(raw);
    let st: fs.Stats;
    try {
      st = fs.statSync(normalized);
    } catch {
      counts.failed++;
      continue;
    }
    if (st.isDirectory()) {
      const folderId = folderIdFor(normalized);
      if (folderId === null) {
        counts.failed++;
        continue;
      }
      const collected: string[] = [];
      walk(normalized, collected, 0, walkStats);
      for (const f of dedupeByCanonicalPath(collected)) jobs.push({ file: f, folderId });
    } else if (st.isFile() && isAudioFile(normalized)) {
      const folderId = folderIdFor(path.dirname(normalized));
      if (folderId === null) {
        counts.failed++;
        continue;
      }
      jobs.push({ file: canonicalPath(normalized), folderId });
    }
    // Non-audio files are silently skipped — dropping a folder full of artwork
    // or a stray .txt must not read as a failure.
  }

  // One file can arrive twice (folder + the file itself) — keep it unique.
  const seen = new Set<string>();
  const unique = jobs.filter((j) => {
    if (seen.has(j.file)) return false;
    seen.add(j.file);
    return true;
  });

  const BATCH = 24;
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = unique.slice(i, i + BATCH);
    await Promise.all(batch.map((j) => ingest(j.file, j.folderId, counts)));
  }
  if (walkStats.depthCapped) {
    console.warn(`[import] depth limit (${MAX_DEPTH}) reached — deeper folders were skipped`);
  }

  return {
    ...counts,
    totalSongs: songCount(),
    elapsedMs: Date.now() - started,
  };
}

/**
 * Import ONE file that is already in its final place, WITHOUT the scan lock.
 *
 * finalize() used to ride importPaths() and therefore failed with 409 whenever
 * a folder scan had been walking for minutes — files the engine had already
 * fetched could not be saved until the scan ended. A single-file ingest is
 * safe to run alongside a scan: SQLite access is synchronous, every upsert is
 * keyed by file_path, and there is no directory walk to overlap. Directory
 * scans (and drag-and-drop of folders) keep the single-flight lock — they are
 * the expensive, count-reporting operation that lock exists for.
 */
export async function importSingleFile(filePath: string): Promise<ScanResult> {
  const started = Date.now();
  const counts: ScanCounts = { added: 0, updated: 0, unchanged: 0, duplicates: 0, failed: 0 };
  const canonical = canonicalPath(filePath);
  const folderId = registerSourceFolder(path.dirname(canonical));
  if (folderId === null) {
    counts.failed++; // a loose file at a drive root is refused, like the folder case
  } else {
    await ingest(canonical, folderId, counts);
  }
  return { ...counts, totalSongs: songCount(), elapsedMs: Date.now() - started };
}

async function doScan(dirPath: string, started: number): Promise<ScanResult> {
  const counts: ScanCounts = { added: 0, updated: 0, unchanged: 0, duplicates: 0, failed: 0 };
  const walkStats = { depthCapped: false };

  const normalized = path.resolve(dirPath);
  if (!fs.existsSync(normalized) || !fs.statSync(normalized).isDirectory()) {
    throw new Error(`Not a readable directory: ${dirPath}`);
  }
  // Check the canonical target too: a junction/symlink can point at a drive
  // root or the user's home while its own path looks like an ordinary folder.
  const canonicalDir = canonicalPath(normalized);
  if (isDriveRoot(canonicalDir)) {
    // Surfaced as a 400 by handle() via err.status: scanning a whole drive is
    // refused at the source, so no walk — and no later backup of one — can
    // ever span an entire disk.
    throw Object.assign(
      new Error(`Refusing to scan a whole drive — choose a folder inside it: ${dirPath}`),
      { status: 400 },
    );
  }
  if (isUserHome(canonicalDir)) {
    // Same client-error class as a drive root. This used to fall through to
    // registerSourceFolder's null and surface as an opaque 500 "Internal error".
    throw Object.assign(
      new Error(`Refusing to scan the user home folder — choose a folder inside it: ${dirPath}`),
      { status: 400 },
    );
  }

  const folderId = registerSourceFolder(canonicalDir);
  if (folderId === null) throw new Error("Failed to register music folder");

  // Collect raw paths, then dedupe by canonical (real) path so the same file
  // reached via different relative paths / symlinks is only processed once.
  const raw: string[] = [];
  walk(normalized, raw, 0, walkStats);
  const files = dedupeByCanonicalPath(raw);
  if (walkStats.depthCapped) {
    // Previously silent: a folder nested deeper than MAX_DEPTH just vanished
    // from the import with no indication anything was skipped.
    console.warn(`[scan] depth limit (${MAX_DEPTH}) reached — deeper folders were skipped`);
  }

  // Process in small concurrent batches so big libraries stay responsive.
  const BATCH = 24;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    await Promise.all(batch.map((f) => ingest(f, folderId, counts)));
  }

  return {
    ...counts,
    totalSongs: songCount(),
    elapsedMs: Date.now() - started,
  };
}

/** Cheap pass: known file with the SAME size and the SAME mtime, and a
 *  fingerprint already stored → nothing changed, skip the metadata parse and
 *  re-hash entirely. The mtime matters: an in-place edit (a tag rewrite that
 *  happens to keep the file byte-length) used to pass the size check forever
 *  and never refreshed. mtime 0 means "recorded before this column existed" —
 *  that row re-reads once, then never again.
 *
 *  (An earlier version also required `cover_path` to be set, which meant any
 *  song without cover art was re-parsed and re-hashed on every single scan.)
 */
function isUnchanged(
  existing:
    | { size_bytes: number; content_hash: string | null; file_mtime: number; cover_checked: number; folder_id: number | null }
    | undefined,
  size: number,
  mtime: number,
  folderId: number | null,
): boolean {
  return (
    !!existing &&
    existing.size_bytes === size &&
    !!existing.content_hash &&
    existing.file_mtime === mtime &&
    // cover_checked = 0 means "the last full read could not settle embedded
    // art" — that file must be re-read so the extraction is retried.
    existing.cover_checked === 1 &&
    existing.folder_id === folderId
  );
}

function walk(
  dir: string,
  out: string[],
  depth: number,
  stats: { depthCapped: boolean },
  visited = new Set<string>(),
): void {
  if (depth > MAX_DEPTH) {
    stats.depthCapped = true;
    return;
  }
  const canon = canonicalPath(dir);
  const visitKey = process.platform === "win32" ? canon.toLowerCase() : canon;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable subfolder — skip
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    // Skip common junk/system dirs.
    if (entry.isDirectory() && entry.name.startsWith(".")) continue;

    // withFileTypes reports a symlink as neither a file nor a directory, so
    // symlinked music (very common on Windows/macOS libraries) was silently
    // dropped and the realpath dedup below never even saw it. Follow the link.
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = fs.statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue; // broken link
      }
      if (isDir && entry.name.startsWith(".")) continue;
    }

    if (isDir) {
      walk(full, out, depth + 1, stats, visited);
    } else if (isFile && isAudioFile(entry.name)) {
      out.push(full);
    }
  }
}

/** Resolve a file to its canonical absolute path (or fall back to `resolve`). */
export function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Deduplicate a list of file paths so each real file appears exactly once. */
function dedupeByCanonicalPath(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const key = canonicalPath(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

async function ingest(
  filePath: string,
  folderId: number,
  counts: ScanCounts,
): Promise<void> {
  // One file failing (unreadable, malformed, transient DB error) must not abort
  // the whole batch: Promise.all would reject and the route would 500 with no
  // counts at all. Everything in here is now per-file.
  try {
    const fileName = path.basename(filePath);
    const size = fileSize(filePath);
    if (size <= 0) {
      // Unreadable/empty file — count as failed and move on.
      counts.failed++;
      return;
    }
    const mtime = fileMtime(filePath);

    const existing = findExisting(filePath);
    if (isUnchanged(existing, size, mtime, folderId)) {
      counts.unchanged++;
      return;
    }

    const meta = await readMetadata(filePath);
    const title = meta.title || stripExtension(fileName);
    const now = Date.now();

    // Content identity: SHA-256 over the WHOLE file. The previous fingerprint
    // hashed only the first 256 KB plus the size, so two same-length tracks
    // from one album (identical ID3 header + artwork) collided and the second
    // copy was dropped as a "duplicate" forever.
    const contentHash = await fingerprint(filePath);
    if (!contentHash) {
      // Could not read the file — never import a row with an empty hash, or it
      // would sit outside duplicate detection for good.
      counts.failed++;
      return;
    }

    // Identical content under another path: either a real second copy (the
    // matched row's file still exists → skip it) or this file was renamed/
    // moved (the matched row's file is gone → re-bind that row to the new
    // path so favorite/folder/history survive).
    const dup = findDuplicateContent(contentHash, filePath);
    if (dup && fs.existsSync(dup.file_path)) {
      counts.duplicates++;
      return;
    }
    if (dup) {
      if (existing) {
        // Another row already occupies this exact path — rebinding dup onto
        // it would violate UNIQUE(file_path), fail, count as `failed`, and
        // repeat identically on EVERY future scan (the row never refreshed).
        // The row that lives here wins: drop the dead duplicate (its file is
        // gone; the content now exists at this path) and let the normal
        // upsert below refresh this row.
        deleteSong(dup.id);
      } else {
        rebindSongPath(dup.id, filePath, fileName, title, folderId, size, contentHash, mtime, now);
        counts.updated++;
        return;
      }
    }

    const row = upsertSongStmt().get(
      filePath,
      fileName,
      folderId,
      title,
      meta.artist,
      meta.album,
      meta.track,
      meta.duration,
      meta.mime,
      size,
      contentHash,
      mtime,
      now,
      now,
    ) as unknown as {
      id: number;
      cover_path: string | null;
      cover_modified: number;
    };

    // Anything that reached the upsert was NOT skipped by the cheap pass, so
    // it really was re-read and rewritten — an mtime-only change (same size)
    // used to be counted "unchanged", which made the scan report lie about
    // the work it had just done.
    const created = existing == null;
    if (created) counts.added++;
    else counts.updated++;

    // Extract embedded art, but leave cover_modified = 0 so a later rescan can
    // refresh it when the file's tags change, and so a user-chosen cover is
    // never treated as "embedded, safe to overwrite".
    if (meta.cover && row.cover_modified === 0) {
      try {
        saveSongCover(row.id, meta.cover, coverExtForMime(meta.coverMime), false, false);
      } catch (err) {
        // The upsert already set cover_checked = 1; flip it back so the cheap
        // pass does NOT treat this file as done forever — next scan retries.
        console.error("[scan] cover extraction failed:", filePath, err);
        getDb().prepare("UPDATE songs SET cover_checked = 0 WHERE id = ?").run(row.id);
        counts.failed++;
      }
    }
  } catch (err) {
    console.error("[scan] ingest failed:", filePath, err);
    counts.failed++;
  }
}

/** SHA-256 of the entire file — the duplicate-detection identity. */
async function fingerprint(filePath: string): Promise<string> {
  try {
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  } catch {
    return "";
  }
}

const findExistingStmt = () =>
  getDb().prepare(
    "SELECT id, size_bytes, cover_path, content_hash, file_mtime, cover_checked, folder_id FROM songs WHERE file_path = ?",
  );

function findExisting(filePath: string) {
  return findExistingStmt().get(filePath) as
    | {
        id: number;
        size_bytes: number;
        cover_path: string | null;
        content_hash: string | null;
        file_mtime: number;
        cover_checked: number;
        folder_id: number | null;
      }
    | undefined;
}

const findDuplicateStmt = () =>
  getDb().prepare("SELECT id, file_path FROM songs WHERE content_hash = ? AND file_path != ? LIMIT 1");

/**
 * Same content under another path. Returns the matching row so the caller can
 * decide: file still there → real duplicate (skip); file gone → the row is a
 * rename/move of THIS file and must be re-bound, not treated as a duplicate
 * (skipping it forever bricked the library entry and dropped the live file).
 */
function findDuplicateContent(contentHash: string, filePath: string) {
  if (!contentHash) return undefined;
  return findDuplicateStmt().get(contentHash, filePath) as
    | { id: number; file_path: string }
    | undefined;
}

/** Re-point an existing row at its renamed/moved file, keeping id, favorite,
 *  folder and play history. Tags are identical (same content hash). */
function rebindSongPath(
  id: number,
  filePath: string,
  fileName: string,
  title: string,
  folderId: number,
  size: number,
  contentHash: string,
  mtime: number,
  now: number,
): void {
  getDb()
    .prepare(
      `UPDATE songs SET file_path = ?, file_name = ?,
         display_title = COALESCE(title_override, ?),
         folder_id = ?, size_bytes = ?,
         content_hash = ?, file_mtime = ?, cover_checked = 1, updated_at = ?
       WHERE id = ?`,
    )
    .run(filePath, fileName, title, folderId, size, contentHash, mtime, now, id);
}

const countStmt = () => getDb().prepare("SELECT COUNT(*) AS n FROM songs");
function songCount(): number {
  return (countStmt().get() as { n: number }).n;
}

function stripExtension(name: string): string {
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length);
}

/** List registered source music folders. */
export function listMusicFolders(): Array<{ id: number; name: string; path: string }> {
  return getDb()
    .prepare("SELECT id, name, path, created_at AS createdAt FROM music_folders ORDER BY name")
    .all() as Array<{ id: number; name: string; path: string }>;
}

/** Forget a source folder. Returns false when the id never existed (→ 404). */
export function removeMusicFolder(folderId: number): boolean {
  // Orphaned songs keep their entry but lose the source-folder link.
  const res = getDb().prepare("DELETE FROM music_folders WHERE id = ?").run(folderId);
  return Number(res.changes) > 0;
}
