import fs from "node:fs";
import path from "node:path";
import { DATA } from "./config.js";

/**
 * Minimal synchronous SQLite surface used by every service — backed by the
 * built-in `node:sqlite` (Node >= 22.13, which the engines field already
 * requires).
 */
export interface OperaStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface OperaDatabase {
  exec(sql: string): void;
  prepare(sql: string): OperaStatement;
  close(): void;
}

let db: OperaDatabase | null = null;
let opening: Promise<OperaDatabase> | null = null;

async function createDatabase(path: string): Promise<OperaDatabase> {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(path) as unknown as OperaDatabase;
}

/** Prepare the data directory and open the SQLite database. */
export async function openDatabase(): Promise<OperaDatabase> {
  if (db) return db;
  if (!opening) {
    opening = initializeDatabase().finally(() => {
      opening = null;
    });
  }
  return opening;
}

async function initializeDatabase(): Promise<OperaDatabase> {
  fs.mkdirSync(DATA.dir, { recursive: true });
  fs.mkdirSync(DATA.coversDir, { recursive: true });

  sweepStaleTempFiles();

  const candidate = await createDatabase(DATA.dbPath);

  try {
    candidate.exec("PRAGMA journal_mode = WAL;");
    candidate.exec("PRAGMA foreign_keys = ON;");

  // Snapshot BEFORE migrate() can ALTER anything: installing a new version
  // must never be able to cost the library. Fires only when the on-disk
  // schema predates the newest columns (a normal boot is a no-op), and it is
  // ONE rolling library.db.bak so backups never pile up.
    try {
      if (schemaIsLegacy(candidate)) {
        const bak = `${DATA.dbPath}.bak`;
        for (const stale of [bak, `${bak}-wal`, `${bak}-shm`]) fs.rmSync(stale, { force: true });
        candidate.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
        console.log(`[db] older schema detected — pre-update backup written to ${bak}`);
      }
    } catch (err) {
      console.error("[db] pre-update backup failed:", err);
    }
    migrate(candidate);
  } catch (err) {
    candidate.close();
    throw err;
  }
  db = candidate;
  return candidate;
}

/**
 * Delete leftover export/restore temp files older than a day. An aborted
 * backup or restore normally cleans up after itself, but a Windows EBUSY (the
 * snapshot db still held by the archiver) or a hard crash can leave a
 * multi-GB `.export-*.db` / `.restore-*.zip` behind — one per attempt, with
 * no other sweeper. Boot time is the one moment nothing else holds them.
 */
function sweepStaleTempFiles(): void {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const patterns = [/^\.export-\d+\.db/, /^\.restore-\d+\.zip$/, /^\.restore-incoming-\d+\.db/];
  let names: string[];
  try {
    names = fs.readdirSync(DATA.dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!patterns.some((p) => p.test(name))) continue;
    const abs = path.join(DATA.dir, name);
    try {
      if (fs.statSync(abs).mtimeMs < cutoff) fs.rmSync(abs, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * True when the songs table predates the newest columns — i.e. an update is
 * about to ALTER it. An empty result means no songs table at all (fresh
 * database): there is nothing to lose and nothing to back up.
 */
function schemaIsLegacy(database: OperaDatabase): boolean {
  try {
    const cols = database.prepare("PRAGMA table_info(songs)").all() as Array<{ name: string }>;
    if (cols.length === 0) return false;
    const names = new Set(cols.map((c) => c.name));
    return (
      ["artist_override", "album_override", "file_mtime", "play_count", "last_played_at",
        "cover_checked", "cover_video", "sort_order", "content_hash"].some((name) => !names.has(name))
    );
  } catch {
    return false;
  }
}

export function getDb(): OperaDatabase {
  if (!db) throw new Error("Database not opened. Call openDatabase() first.");
  return db;
}

function migrate(db: OperaDatabase): void {
  // 1. Create tables (IF NOT EXISTS). Column additions for pre-existing tables
  //    happen in step 2 BEFORE any index is created, so indexes that reference
  //    newer columns never fail on upgraded databases.
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS music_folders (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      path       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_folders (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      parent_id      INTEGER REFERENCES app_folders(id) ON DELETE CASCADE,
      cover_path     TEXT,
      cover_modified INTEGER NOT NULL DEFAULT 0,
      cover_video    INTEGER NOT NULL DEFAULT 0,
      position       INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS songs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path      TEXT NOT NULL UNIQUE,
      file_name      TEXT NOT NULL,
      folder_id      INTEGER REFERENCES music_folders(id) ON DELETE SET NULL,
      display_title  TEXT NOT NULL,
      title_override TEXT,
      artist         TEXT NOT NULL DEFAULT '',
      album          TEXT NOT NULL DEFAULT '',
      track          INTEGER,
      duration       REAL,
      mime           TEXT,
      size_bytes     INTEGER NOT NULL DEFAULT 0,
      favorite       INTEGER NOT NULL DEFAULT 0,
      app_folder_id  INTEGER REFERENCES app_folders(id) ON DELETE SET NULL,
      cover_path     TEXT,
      cover_modified INTEGER NOT NULL DEFAULT 0,
      cover_video    INTEGER NOT NULL DEFAULT 0,
      sort_order     INTEGER NOT NULL DEFAULT 0,
      content_hash   TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
  `);

  // 2. Idempotent column upgrades (must precede index creation).
  ensureColumn(db, "app_folders", "cover_path", "TEXT");
  ensureColumn(db, "app_folders", "cover_modified", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "app_folders", "cover_video", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "app_folders", "position", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "app_folders", "updated_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "songs", "cover_video", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "songs", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "songs", "content_hash", "TEXT");
  // Human-edited tag fields: the rescan upsert prefers these over the file's
  // own tags (COALESCE), so an edit survives the file changing on disk.
  ensureColumn(db, "songs", "artist_override", "TEXT");
  ensureColumn(db, "songs", "album_override", "TEXT");
  // File mtime at last read — the cheap "unchanged" pass compares size AND
  // mtime, so an in-place edit that keeps the file's size is still noticed.
  ensureColumn(db, "songs", "file_mtime", "INTEGER NOT NULL DEFAULT 0");
  // Play history: 0 = never played (keeps ORDER BY / WHERE simple on upgrades).
  ensureColumn(db, "songs", "play_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "songs", "last_played_at", "INTEGER NOT NULL DEFAULT 0");
  // 1 = a full metadata pass already settled the embedded-art question (rows
  // written before this column existed default to 1, keeping their semantics;
  // no mass re-read on upgrade). scannerService resets it to 0 ONLY when an
  // extraction fails, so the next scan retries that file instead of the cheap
  // pass treating it as permanently done.
  ensureColumn(db, "songs", "cover_checked", "INTEGER NOT NULL DEFAULT 1");

  // 3. Indexes — created after all referenced columns are guaranteed to exist.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_app_folders_parent ON app_folders(parent_id);
    CREATE INDEX IF NOT EXISTS idx_songs_app_folder  ON songs(app_folder_id);
    CREATE INDEX IF NOT EXISTS idx_songs_app_sort   ON songs(app_folder_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_songs_favorite    ON songs(favorite);
    CREATE INDEX IF NOT EXISTS idx_songs_folder      ON songs(folder_id);
    CREATE INDEX IF NOT EXISTS idx_songs_artist      ON songs(artist);
    CREATE INDEX IF NOT EXISTS idx_songs_album       ON songs(album);
    CREATE INDEX IF NOT EXISTS idx_songs_title       ON songs(display_title);
    CREATE INDEX IF NOT EXISTS idx_songs_content     ON songs(content_hash);
  `);
}

/** Add a column to an existing table if it isn't already present. */
function ensureColumn(db: OperaDatabase, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/** Shut down the database cleanly (used on server exit). */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}
