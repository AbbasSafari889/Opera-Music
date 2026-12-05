import type { Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "archiver";
import yauzl from "yauzl";
import { DATA, DOWNLOADS_DIR, isAudioFile } from "../config.js";
import { closeDatabase, getDb, openDatabase } from "../db.js";
import { canonicalPath, getScanStatus } from "./scannerService.js";
import { getSettings, updateSettings } from "./settingsService.js";
import {
  beginRestore,
  endRestore,
  isFinalizeActive,
  isRestoreActive,
} from "./libraryExclusive.js";

// Routes keep importing this from the restore service; the flag itself now
// lives in libraryExclusive so finalize can guard against a restore too.
export { isRestoreActive };

// ESM has no __dirname (same pattern as config.ts).
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Full backup / restore of everything the app owns, as ONE zip:
 *
 *   manifest.json    what it is, the exporting data dir, and the list of
 *                    internal/external source folders
 *   library.db       a VACUUM INTO snapshot — consistent even mid-scan
 *   covers/          every cover art file
 *   downloads/       every song the app downloaded
 *   external/<name>/ audio from every scanned folder OUTSIDE the data dir
 *                    (e.g. Desktop\NetMeli\Mo), carried under its folder name
 *
 * Restore is built for the "new machine, empty app" case: everything is
 * extracted under THIS install's data dir, external songs land in
 * `<dataDir>/<folderName>/`, and every absolute path (songs, source folders,
 * scan dir) is rewritten from the exporting machine to this one. The incoming
 * database is extracted first and the current one is copied to
 * `library.db.before-restore`; if the imported db is unreadable the previous
 * library is put straight back before the error is reported.
 *
 * Layout format 2 (with `external`); format 1 zips (no external section)
 * restore exactly as before.
 */

/** Client-facing failure with an HTTP status. */
export class RestoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "RestoreError";
  }
}

export interface RestoreSummary {
  songs: number;
  folders: number;
  covers: number;
  downloads: number;
  /** Absolute paths rewritten from the exporting machine to this one. */
  remapped: number;
  /** External source folders relocated under the data dir on restore. */
  external: number;
  /** Set when the database restored but some payload files could not be written. */
  note?: string;
}

/** One scanned folder that lived OUTSIDE the data dir on the exporting machine. */
interface ExternalSource {
  /** Absolute path on the exporting machine. */
  from: string;
  /** Folder name it gets under this install's data dir. */
  as: string;
}

interface BackupManifest {
  app: string;
  format?: number;
  dataDir?: string;
  /** Data-relative source folders (["downloads", …]). */
  internal?: string[];
  external?: ExternalSource[];
  /** Present on folder-scoped exports (informational — restore ignores it). */
  scope?: number[];
}

/** Sanity bound — the disk is the real limit; this just keeps a runaway
 *  upload from filling it unbounded. */
const MAX_RESTORE_BYTES = 64 * 1024 * 1024 * 1024;
const MANIFEST = "manifest.json";
const EXTERNAL = "external";
/** Never used as a restored folder name (they belong to the app itself). */
const RESERVED_NAMES = new Set([
  "downloads",
  "covers",
  "backups",
  "engine-venv",
  "unstream-jobs",
  "external",
]);

/**
 * Per-source ceiling on how much audio a backup will walk. Depth alone did
 * not bound this: a mis-picked root (or a source folder on a huge drive) could
 * turn "export" into an unbounded scan of an entire disk. 50k files is far
 * past any real folder and keeps the export responsive; anything beyond it is
 * logged so the shortfall is never silent.
 */
const MAX_BACKUP_FILES = 50_000;

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Best-effort release string for the manifest (informational only). */
function appVersion(): string {
  const candidates = [
    path.resolve(__dirname, "..", "..", "package.json"), // repo: server/package.json
    path.resolve(__dirname, "..", "..", "app", "package.json"), // packaged: resources/app
  ];
  for (const p of candidates) {
    try {
      return String(JSON.parse(fs.readFileSync(p, "utf8")).version ?? "-");
    } catch {
      /* try next */
    }
  }
  return "-";
}

/** Synchronous pause (event loop blocked) — for retrying a Windows unlink
 *  whose fd release is imminent. No-op fallback when Atomics.wait is refused. */
function syncSleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* non-blockable context — continue without the pause */
  }
}

/** One folder name safe to use as a path segment under the data dir. */
function sanitizeName(name: string): string {
  const clean = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .replace(/[. ]+$/, "");
  return clean === "" || clean === "." || clean === ".." ? "music" : clean;
}

/**
 * Windows-safe containment check (paths compare case-insensitively).
 *
 * The match must end on a path boundary: without it, `C:\data` "contained"
 * `C:\data-old`, so a sibling folder whose name merely EXTENDS the data dir
 * was mis-classified as internal (its `rel` then started with `..`, the
 * manifest filter dropped it, and its audio never reached the zip at all).
 * Exact equality still counts as inside — a source folder pointing at the
 * data dir itself is internal with an empty relative path.
 */
function isInside(p: string, dir: string): boolean {
  const abs = path.resolve(p);
  const base = path.resolve(dir);
  // Equality must compare the way the prefix below does — case-insensitively
  // on Windows. A source folder registered with different drive-letter casing
  // than DATA.dir used to fail BOTH checks and be mis-filed as external
  // (duplicated in the zip, remapped to a copy of itself on restore).
  if (process.platform === "win32") {
    const a = abs.toLowerCase();
    const b = base.toLowerCase();
    return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
  }
  return abs === base || abs.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/** Every regular file under `dir`, recursively (symlinks and dot-dirs skipped —
 *  same policy as the scanner). Audio and its sidecars are selected later. */
function walkBackupFiles(
  dir: string,
  out: string[],
  depth = 0,
  visited = new Set<string>(),
): void {
  if (depth > 16) return;
  let canonDir: string;
  try {
    canonDir = fs.realpathSync(dir);
  } catch {
    canonDir = path.resolve(dir);
  }
  const visitKey = process.platform === "win32" ? canonDir.toLowerCase() : canonDir;
  if (visited.has(visitKey)) return;
  visited.add(visitKey);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable subfolder — skip
  }
  for (const entry of entries) {
    if (out.length >= MAX_BACKUP_FILES) {
      console.warn(
        `[backup] ${dir} exceeded ${MAX_BACKUP_FILES} files — the rest of this folder was not archived`,
      );
      return;
    }
    const full = path.join(dir, entry.name);
    // Follow symlinks like the scanner does (withFileTypes alone reports a
    // link as neither file nor dir): symlinked music is common, and skipping
    // it silently produced backups that omitted songs the library DOES list.
    // The pushed path stays lexical (under `dir`), so zip names never escape
    // their prefix; depth + visited cap any loop.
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
    }
    if (isDir) {
      if (!entry.name.startsWith(".")) walkBackupFiles(full, out, depth + 1, visited);
    } else if (isFile) {
      out.push(full);
    }
  }
}

// ---------------------------------------------------------------------------
// Export — progress (single live export; the Settings page polls this)

/**
 * Live state of the current (or last) backup, served by
 * `GET /api/settings/export/status`. The UI turns it into a progress bar with
 * elapsed time and an ETA, and toasts the moment the stream finishes.
 */
export interface BackupProgress {
  active: boolean;
  phase: "preparing" | "streaming";
  /** Bytes pushed into the response so far (zip bytes, overhead included). */
  bytes: number;
  /** Estimated total payload — known before the first byte is sent. */
  total: number;
  startedAt: number;
  /** Set on completion or abort; null while the export runs. */
  finishedAt: number | null;
  cancelled: boolean;
  error: string | null;
  /** True when the export was limited to the folders named in `folders`. */
  scoped: boolean;
  folders: number;
}

function freshProgress(scoped: boolean, folders: number): BackupProgress {
  return {
    active: true,
    phase: "preparing",
    bytes: 0,
    total: 0,
    startedAt: Date.now(),
    finishedAt: null,
    cancelled: false,
    error: null,
    scoped,
    folders,
  };
}

let backupProgress: BackupProgress = { ...freshProgress(false, 0), active: false };

// Single-flight for restore lives in libraryExclusive (shared with finalize).

export function getBackupProgress(): BackupProgress {
  return backupProgress;
}

// ---------------------------------------------------------------------------
// Export — path helpers shared by full and scoped backups

/** Lower-cased absolute path — how DB rows and filesystem walks are compared. */
const fsKey = (p: string): string => {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/** Extension-less form of an fsKey, so a sidecar (`song.lrc`, `song.jpg`)
 *  travels with the kept audio (`song.mp3`) in a scoped export. */
const stemKey = (p: string): string => p.slice(0, p.length - path.extname(p).length);

function stemSet(files: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const f of files) out.add(stemKey(f));
  return out;
}

interface ZipEntry {
  abs: string;
  zip: string;
}

/**
 * Read `music_folders` and song paths from the SNAPSHOT, never the live db.
 * The VACUUM INTO copy is atomic; the live tables keep moving while a long
 * export runs, so a scan completing mid-export used to register a source
 * folder whose rows the zipped database never carried (orphan audio on
 * restore) — or drop one whose audio was walked but whose rows were gone.
 */
async function readSnapshotSources(
  snapshotPath: string,
): Promise<{ folders: string[]; songPaths: string[] }> {
  const { DatabaseSync } = await import("node:sqlite");
  const snap = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const folders = (
      snap.prepare("SELECT path FROM music_folders").all() as Array<{ path: string }>
    ).map((r) => r.path);
    const songPaths = (
      snap.prepare("SELECT file_path FROM songs").all() as Array<{ file_path: string }>
    ).map((r) => r.file_path);
    return { folders, songPaths };
  } finally {
    snap.close();
  }
}

/** One flat-or-recursive file list, used for every payload directory so the
 *  total (and therefore the ETA) is known before streaming starts. */
function collectFiles(
  dir: string,
  zipPrefix: string,
  out: ZipEntry[],
  scope: { files: Set<string>; stems: Set<string> } | null,
  depth = 0,
): void {
  if (depth > 16) return;
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of list) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectFiles(abs, `${zipPrefix}/${e.name}`, out, scope, depth + 1);
    } else if (e.isFile()) {
      if (scope) {
        const key = fsKey(abs);
        if (!scope.files.has(key) && !scope.stems.has(stemKey(key))) continue;
      }
      out.push({ abs, zip: `${zipPrefix}/${e.name}` });
    }
  }
}

function filesSize(entries: ZipEntry[]): number {
  let total = 0;
  for (const e of entries) {
    try {
      total += fs.statSync(e.abs).size;
    } catch {
      /* vanished between listing and stat — the append will skip it too */
    }
  }
  return total;
}

/**
 * Trim a VACUUM'd snapshot down to the chosen folders BEFORE it is zipped:
 * their songs (and every subfolder beneath them) survive, plus the ancestor
 * chain so breadcrumbs still resolve after a restore — everything else is
 * deleted from the throwaway copy (the live library is never touched).
 *
 * Returns what the export still needs: the file paths and cover files that
 * belong to whatever survived, ready for filtering the payload lists.
 */
async function applyScope(
  snapshotPath: string,
  folderIds: number[],
): Promise<{
  files: Set<string>;
  stems: Set<string>;
  covers: Set<string>;
  songs: number;
  folders: number;
}> {
  type Snap = {
    prepare(sql: string): {
      all(...p: unknown[]): unknown[];
      get(...p: unknown[]): unknown;
      run(...p: unknown[]): { changes: number | bigint };
    };
    close(): void;
  };
  type Ctor = new (p: string) => Snap;
  let CtorRef: Ctor | undefined;
  try {
    const mod = (await import("node:sqlite")) as { DatabaseSync?: Ctor };
    CtorRef = mod.DatabaseSync;
  } catch {
    CtorRef = undefined;
  }
  if (!CtorRef) {
    throw Object.assign(
      new Error("Folder-scoped backup needs node:sqlite, which this runtime does not have."),
      { status: 400 },
    );
  }
  const snap = new CtorRef(snapshotPath);
  try {
    const rows = snap.prepare("SELECT id, parent_id FROM app_folders").all() as Array<{
      id: number;
      parent_id: number | null;
    }>;
    const parents = new Map<number, number | null>(rows.map((r) => [r.id, r.parent_id]));
    const known = folderIds.filter((id) => parents.has(id));
    if (known.length === 0) {
      throw Object.assign(new Error("None of those folders exist in this library."), {
        status: 400,
      });
    }
    // The chosen folders AND everything under them — songs may live anywhere
    // inside that subtree …
    const tree = new Set<number>();
    const walkDown = (id: number, depth = 0): void => {
      if (depth > 64 || tree.has(id)) return;
      tree.add(id);
      for (const r of rows) if (r.parent_id === id) walkDown(r.id, depth + 1);
    };
    known.forEach((id) => walkDown(id));
    // … plus every ancestor, so a restored folder still has its breadcrumb.
    const keep = new Set<number>(tree);
    for (const id of tree) {
      let cur = parents.get(id) ?? null;
      for (let i = 0; cur != null && i < 64; i++) {
        keep.add(cur);
        cur = parents.get(cur) ?? null;
      }
    }

    const treeList = [...tree];
    const keepList = [...keep];
    // Songs are only allowed inside the chosen subtrees: an ancestor is kept
    // for its NAME, not for the songs of its other children.
    snap
      .prepare(
        `DELETE FROM songs WHERE app_folder_id IS NULL OR app_folder_id NOT IN (${treeList
          .map(() => "?")
          .join(",")})`,
      )
      .run(...treeList);
    // Safe under FK ON DELETE CASCADE: any folder whose descendants were kept
    // is itself in `keep`, so a kept child can never lose its parent here.
    snap
      .prepare(
        `DELETE FROM app_folders WHERE id NOT IN (${keepList.map(() => "?").join(",")})`,
      )
      .run(...keepList);
    // Prune music_folders not referenced by any surviving song so scoped backups
    // never walk or create empty unrelated external folders on restore.
    snap
      .prepare(
        "DELETE FROM music_folders WHERE id NOT IN (SELECT DISTINCT folder_id FROM songs WHERE folder_id IS NOT NULL)",
      )
      .run();

    const fileRows = snap.prepare("SELECT file_path FROM songs").all() as Array<{
      file_path: string;
    }>;
    const files = new Set(fileRows.map((r) => fsKey(r.file_path)));
    const covers = new Set<string>();
    for (const sql of [
      "SELECT cover_path FROM songs WHERE cover_path IS NOT NULL",
      "SELECT cover_path FROM app_folders WHERE cover_path IS NOT NULL",
    ]) {
      for (const r of snap.prepare(sql).all() as Array<{ cover_path: string }>) {
        covers.add(path.basename(r.cover_path));
      }
    }
    const songs = (snap.prepare("SELECT COUNT(*) AS n FROM songs").get() as { n: number }).n;
    const folders = (snap.prepare("SELECT COUNT(*) AS n FROM app_folders").get() as { n: number })
      .n;
    return { files, stems: stemSet(files), covers, songs, folders };
  } finally {
    try {
      snap.close();
    } catch {
      /* already closed */
    }
  }
}

// ---------------------------------------------------------------------------
// Export

/** Scope for one export. Omit `appFolderIds` to back up everything. */
export interface BackupOptions {
  appFolderIds?: number[];
}

/**
 * Stream a complete backup zip to the response. Nothing is buffered: the db
 * snapshot is vacuumed to a temp file (consistent, defragmented) and every
 * entry streams from disk, so a multi-GB library never touches JS memory.
 *
 * With `opts.appFolderIds` the SNAPSHOT is trimmed to those folders first, so
 * only their songs' audio, covers and structure reach the zip. Every run
 * reports into `backupProgress` (percent / elapsed / ETA for the UI) and is
 * single-flight — a second request gets a 409 while one is streaming.
 */
export async function streamBackup(res: Response, opts: BackupOptions = {}): Promise<void> {
  const folderIds = opts.appFolderIds?.length ? [...new Set(opts.appFolderIds)] : undefined;
  if (isRestoreActive()) {
    // A restore closes and swaps the database; a VACUUM from this side would
    // either fail or snapshot the wrong file.
    throw Object.assign(new Error("A restore is in progress — try again when it finishes."), {
      status: 409,
    });
  }
  if (backupProgress.active) {
    // Single-flight: a second click while one is streaming must not fork the
    // temp snapshots or interleave two zips into the status the UI is polling.
    throw Object.assign(new Error("A backup is already being created."), { status: 409 });
  }
  backupProgress = freshProgress(!!folderIds, folderIds?.length ?? 0);
  // Identity of THIS run: `res.on("close")` always fires right after
  // "finish", and a second export may already own the status object by then —
  // the old settle() compared finishedAt against whatever was current and
  // stamped the NEW run finished/cancelled on behalf of the old one.
  const run = backupProgress;

  const vacuumPath = path.join(DATA.dir, `.export-${Date.now()}.db`);
  const cleanup = () => {
    // Windows keeps the snapshot db open until the archiver's fd is GC'd; a
    // bare rm on the abort path used to fail with EBUSY and leak one
    // multi-GB temp per aborted export. Retry briefly; a stale leftover is
    // also swept on the next boot (db.ts).
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = `${vacuumPath}${suffix}`;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.rmSync(target, { force: true });
          break;
        } catch {
          if (attempt === 3) break;
          syncSleep(100 * (attempt + 1));
        }
      }
    }
  };
  /** First terminal event wins: finish (full), close-abort, or error. */
  const settle = (patch: Partial<BackupProgress>): void => {
    if (backupProgress !== run) return;
    if (run.finishedAt) return;
    backupProgress = { ...run, ...patch, active: false, finishedAt: Date.now() };
  };

  // Terminal events attached BEFORE the (potentially minutes-long) prepare
  // phase: `close` fires exactly once, and it used to be registered only
  // after VACUUM/collect — a client that went away during prepare settled
  // nothing, leaving `active: true` forever so every later export 409'd
  // until the server restarted.
  let clientGone = false;
  let archiveRef: { abort: () => void } | null = null;
  res.on("finish", () => {
    settle({});
    cleanup();
  });
  res.on("close", () => {
    clientGone = true;
    settle({ cancelled: !res.writableFinished });
    // Abort a mid-flight archiver too: otherwise it stalls against the dead
    // socket, `await archive.finalize()` never settles, and the vacuum copy's
    // disk space stays pinned until the process exits.
    try {
      archiveRef?.abort();
    } catch {
      /* already finished */
    }
    cleanup();
  });

  try {
    const db = getDb();
    // One consistent snapshot even while a scan or download is writing.
    db.exec(`VACUUM INTO '${vacuumPath.replace(/'/g, "''")}'`);

    // Folder scope: trim the SNAPSHOT (never the live library) to the chosen
    // folders, and collect the file/cover sets the payload filters need.
    const scope = folderIds ? await applyScope(vacuumPath, folderIds) : null;

    // Source classification + orphan accounting read the SNAPSHOT, not the
    // live db (see readSnapshotSources).
    const snapshot = await readSnapshotSources(vacuumPath);
    const sourcePaths = snapshot.folders.map((s) => path.resolve(s));
    const usedNames = new Set<string>([...RESERVED_NAMES]);
    const internal: string[] = [];
    const externalRaw: string[] = [];
    for (const abs of sourcePaths) {
      if (isInside(abs, DATA.dir)) {
        const rel = path.relative(DATA.dir, abs).split(path.sep).join("/");
        // App-owned directories (covers, engine-venv, …) are never payload
        // sources — "covers" as a scanned source used to zip every mp4 cover
        // a second time under the same name. downloads stays excluded too;
        // its files ride under the dedicated downloads/ bucket below.
        const top = rel.split("/")[0].toLowerCase();
        if (rel && !RESERVED_NAMES.has(top) && !internal.includes(rel)) internal.push(rel);
      } else {
        externalRaw.push(abs);
      }
    }
    // An external folder whose sanitized name equals an internal source's TOP
    // segment would remap BOTH to <dataDir>/<name> on restore and blow up the
    // UNIQUE index mid-remap (half-remapped library, generic 500). Seed the
    // used-name set with the internal segments before naming externals.
    for (const rel of internal) usedNames.add(rel.split("/")[0].toLowerCase());

    // Walk external sources from their CANONICAL root: song rows store
    // realpath-synced paths, so a symlinked source folder (`from` = the link
    // path) never prefix-matched its own rows and those songs were never
    // remapped on restore. Name the folder after the path the USER registered.
    const canonSources = sourcePaths.map((p) => canonicalPath(p));
    const external: ExternalSource[] = [];
    const externalFiles: Array<{ from: string; as: string; files: string[] }> = [];
    for (const raw of externalRaw) {
      const root = canonicalPath(raw);
      const base = sanitizeName(path.basename(raw));
      let as = base;
      let n = 2;
      while (usedNames.has(as.toLowerCase())) as = `${base} (${n++})`;
      usedNames.add(as.toLowerCase());
      // Audio plus files sharing its stem (`.lrc` lyrics, `.jpg` art, …):
      // a sidecar is part of what the song IS, and internal source folders
      // already carried every file. Unrelated files stay out.
      const all: string[] = [];
      walkBackupFiles(root, all);
      const audioStems = new Set(
        all.filter((f) => isAudioFile(f)).map((f) => stemKey(fsKey(f))),
      );
      const files = all.filter(
        (f) => isAudioFile(f) || audioStems.has(stemKey(fsKey(f))),
      );
      // Sources can nest (a loose-file import registers its parent): the
      // narrower source archives its own files, so the wider walk must not
      // duplicate them into the zip under two prefixes.
      const descendants = canonSources.filter(
        (other) => fsKey(other) !== fsKey(root) && isInside(other, root),
      );
      const own = files.filter((f) => !descendants.some((other) => isInside(f, other)));
      // Scoped: only the songs that survived the snapshot trim (and their
      // sidecars — same stem) follow outside.
      const kept = scope
        ? own.filter(
            (f) => scope.files.has(fsKey(f)) || scope.stems.has(stemKey(fsKey(f))),
          )
        : own;
      external.push({ from: root, as });
      externalFiles.push({ from: root, as, files: kept });
    }

    // Honest reporting: rows whose audio lives under no walked source (a
    // forgotten source folder, a symlink pointing elsewhere) are NOT in this
    // zip — the other machine would show them as dead songs with no hint.
    try {
      const roots = [
        DATA.dir,
        DOWNLOADS_DIR,
        ...canonSources,
        ...internal.map((r) => path.join(DATA.dir, r)),
      ];
      let orphans = 0;
      for (const r of snapshot.songPaths) {
        if (fs.existsSync(r) && !roots.some((root) => isInside(r, root))) {
          orphans += 1;
        }
      }
      if (orphans > 0) {
        console.warn(
          `[backup] ${orphans} song file(s) live outside every scanned folder — they were NOT archived`,
        );
      }
    } catch {
      /* stats are best-effort — never fail a backup over a warning */
    }

    const manifest: BackupManifest = {
      app: "opera-music",
      format: 2,
      dataDir: DATA.dir,
      internal,
      external,
      ...(folderIds ? { scope: folderIds } : {}),
    };

    // Materialize every payload entry once. This is what makes the TOTAL known
    // before the first byte moves (the ETA is computed from it) and lets a
    // scoped export filter each directory with the same single code path.
    const entries: ZipEntry[] = [];
    if (fs.existsSync(DATA.coversDir)) {
      if (scope) {
        // Flat directory of `<id>.<ext>` files: filter by the covers the kept
        // songs/folders actually reference (collectFiles only knows about
        // AUDIO paths, so it would drop every cover in a scoped export).
        for (const name of fs.readdirSync(DATA.coversDir)) {
          if (scope.covers.has(name)) {
            entries.push({ abs: path.join(DATA.coversDir, name), zip: `covers/${name}` });
          }
        }
      } else {
        collectFiles(DATA.coversDir, "covers", entries, null);
      }
    }
    // downloads is carried even when its source-folder row was forgotten —
    // songs still point into it.
    if (fs.existsSync(DOWNLOADS_DIR)) collectFiles(DOWNLOADS_DIR, "downloads", entries, scope);
    for (const rel of internal) {
      const abs = path.join(DATA.dir, rel);
      if (fs.existsSync(abs)) collectFiles(abs, rel, entries, scope);
    }
    for (const ext of externalFiles) {
      for (const file of ext.files) {
        const relInside = path.relative(ext.from, file).split(path.sep).join("/");
        entries.push({ abs: file, zip: `${EXTERNAL}/${ext.as}/${relInside}` });
      }
    }

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2));
    // Drop entries whose file vanished between collection and streaming:
    // archiver raises on a missing file, and one deleted song used to abort
    // the whole (possibly multi-GB) zip mid-flight.
    const uniqueEntries = [...new Map(entries.map((entry) => [entry.zip, entry])).values()];
    const streamable = uniqueEntries.filter((e) => fs.existsSync(e.abs));
    if (streamable.length !== uniqueEntries.length) {
      console.warn(
        `[backup] ${uniqueEntries.length - streamable.length} payload file(s) vanished before streaming — skipped`,
      );
    }
    let vacuumSize = 0;
    try {
      vacuumSize = fs.statSync(vacuumPath).size;
    } catch {
      /* nothing sensible to report */
    }
    backupProgress.total = manifestBuf.length + vacuumSize + filesSize(streamable);

    // The client vanished during prepare — the close handler above already
    // settled the progress; don't write headers or build a zip nobody will read.
    if (clientGone || res.destroyed) {
      cleanup();
      return;
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="opera-music-backup-${today()}${folderIds ? "-folders" : ""}.zip"`,
    );

    // archiver v8: named class (the old `archiver("zip", …)` factory is gone).
    const archive = new ZipArchive({ zlib: { level: 6 } });
    archiveRef = archive;
    archive.on("error", (err: Error) => {
      console.error("[backup] archive failed:", err);
      settle({ error: err.message });
      cleanup();
      if (!res.writableEnded) res.destroy();
    });
    // Count what actually reaches the socket — percent and ETA come from this.
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        run.bytes += chunk.length;
        cb(null, chunk);
      },
    });
    archive.pipe(counter).pipe(res);
    backupProgress.phase = "streaming";

    archive.append(manifestBuf, { name: MANIFEST });
    archive.file(vacuumPath, { name: "library.db" });
    for (const e of streamable) archive.file(e.abs, { name: e.zip });
    await archive.finalize();
  } catch (err) {
    cleanup();
    if (clientGone || res.headersSent || res.writableEnded) {
      // Abort from the close handler or a failure after bytes moved — the
      // response is already gone, there is nobody to answer, and rethrowing
      // would make handle() write to a dead socket. The progress was
      // settled above.
      return;
    }
    settle({ error: err instanceof Error ? err.message : String(err) });
    throw err; // handle() turns pre-stream failures into a JSON 4xx/5xx
  }
}

// ---------------------------------------------------------------------------
// Restore

function openZip(zipPath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err) reject(new RestoreError("The uploaded file is not a valid Opera Music backup zip."));
      else resolve(zipfile);
    });
  });
}

/** Pass 1 — read ONLY the manifest, before writing anything to disk. */
async function readManifest(zipPath: string): Promise<BackupManifest> {
  const zipfile = await openZip(zipPath);
  try {
    return await new Promise<BackupManifest>((resolve, reject) => {
      zipfile.on("entry", (entry) => {
        if (entry.fileName !== MANIFEST) {
          zipfile.readEntry();
          return;
        }
        if (entry.uncompressedSize > 1_000_000) {
          reject(new RestoreError("The backup manifest is unreadably large."));
          return;
        }
        zipfile.openReadStream(entry, (err, stream) => {
          if (err) {
            reject(new RestoreError("The backup archive is damaged."));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BackupManifest;
              if (parsed.app !== "opera-music") {
                reject(new RestoreError("This zip is not an Opera Music backup."));
                return;
              }
              // Validate loosely: old (format 1) zips simply have no
              // external/internal sections; malformed entries are dropped
              // rather than trusted.
              resolve({
                app: parsed.app,
                format: parsed.format,
                dataDir: typeof parsed.dataDir === "string" ? parsed.dataDir : undefined,
                internal: Array.isArray(parsed.internal)
                  ? parsed.internal.filter(
                      (v): v is string =>
                        typeof v === "string" &&
                        v.length > 0 &&
                        !v.startsWith(".") &&
                        !v.split("/").includes(".."),
                    )
                  : [],
                external: Array.isArray(parsed.external)
                  ? parsed.external.filter(
                      (e): e is ExternalSource =>
                        !!e && typeof e.from === "string" && typeof e.as === "string",
                    )
                  : [],
              });
            } catch {
              reject(new RestoreError("The backup manifest is unreadable."));
            }
          });
          stream.on("error", () => reject(new RestoreError("The backup archive is damaged.")));
        });
      });
      zipfile.on("end", () =>
        reject(new RestoreError("This zip is not an Opera Music backup (manifest.json missing).")),
      );
      zipfile.on("error", () => reject(new RestoreError("The backup archive is damaged.")));
      zipfile.readEntry();
    });
  } finally {
    try {
      zipfile.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Where an entry belongs, or null to ignore it. The single source of truth
 * shared by every extraction pass, so validation and writing can never drift.
 *
 * Throws RestoreError on a zip-slip path (an entry that would resolve outside
 * the data dir) — callers get that check for free on EVERY entry they scan,
 * which is what lets the pre-swap pass reject a hostile zip before a single
 * live file is touched.
 */
function entryDestination(rel: string, manifest: BackupManifest, incomingDb: string): string | null {
  let dest: string | null = null;
  if (rel === "library.db") {
    dest = incomingDb;
  } else if (rel.startsWith(`${EXTERNAL}/`)) {
    // external/<FolderName>/<file> → <dataDir>/<FolderName>/<file>
    const rest = rel.slice(EXTERNAL.length + 1);
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const targetName = sanitizeName(rest.slice(0, slash));
      // A folder name owned by the app itself (covers, engine-venv, …) must
      // not be extracted over — genuine backups cannot produce it
      // (RESERVED_NAMES seeds the used-name set), so this only fires on a
      // crafted zip, and skipping the entry is the safe answer.
      if (!RESERVED_NAMES.has(targetName.toLowerCase())) {
        dest = path.resolve(DATA.dir, targetName, rest.slice(slash + 1));
      }
    }
  } else {
    // manifest.json was consumed in pass 1 — never re-extract it.
    // Top-level buckets match on their FIRST segment; manifest.internal values
    // are FULL relative paths (e.g. "music/rock"), so they must match as a
    // prefix with a path boundary — comparing them to the first segment made
    // every multi-segment internal source silently extract nowhere.
    const top = rel.split("/")[0];
    if (top === "covers" || top === "downloads") {
      dest = path.resolve(DATA.dir, rel);
    } else if ((manifest.internal ?? []).some((i) => rel === i || rel.startsWith(i + "/"))) {
      dest = path.resolve(DATA.dir, rel);
    }
  }
  // zip-slip: covers/../.. can leave the data dir after resolve().
  if (dest && !dest.startsWith(DATA.dir + path.sep)) {
    throw new RestoreError("The backup contains unsafe file paths.");
  }
  return dest;
}

/**
 * Pass 2a — the database only, plus a full name-validation sweep of every
 * entry in the zip. Nothing live is written here: the only bytes this touches
 * are the temp `incomingDb` file, so a damaged or hostile archive is caught
 * while the current library is still fully intact.
 */
async function extractDatabase(zipPath: string, manifest: BackupManifest): Promise<string> {
  const zipfile = await openZip(zipPath);
  const incomingDb = path.join(DATA.dir, `.restore-incoming-${randomUUID()}.db`);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let dbSeen = false;
      let dbWritten = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      const pass = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      zipfile.on("entry", (entry) => {
        const rel = entry.fileName.replace(/\\/g, "/");
        if (rel.endsWith("/")) {
          zipfile.readEntry();
          return;
        }
        let dest: string | null;
        try {
          dest = entryDestination(rel, manifest, incomingDb);
        } catch (err) {
          fail(err as Error);
          return;
        }
        if (dest !== incomingDb) {
          // A non-db entry: its NAME is validated above; its bytes are
          // written by extractFiles() AFTER the database swap succeeds.
          // The sweep must KEEP GOING after the db entry — the old code
          // resolved on the db's close, so payload names (including a
          // zip-slip) were first validated only AFTER the swap committed.
          zipfile.readEntry();
          return;
        }
        if (dbSeen) {
          fail(new RestoreError("This zip contains more than one library database."));
          return;
        }
        dbSeen = true;
        zipfile.openReadStream(entry, (err, stream) => {
          if (err) return fail(new RestoreError("The backup archive is damaged."));
          void pipeline(stream, fs.createWriteStream(incomingDb)).then(() => {
            dbWritten = true;
            if (!settled) zipfile.readEntry();
          }, (error) => fail(new RestoreError(`Could not extract the database: ${error.message}`)));
        });
      });
      zipfile.on("end", () => {
        if (dbSeen && dbWritten) pass();
        else fail(new RestoreError("This zip contains no library database."));
      });
      zipfile.on("error", () => fail(new RestoreError("The backup archive is damaged.")));
      zipfile.readEntry();
    });
  } catch (error) {
    try { fs.rmSync(incomingDb, { force: true }); } catch { /* best-effort */ }
    throw error;
  } finally {
    try {
      zipfile.close();
    } catch {
      /* already closed */
    }
  }
  return incomingDb;
}

/**
 * Open the incoming database read-only and read one row — BEFORE the swap.
 *
 * A zip that carries a corrupt/foreign database is refused here, while the
 * current library is untouched, instead of relying on the rollback path.
 * `node:sqlite` is a hard runtime requirement (see db.ts), so a probe that
 * cannot even open the module refuses too — never silently skips.
 */
async function probeDatabase(dbPath: string): Promise<void> {
  const refuse = () => {
    throw new RestoreError(
      "The backup's database could not be opened — your previous library was left untouched.",
      400,
    );
  };
  let mod: { DatabaseSync?: new (p: string, opts?: object) => { prepare(sql: string): { get(): unknown }; close(): void } };
  let probe: InstanceType<NonNullable<typeof mod.DatabaseSync>> | null = null;
  try {
    mod = (await import("node:sqlite")) as typeof mod;
    if (typeof mod.DatabaseSync !== "function") throw new Error("node:sqlite unavailable");
    try {
      probe = new mod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      probe = new mod.DatabaseSync(dbPath); // older signature: open read-write
    }
    try {
      probe.prepare("SELECT COUNT(*) AS n FROM songs").get();
    } finally {
      probe.close();
      probe = null;
    }
  } catch {
    // The inner finally already closed a probe that got far enough to open;
    // a constructor failure leaves `probe` null. Either way: refuse.
    refuse();
  }
}

/**
 * Pass 2b — the actual payload (covers, downloads, internal and external
 * audio), written ONLY after the database swap has committed. A failure here
 * can no longer leave new files beside a rolled-back database; individual
 * write errors are collected instead of aborting, and surface in the summary
 * as `note` so the client can tell the user exactly what did not land.
 */
async function extractFiles(
  zipPath: string,
  manifest: BackupManifest,
): Promise<{ covers: number; downloads: number; failed: string[] }> {
  const zipfile = await openZip(zipPath);
  const dummyDb = path.join(DATA.dir, `.restore-incoming-${Date.now()}.db`);
  let covers = 0;
  let downloads = 0;
  const failed: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      zipfile.on("entry", (entry) => {
        const rel = entry.fileName.replace(/\\/g, "/");
        if (rel.endsWith("/")) {
          zipfile.readEntry();
          return;
        }
        let dest: string | null;
        try {
          dest = entryDestination(rel, manifest, dummyDb);
        } catch (err) {
          reject(err as Error);
          return;
        }
        // The database was already moved into place by the swap; manifest.json
        // resolves to null (consumed in pass 1).
        if (dest === null || dest === dummyDb) {
          zipfile.readEntry();
          return;
        }
        const target = dest;
        zipfile.openReadStream(entry, async (err, stream) => {
          const temp = path.join(path.dirname(target), `.restore-${randomUUID()}.tmp`);
          try {
            if (err) throw err;
            try {
              fs.mkdirSync(path.dirname(target), { recursive: true });
            } catch (error) {
              stream.destroy();
              throw error;
            }
            await pipeline(stream, fs.createWriteStream(temp, { flags: "wx" }));
            fs.renameSync(temp, target);
              if (rel.startsWith("covers/")) covers += 1;
              else if (
                rel.startsWith("downloads/") ||
                rel.startsWith(`${EXTERNAL}/`) ||
                (manifest.internal ?? []).some((i) => rel === i || rel.startsWith(i + "/"))
              ) {
                downloads += 1;
              }
          } catch (error) {
            console.error(`[restore] could not write ${rel}:`, error);
            failed.push(rel);
            try { fs.rmSync(temp, { force: true }); } catch { /* best-effort */ }
          }
          zipfile.readEntry();
        });
      });
      zipfile.on("end", () => resolve());
      zipfile.on("error", () => reject(new RestoreError("The backup archive is damaged.")));
      zipfile.readEntry();
    });
  } finally {
    try {
      zipfile.close();
    } catch {
      /* already closed */
    }
  }
  return { covers, downloads, failed };
}

/** Stream the uploaded zip into the data dir (bounded, backpressure-aware). */
async function receiveZip(req: Request): Promise<string> {
  const tmp = path.join(DATA.dir, `.restore-${Date.now()}.zip`);
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    let size = 0;
    let discard = false; // over cap or disk error: stop WRITING, keep draining
    let settled = false;
    const removeTmp = () => {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* Windows may hold the handle briefly; boot sweeper collects if needed */
      }
    };
    const fail = (message: string, status = 400) => {
      if (settled) return;
      settled = true;
      discard = true;
      req.resume();
      if (!out.closed && !out.destroyed) {
        out.once("close", removeTmp);
        out.destroy();
      } else {
        removeTmp();
      }
      reject(new RestoreError(message, status));
    };
    req.on("data", (chunk: Buffer) => {
      if (discard || settled) return;
      size += chunk.length;
      if (size > MAX_RESTORE_BYTES) {
        discard = true;
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });
    req.on("end", () => {
      if (settled) return;
      if (discard || out.destroyed) {
        fail("The backup is larger than 64 GB.", 413);
        return;
      }
      out.end(() => {
        if (settled) return;
        settled = true;
        resolve();
      });
    });
    req.on("error", (e: Error) => fail(`Upload failed: ${e.message}`));
    req.on("close", () => {
      if (!req.readableEnded) fail("The upload was interrupted.");
    });
    out.on("error", (e: NodeJS.ErrnoException) => {
      // A server-side storage failure (disk full, permission) is not the
      // client's fault — 500, not 400.
      fail(`Could not store the upload: ${e.message}`, 500);
    });
  });
  return tmp;
}

/**
 * Receive a backup zip and replace this installation's library with it.
 *
 * Order matters: manifest verified → database extracted + every entry name
 * validated → incoming db probed → db swapped (with a restore point) →
 * payload written → paths remapped → counts reported.
 *
 * Anything that can fail because the ZIP is bad happens before the swap, so
 * it leaves the current library completely untouched; a failure AT the swap
 * rolls back automatically; and payload files are only ever written once the
 * new database is live, so a rollback can no longer leave new cover/download
 * files beside the old database.
 */
export async function receiveAndRestore(req: Request): Promise<RestoreSummary> {
  if (isRestoreActive()) {
    // Refuse BEFORE consuming the body so the second upload is cheap.
    throw new RestoreError("A restore is already running.", 409);
  }
  // A running scan holds an in-memory file list across the swap and keeps
  // ingesting into whatever getDb() points at — refuse before the upload.
  if (getScanStatus().scanning) {
    throw new RestoreError("A scan is running — wait for it to finish, then import again.", 409);
  }
  // A finalize moves a file into the library and writes its row. The client
  // disables the buttons during a download, but the API (and a second tab)
  // must not be able to interleave it with the swap.
  if (isFinalizeActive()) {
    throw new RestoreError(
      "A download is being saved — wait for it to finish, then import again.",
      409,
    );
  }
  // The reverse direction of streamBackup's restore check: a swap running
  // while a zip streams would overwrite payload files the archiver is still
  // reading, and close the snapshot db out from under it.
  if (getBackupProgress().active) {
    throw new RestoreError(
      "A backup is being created — wait for it to finish, then import again.",
      409,
    );
  }
  beginRestore();
  try {
    return await receiveAndRestoreLocked(req);
  } finally {
    endRestore();
  }
}

async function receiveAndRestoreLocked(req: Request): Promise<RestoreSummary> {
  const zipPath = await receiveZip(req);
  let incomingDb: string | null = null;
  let manifest: BackupManifest | null = null;
  try {
    manifest = await readManifest(zipPath);

    // Pass 2a: the incoming database ONLY — while sweeping every entry name
    // through the zip-slip check. Nothing live is touched at this point.
    incomingDb = await extractDatabase(zipPath, manifest);
    if (!fs.existsSync(incomingDb)) {
      throw new RestoreError("The backup does not contain a library database.");
    }
    await probeDatabase(incomingDb);

    // ---- swap the database (the only moment the db is closed) ----
    closeDatabase();
    let replaced = false;
    let remapped: number;
    try {
      const restorePoint = `${DATA.dbPath}.before-restore`;
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.rmSync(`${restorePoint}${suffix}`, { force: true });
        } catch {
          /* fresh restore point */
        }
      }
      // Copy each file to a temp name and RENAME it into place. A copyFileSync
      // that dies mid-write (ENOSPC) used to leave a PARTIAL restore point
      // whose existsSync() passed — the rollback then deleted the intact live
      // database and installed the truncated copy over it.
      for (const suffix of ["", "-wal", "-shm"]) {
        const src = `${DATA.dbPath}${suffix}`;
        if (!fs.existsSync(src)) continue;
        const tmp = `${restorePoint}${suffix}.tmp`;
        fs.copyFileSync(src, tmp);
        fs.renameSync(tmp, `${restorePoint}${suffix}`);
      }
      replaced = true;
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.rmSync(`${DATA.dbPath}${suffix}`, { force: true });
        } catch {
          /* replaced below */
        }
      }
      fs.renameSync(incomingDb, DATA.dbPath);
      await openDatabase();
      remapped = remapBackupPaths(manifest);
    } catch (err) {
      closeDatabase();
      try {
        const restorePoint = `${DATA.dbPath}.before-restore`;
        for (const suffix of ["", "-wal", "-shm"]) {
          if (!replaced) break;
          const src = `${restorePoint}${suffix}`;
          fs.rmSync(`${DATA.dbPath}${suffix}`, { force: true });
          if (fs.existsSync(src)) {
            fs.copyFileSync(src, `${DATA.dbPath}${suffix}`);
          }
        }
        await openDatabase();
      } catch (rollbackError) {
        console.error("[restore] could not reopen the previous library:", rollbackError);
        throw new RestoreError("Could not reopen the previous library. Check the restore point before retrying.", 500);
      }
      console.error("[restore] could not install the imported library:", err);
      throw new RestoreError(
        "The backup's database could not be opened — your previous library was restored intact.",
      );
    }

    // ---- payload: written only AFTER the swap committed ----
    //
    // The old order extracted everything first, so a rolled-back swap left the
    // backup's covers/downloads already overwritten on disk next to the OLD
    // database — a mixed state no rollback could undo. Individual write
    // failures are collected (not fatal) and reported via `note`.
    const files = await extractFiles(zipPath, manifest).catch((error) => {
      console.error("[restore] could not finish extracting archive:", error);
      return { covers: 0, downloads: 0, failed: ["archive payload"] };
    });

    // External sources get their real folder even when the zip carried no
    // files (an empty source still deserves a scannable path, not the old
    // machine's dead one).
    for (const ext of manifest.external ?? []) {
      try {
        fs.mkdirSync(path.join(DATA.dir, sanitizeName(ext.as)), { recursive: true });
      } catch {
        /* reported below if it matters */
      }
    }

    const db = getDb();
    const summary: RestoreSummary = {
      songs: (db.prepare("SELECT COUNT(*) AS n FROM songs").get() as { n: number }).n,
      folders: (db.prepare("SELECT COUNT(*) AS n FROM app_folders").get() as { n: number }).n,
      covers: files.covers,
      downloads: files.downloads,
      remapped,
      external: (manifest.external ?? []).length,
    };
    if (files.failed.length > 0) {
      summary.note =
        `${files.failed.length} file${files.failed.length === 1 ? "" : "s"} could not be written ` +
        `(${files.failed.slice(0, 3).join(", ")}${files.failed.length > 3 ? ", …" : ""}) — ` +
        "the database was restored, but those cover/audio files are missing.";
      console.error("[restore] files not written:", files.failed);
    }
    return summary;
  } finally {
    try {
      fs.rmSync(zipPath, { force: true });
      if (incomingDb) {
        // A read-only probe can leave journal files beside the temp db.
        for (const suffix of ["", "-wal", "-shm"]) {
          fs.rmSync(`${incomingDb}${suffix}`, { force: true });
        }
      }
    } catch {
      /* best-effort */
    }
    // Idempotent: guarantees the server is serving again even if the swap
    // failed between closeDatabase() and the rollback path.
    await openDatabase().catch((err) => console.error("[restore] database unavailable:", err));
  }
}

function remapBackupPaths(manifest: BackupManifest): number {
  const stripTrailing = (p: string): string => {
    if (p.length <= 1 || /^[A-Za-z]:[\\/]?$/.test(p)) return p;
    return p.replace(/[\\/]+$/, "");
  };
  const mappings = [
    ...(manifest.dataDir ? [{ from: stripTrailing(manifest.dataDir), to: DATA.dir }] : []),
    ...(manifest.external ?? []).map(({ from, as }) => ({
      from: stripTrailing(from),
      to: path.join(DATA.dir, sanitizeName(as)),
    })),
  ]
    .filter(({ from }) => from.length > 0)
    .sort((a, b) => b.from.length - a.from.length);

  const claim = (value: string): string | null => {
    for (const { from, to } of mappings) {
      const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(from);
      const source = windows ? from.replace(/\\/g, "/").toLowerCase() : from.replace(/\/+$/, "");
      const candidate = windows ? value.replace(/\\/g, "/").toLowerCase() : value;
      if (candidate === source || candidate === `${source}/`) return to;
      if (!candidate.startsWith(`${source}/`)) continue;
      const tail = value.slice(from.length + 1);
      const dest = path.resolve(to, windows ? tail.replace(/\\/g, "/") : tail);
      if (isInside(dest, to)) return dest;
    }
    return null;
  };

  const db = getDb();
  let remapped = 0;
  db.exec("BEGIN");
  try {
    const songs = db.prepare("SELECT id, file_path AS path FROM songs").all() as Array<{ id: number; path: string }>;
    const seenSongPaths = new Set(songs.map((s) => s.path));
    const setSong = db.prepare("UPDATE songs SET file_path = ? WHERE id = ?");
    for (const row of songs) {
      const next = claim(row.path);
      if (next !== null && next !== row.path && !seenSongPaths.has(next)) {
        seenSongPaths.delete(row.path);
        seenSongPaths.add(next);
        setSong.run(next, row.id);
        remapped += 1;
      }
    }
    const folders = db.prepare("SELECT id, path FROM music_folders").all() as Array<{ id: number; path: string }>;
    const seenFolderPaths = new Set(folders.map((f) => f.path));
    const setFolder = db.prepare("UPDATE music_folders SET path = ? WHERE id = ?");
    for (const row of folders) {
      const next = claim(row.path);
      if (next !== null && next !== row.path && !seenFolderPaths.has(next)) {
        seenFolderPaths.delete(row.path);
        seenFolderPaths.add(next);
        setFolder.run(next, row.id);
      }
    }
    const settings = getSettings();
    if (typeof settings.scanDir === "string" && settings.scanDir) {
      const next = claim(settings.scanDir);
      if (next !== null && next !== settings.scanDir) updateSettings({ scanDir: next });
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return remapped;
}
