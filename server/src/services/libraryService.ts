import { getDb } from "../db.js";
import type { AppFolder, FolderNode, Song } from "../types.js";
import { deleteCoverForFolder, deleteCoverForSong } from "./coverService.js";

/** Columns we select for song rows (maps to the Song type). */
const SONG_COLUMNS = `id, file_path AS filePath, file_name AS fileName,
  folder_id AS folderId, display_title AS displayTitle, title_override AS titleOverride,
  artist, album, track, duration, mime, size_bytes AS sizeBytes, favorite,
  app_folder_id AS appFolderId, cover_path AS coverPath, cover_modified AS coverModified,
  cover_video AS coverVideo, sort_order AS sortOrder,
  play_count AS playCount, last_played_at AS lastPlayedAt,
  created_at AS createdAt, updated_at AS updatedAt`;

export interface SongFilters {
  search?: string;
  appFolderId?: number | null;
  favoriteOnly?: boolean;
  limit?: number;
  offset?: number;
  /** Use the manual drag-and-drop sort order instead of tag ordering. */
  order?: "manual" | "recent" | "played" | "plays";
}

export interface SongPage {
  songs: Song[];
  total: number;
}

/**
 * Escape SQL LIKE wildcards so a literal "%" or "_" in the user's search text
 * matches itself instead of acting as a pattern. Requires ESCAPE '\' below.
 */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * WHERE clause + bound params shared by listSongs/countSongs, so the two can
 * never drift apart (they previously duplicated ~20 lines each).
 */
function buildFilters(filters: Omit<SongFilters, "limit" | "offset">): {
  where: string[];
  params: Array<string | number | null>;
} {
  const where: string[] = [];
  const params: Array<string | number | null> = [];

  if (filters.search && filters.search.trim()) {
    const q = `%${escapeLike(filters.search.trim())}%`;
    where.push(
      "(display_title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' " +
        "OR album LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\')",
    );
    params.push(q, q, q, q);
  }
  if (filters.favoriteOnly) where.push("favorite = 1");
  if (filters.appFolderId !== undefined) {
    if (filters.appFolderId === null) where.push("app_folder_id IS NULL");
    else {
      where.push("app_folder_id = ?");
      params.push(filters.appFolderId);
    }
  }
  // "played" / "plays" also imply "only songs that were actually played",
  // so Home's history rows never show never-played filler.
  if (filters.order === "played" || filters.order === "plays") where.push("play_count > 0");

  return { where, params };
}

export function listSongs(filters: SongFilters = {}): Song[] {
  const { where, params } = buildFilters(filters);

  const orderBy =
    filters.order === "manual"
      ? "sort_order ASC, display_title ASC, id ASC"
      : filters.order === "recent"
        ? "created_at DESC, id DESC"
        : filters.order === "played"
          ? "last_played_at DESC, id DESC"
          : filters.order === "plays"
            ? "play_count DESC, last_played_at DESC, id DESC"
            : "artist ASC, album ASC, track ASC, display_title ASC, id ASC";

  // Build LIMIT/OFFSET clause with validated integers (never user-supplied
  // strings — these come from query params). Offset is required for paginated
  // infinite-scroll fetching; without it every page returns the first N rows.
  const limit = filters.limit !== undefined ? Math.max(0, Math.floor(filters.limit)) : null;
  const offset = filters.offset !== undefined ? Math.max(0, Math.floor(filters.offset)) : null;
  let limitClause = "";
  if (limit !== null) {
    limitClause = `LIMIT ${limit}`;
    if (offset !== null) limitClause += ` OFFSET ${offset}`;
  } else if (offset !== null) {
    // offset without limit must still skip rows (SQLite: LIMIT -1 = no limit),
    // otherwise the parameter was silently ignored and paged callers overlapped.
    limitClause = `LIMIT -1 OFFSET ${offset}`;
  }
  const sql = `SELECT ${SONG_COLUMNS} FROM songs
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY ${orderBy}
    ${limitClause}`;
  return getDb().prepare(sql).all(...params) as unknown as Song[];
}

/** Count songs matching the given filters (used for pagination). */
export function countSongs(filters: Omit<SongFilters, "limit" | "offset"> = {}): number {
  const { where, params } = buildFilters(filters);
  const sql = `SELECT COUNT(*) AS n FROM songs ${where.length ? "WHERE " + where.join(" AND ") : ""}`;
  return (getDb().prepare(sql).get(...params) as { n: number }).n;
}

/** Paginated song listing: returns a page plus the total matching count. */
export function listSongsPage(filters: SongFilters = {}): SongPage {
  const { limit, offset, ...countFilters } = filters;
  return {
    songs: listSongs(filters),
    total: countSongs(countFilters),
  };
}

export function getSong(id: number): Song | undefined {
  return getDb()
    .prepare(`SELECT ${SONG_COLUMNS} FROM songs WHERE id = ?`)
    .get(id) as Song | undefined;
}

/** Look a song up by its absolute file path (used by the download import). */
export function findSongByPath(filePath: string): Song | undefined {
  return getDb()
    .prepare(`SELECT ${SONG_COLUMNS} FROM songs WHERE file_path = ?`)
    .get(filePath) as Song | undefined;
}

/** Fetch songs by id, preserving the requested id order (for session restore). */
export function getSongsByIds(ids: number[]): Song[] {
  if (ids.length === 0) return [];
  const uniq = [...new Set(ids)];
  const placeholders = uniq.map(() => "?").join(",");
  const rows = getDb()
    .prepare(`SELECT ${SONG_COLUMNS} FROM songs WHERE id IN (${placeholders})`)
    .all(...uniq) as unknown as Song[];
  const byId = new Map(rows.map((s) => [s.id, s]));
  return ids.map((id) => byId.get(id)).filter((s): s is Song => s !== undefined);
}

/**
 * Record a play: bump play_count and stamp last_played_at.
 * Rapid re-plays of the same song (double-click, seek-back) count once per
 * 30 seconds so history stays meaningful without a debouncing client.
 * The 30 s window anchors to the last COUNTED play: previously
 * last_played_at was restamped on every call, so replaying a short track at
 * < 30 s intervals kept the comparison inside the window forever and
 * play_count never grew past 1.
 */
export function recordPlay(id: number): { playCount: number; lastPlayedAt: number } | null {
  const now = Date.now();
  const existing = getSong(id);
  if (!existing) return null;
  if (existing.lastPlayedAt >= now - 30_000) {
    // Inside the de-dupe window: neither the count nor the anchor moves.
    return { playCount: existing.playCount, lastPlayedAt: existing.lastPlayedAt };
  }
  getDb()
    .prepare("UPDATE songs SET play_count = play_count + 1, last_played_at = ? WHERE id = ?")
    .run(now, id);
  const row = getDb()
    .prepare("SELECT play_count AS playCount, last_played_at AS lastPlayedAt FROM songs WHERE id = ?")
    .get(id) as { playCount: number; lastPlayedAt: number } | undefined;
  return row ?? null;
}

export interface SongPatch {
  displayTitle?: string;
  artist?: string;
  album?: string;
  favorite?: boolean;
  appFolderId?: number | null;
}

/**
 * Update app-level metadata. Title/artist/album live in our own data layer and
 * never write to the source file, which keeps things safe and reversible.
 *
 * Each edited field also records an *_override, which the scan upsert prefers
 * over the file's tag (COALESCE) — so a human's choice survives a rescan even
 * when the file itself changes on disk. Previously only the title did this,
 * and an edited artist/album silently reverted the next time the file was
 * touched.
 */
export function updateSong(id: number, patch: SongPatch): Song {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  const now = Date.now();
  // Thrown (not asserted): the row can vanish between a route's existence
  // check and this call (a second tab deleting it), and `getSong(id)!` below
  // then crashed with a TypeError → 500 instead of a clean 404.
  const missing = () =>
    Object.assign(new Error("Song not found"), { status: 404 });

  if (patch.displayTitle !== undefined) {
    sets.push("display_title = ?");
    params.push(patch.displayTitle);
    sets.push("title_override = ?");
    params.push(patch.displayTitle.trim() ? patch.displayTitle : null);
  }
  if (patch.artist !== undefined) {
    const trimmedArtist = patch.artist.trim();
    sets.push("artist = ?");
    params.push(trimmedArtist);
    sets.push("artist_override = ?");
    params.push(trimmedArtist);
  }
  if (patch.album !== undefined) {
    const trimmedAlbum = patch.album.trim();
    sets.push("album = ?");
    params.push(trimmedAlbum);
    sets.push("album_override = ?");
    params.push(trimmedAlbum);
  }
  if (patch.favorite !== undefined) {
    sets.push("favorite = ?");
    params.push(patch.favorite ? 1 : 0);
  }
  if (patch.appFolderId !== undefined) {
    sets.push("app_folder_id = ?");
    params.push(patch.appFolderId);
    // Only append to the end of the destination when the folder actually
    // changes: a move to the song's CURRENT folder used to teleport it to
    // the end of the very list it was already in.
    const currentFolderId = getDb()
      .prepare("SELECT app_folder_id FROM songs WHERE id = ?")
      .get(id) as { app_folder_id: number | null } | undefined;
    if (
      patch.appFolderId !== null &&
      patch.appFolderId !== currentFolderId?.app_folder_id
    ) {
      const next = getDb()
        .prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM songs WHERE app_folder_id = ?")
        .get(patch.appFolderId) as { m: number };
      sets.push("sort_order = ?");
      params.push(next.m + 1);
    }
  }

  if (sets.length) {
    sets.push("updated_at = ?");
    params.push(now);
    const sql = `UPDATE songs SET ${sets.join(", ")} WHERE id = ?`;
    params.push(id);
    getDb().prepare(sql).run(...params);
  }
  const updated = getSong(id);
  if (!updated) throw missing();
  return updated;
}

/** Local validation error surfaced to clients as HTTP 400 by handle(). */
function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

export function deleteSong(id: number): void {
  const song = getSong(id);
  if (!song) return;
  deleteCoverForSong(song);
  getDb().prepare("DELETE FROM songs WHERE id = ?").run(id);
}

/** ---- App folders (internal organization/categories) ---- */

const FOLDER_COLUMNS = `f.id, f.name, f.parent_id AS parentId, f.position AS position,
  f.created_at AS createdAt, f.updated_at AS updatedAt,
  f.cover_path AS coverPath, f.cover_modified AS coverModified, f.cover_video AS coverVideo,
  (SELECT COUNT(*) FROM songs s WHERE s.app_folder_id = f.id) AS songCount`;

export function listAppFolders(): AppFolder[] {
  return getDb()
    .prepare(`SELECT ${FOLDER_COLUMNS} FROM app_folders f ORDER BY f.position ASC, f.name ASC`)
    .all() as unknown as AppFolder[];
}

/** Direct child folders of a given folder (or roots when parentId is null). */
export function listFolderChildren(parentId: number | null): AppFolder[] {
  if (parentId === null) {
    return getDb()
      .prepare(
        `SELECT ${FOLDER_COLUMNS} FROM app_folders f WHERE f.parent_id IS NULL
         ORDER BY f.position ASC, f.name ASC`,
      )
      .all() as unknown as AppFolder[];
  }
  return getDb()
    .prepare(
      `SELECT ${FOLDER_COLUMNS} FROM app_folders f WHERE f.parent_id = ?
       ORDER BY f.position ASC, f.name ASC`,
    )
    .all(parentId) as unknown as AppFolder[];
}

/**
 * Up to `limit` sample songs per folder, in ONE query — the folder grid's
 * 2×2 collage thumbnails. Replaces one HTTP request per folder (which was
 * also one SQL round trip each) with a single window-function scan.
 * Order matches the folder views (manual: sort_order, title, id).
 */
export function getFolderSamples(folderIds: number[], limit = 4): Map<number, Song[]> {
  const out = new Map<number, Song[]>();
  const ids = [...new Set(folderIds)].filter((n) => Number.isInteger(n) && n >= 1).slice(0, 300);
  if (ids.length === 0) return out;
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT ${SONG_COLUMNS},
                ROW_NUMBER() OVER (
                  PARTITION BY app_folder_id
                  ORDER BY sort_order ASC, display_title ASC, id ASC
                ) AS rn
         FROM songs WHERE app_folder_id IN (${placeholders})
       ) WHERE rn <= ?`,
    )
    .all(...ids, limit) as unknown as Song[];
  for (const song of rows) {
    const bucket = out.get(song.appFolderId!);
    if (bucket) bucket.push(song);
    else out.set(song.appFolderId!, [song]);
  }
  return out;
}

/** Build the full nested folder hierarchy with direct + descendant counts.
 *  Counts are fetched in a single GROUP BY query to avoid an N+1 pattern. */
export function getFolderTree(): FolderNode[] {
  const all = listAppFolders();
  // One query: direct song count per folder. Avoids N+1 COUNT queries.
  const countRows = getDb()
    .prepare(
      "SELECT app_folder_id AS id, COUNT(*) AS n FROM songs WHERE app_folder_id IS NOT NULL GROUP BY app_folder_id",
    )
    .all() as Array<{ id: number; n: number }>;
  const directCount = new Map<number, number>();
  for (const r of countRows) directCount.set(r.id, r.n);

  const byId = new Map<number, FolderNode>();
  for (const f of all) {
    byId.set(f.id, {
      ...f,
      children: [],
      totalSongCount: directCount.get(f.id) ?? 0,
    });
  }
  const roots: FolderNode[] = [];
  for (const node of byId.values()) {
    if (node.parentId === null) {
      roots.push(node);
    } else {
      const parent = byId.get(node.parentId);
      // Guard against cyclic parent_id chains (e.g., tampered backup DB):
      // walk ancestors first and detach to root if a cycle reaches node.id.
      let cyclic = false;
      const seen = new Set<number>([node.id]);
      let cur = parent;
      while (cur) {
        if (seen.has(cur.id)) {
          cyclic = true;
          break;
        }
        seen.add(cur.id);
        cur = cur.parentId !== null ? byId.get(cur.parentId) : undefined;
      }
      if (parent && !cyclic) parent.children.push(node);
      else roots.push(node);
    }
  }
  // Compute total (direct + descendants) bottom-up.
  const computeTotal = (node: FolderNode, visited = new Set<number>()): number => {
    if (visited.has(node.id)) return 0;
    visited.add(node.id);
    let total = directCount.get(node.id) ?? 0;
    for (const child of node.children) total += computeTotal(child, visited);
    node.totalSongCount = total;
    return total;
  };
  const sortChildren = (node: FolderNode, visited = new Set<number>()) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    node.children.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    node.children.forEach((c) => sortChildren(c, visited));
  };
  roots.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  for (const r of roots) {
    computeTotal(r);
    sortChildren(r);
  }
  return roots;
}

/** Ancestor chain of a folder from root down to the folder (for breadcrumbs). */
export function getFolderPath(id: number): AppFolder[] {
  const chain: AppFolder[] = [];
  const all = new Map(listAppFolders().map((f) => [f.id, f]));
  let cur = all.get(id);
  // A cyclic parent_id chain (creatable only via a tampered backup DB — the
  // swap's probe doesn't check it) would spin forever inside this synchronous
  // loop and hang the whole server. Stop at the first repeat.
  const seen = new Set<number>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId !== null ? all.get(cur.parentId) : undefined;
  }
  return chain;
}

/**
 * Persist a manual folder order (up/down buttons on the cards). `ids` are
 * sibling ids in display order; each gets position 0..n-1. Siblings that were
 * NOT part of the list keep their relative order but shift past the new range,
 * mirroring reorderSongs.
 */
export function reorderAppFolders(ids: number[]): void {
  if (ids.length === 0) return;
  const db = getDb();
  const now = Date.now();

  // Same scope rule as reorderSongs: positions are per-parent, so the list
  // must be one parent's children (and every id must exist) or the shift
  // below would corrupt two sibling groups at once.
  const ordered = [...new Set(ids)];
  const checkPh = ordered.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id, parent_id AS p FROM app_folders WHERE id IN (${checkPh})`)
    .all(...ordered) as Array<{ id: number; p: number | null }>;
  if (rows.length !== ordered.length) {
    throw badRequest("The reorder list contains folder ids that do not exist.");
  }
  const parentKeys = new Set(rows.map((r) => r.p));
  if (parentKeys.size > 1) {
    throw badRequest("All folders in a reorder must share the same parent.");
  }

  db.exec("BEGIN");
  try {
    const stmt = db.prepare("UPDATE app_folders SET position = ?, updated_at = ? WHERE id = ?");
    ordered.forEach((id, index) => {
      stmt.run(index, now, id);
    });

    const parents = db
      .prepare(`SELECT DISTINCT parent_id AS p FROM app_folders WHERE id IN (${checkPh})`)
      .all(...ordered) as Array<{ p: number | null }>;
    const shift = db.prepare(
      `UPDATE app_folders SET position = position + ?, updated_at = ?
       WHERE id NOT IN (${checkPh}) AND parent_id IS ?`,
    );
    for (const { p } of parents) {
      // `IS ?` is null-safe, so one statement covers both roots and children.
      shift.run(ordered.length, now, ...ordered, p);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Next available position among a folder's children (append to end). */
function nextChildPosition(parentId: number | null): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(position), -1) AS m FROM app_folders
       WHERE ${parentId === null ? "parent_id IS NULL" : "parent_id = ?"}`,
    )
    .get(...(parentId === null ? [] : [parentId])) as { m: number };
  return row.m + 1;
}

export function getAppFolder(id: number): AppFolder | undefined {
  return getDb()
    .prepare(`SELECT ${FOLDER_COLUMNS} FROM app_folders f WHERE f.id = ?`)
    .get(id) as unknown as AppFolder | undefined;
}

export function createAppFolder(name: string, parentId: number | null = null): AppFolder {
  const res = getDb()
    .prepare(
      "INSERT INTO app_folders (name, parent_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(name, parentId, nextChildPosition(parentId), Date.now(), Date.now());
  return getAppFolder(Number(res.lastInsertRowid))!;
}

export function renameAppFolder(id: number, name: string): void {
  getDb()
    .prepare("UPDATE app_folders SET name = ?, updated_at = ? WHERE id = ?")
    .run(name, Date.now(), id);
}

export function deleteAppFolder(id: number): void {
  const folder = getAppFolder(id);
  if (!folder) return;
  // The DELETE cascades to child folders (FK ON DELETE CASCADE) and their
  // songs fall back to NULL — but nothing removes the *files* of descendant
  // covers. Collect this folder + every descendant first, then unlink them.
  const all = getDb()
    .prepare("SELECT id, parent_id AS parentId, cover_path AS coverPath FROM app_folders")
    .all() as Array<{ id: number; parentId: number | null; coverPath: string | null }>;
  const doomed = new Set<number>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of all) {
      if (!doomed.has(f.id) && f.parentId !== null && doomed.has(f.parentId)) {
        doomed.add(f.id);
        grew = true;
      }
    }
  }
  for (const f of all) {
    if (doomed.has(f.id)) deleteCoverForFolder(f);
  }
  // Songs in it are set to NULL (unorganized) via the FK rule.
  getDb().prepare("DELETE FROM app_folders WHERE id = ?").run(id);
}

export function moveSongToFolder(songId: number, appFolderId: number | null): Song {
  return updateSong(songId, { appFolderId });
}

/**
 * Persist a manual drag-and-drop order. `ids` is the ordered list of song ids
 * (within a folder); we assign sort_order by position. Songs NOT listed keep
 * their relative order but are shifted past the new range — otherwise their
 * old 0..k values would collide with the new 0..n-1 and interleave with the
 * order the user just dragged into place.
 */
/** Well below SQLite's variable cap (32766) and far above any real library. */
const MAX_REORDER_IDS = 20_000;

export function reorderSongs(ids: number[]): void {
  if (ids.length === 0) return;
  if (ids.length > MAX_REORDER_IDS) {
    // The route had no bound, so a large body produced "too many SQL
    // variables" as a 500 instead of a client error.
    throw badRequest(`Too many songs in one reorder (max ${MAX_REORDER_IDS}).`);
  }
  const db = getDb();
  const now = Date.now();

  // Scope check: positions are assigned by index within ONE folder, so ids
  // spanning two folders (or containing unknown ones) would interleave both
  // siblings' orders. The UI only ever sends a single folder's list; this
  // makes the API enforce what the UI implies.
  const ordered = [...new Set(ids)];
  const checkPh = ordered.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id, app_folder_id AS f FROM songs WHERE id IN (${checkPh})`)
    .all(...ordered) as Array<{ id: number; f: number | null }>;
  if (rows.length !== ordered.length) {
    throw badRequest("The reorder list contains song ids that do not exist.");
  }
  const parents = new Set(rows.map((r) => r.f));
  if (parents.size > 1) {
    throw badRequest("All songs in a reorder must belong to the same folder.");
  }

  db.exec("BEGIN");
  try {
    const stmt = db.prepare("UPDATE songs SET sort_order = ?, updated_at = ? WHERE id = ?");
    ordered.forEach((id, index) => {
      stmt.run(index, now, id);
    });

    // Shift the unlisted songs of every folder the reorder touched (one query
    // per folder — a reorder always comes from a single folder view in practice).
    // The unorganized bucket (app_folder_id IS NULL) is a scope too: filtering it
    // out used to skip the shift for NULL-folder reorders, so stale positions
    // interleaved with the freshly assigned ones.
    const folders = db
      .prepare(`SELECT DISTINCT app_folder_id AS f FROM songs WHERE id IN (${checkPh})`)
      .all(...ordered) as Array<{ f: number | null }>;
    const shift = db.prepare(
      `UPDATE songs SET sort_order = sort_order + ?, updated_at = ?
       WHERE app_folder_id IS ? AND id NOT IN (${checkPh})`,
    );
    for (const { f } of folders) {
      // `IS ?` matches NULL as well as a concrete id — one statement covers both.
      shift.run(ordered.length, now, f, ...ordered);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
