/**
 * Shared type definitions for the Opera Music server.
 * These mirror the SQLite schema so services and routes stay typed end-to-end.
 */

/** A source music folder the user asked us to scan. */
export interface MusicFolder {
  id: number;
  name: string;
  path: string;
  createdAt: number;
}

/** An internal app folder / category used to organize songs inside the app. */
export interface AppFolder {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: number;
  updatedAt: number;
  /** Aggregated count of songs currently assigned to this folder. */
  songCount: number;
  /** Relative cover path under the data/covers dir (nullable = use collage/default). */
  coverPath: string | null;
  /** Whether the folder cover was user-set (vs none/auto). */
  coverModified: number;
  /** Whether the folder cover is an animated MP4 video (SQLite 0/1). */
  coverVideo: number;
  /** Manual ordering position within its parent. */
  position: number;
}

/** A folder node in the hierarchy tree. */
export interface FolderNode extends AppFolder {
  /** Direct child folders, recursively. */
  children: FolderNode[];
  /** Total songs in this folder and all descendants. */
  totalSongCount: number;
}

/** A single track in the library. */
export interface Song {
  id: number;
  /** Absolute path of the audio file on disk. */
  filePath: string;
  /** Basename of the file. */
  fileName: string;
  /** Source music folder id (which scanned folder it came from). */
  folderId: number | null;
  /** Display title shown in the UI (may differ from file name). */
  displayTitle: string;
  /** Override title set by the user at the app level (nullable). */
  titleOverride: string | null;
  artist: string;
  album: string;
  track: number | null;
  duration: number | null;
  mime: string | null;
  sizeBytes: number;
  favorite: number;
  /** Internal app folder id the song is moved into (nullable = unorganized). */
  appFolderId: number | null;
  /** Relative cover path under the data/covers dir (nullable = no cover). */
  coverPath: string | null;
  /** Whether the cover was user-set (vs embedded or auto-extracted). */
  coverModified: number;
  /** Whether the cover is an animated MP4 video (live cover) — SQLite 0/1. */
  coverVideo: number;
  /** Manual sort order within a folder (for drag-and-drop reordering). */
  sortOrder: number;
  /** How many times this song has been played (0 = never). */
  playCount: number;
  /** Last time this song started playing (0 = never). */
  lastPlayedAt: number;
  createdAt: number;
  updatedAt: number;
}

/** Remappable keyboard shortcut actions. */
export type ShortcutAction =
  | "togglePlay"
  | "next"
  | "prev"
  | "seekBack"
  | "seekFwd"
  | "search";

/** Settings record. Values are JSON-encoded strings. */
export interface Settings {
  volume: number;
  repeatMode: "off" | "all" | "one";
  shuffle: number;
  gamingMode: number;
  scanDir: string;
  /** Keyboard shortcut overrides (action -> combo like "Ctrl+ArrowRight"). */
  shortcuts: Partial<Record<ShortcutAction, string>>;
}

/** Payload returned by a library scan. */
export interface ScanResult {
  added: number;
  updated: number;
  unchanged: number;
  /** Files skipped because an identical file is already in the library. */
  duplicates: number;
  failed: number;
  totalSongs: number;
  elapsedMs: number;
}

export type RepeatMode = Settings["repeatMode"];
