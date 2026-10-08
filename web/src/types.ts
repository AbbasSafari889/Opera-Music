/** Mirrors the server's types so the UI is typed end-to-end. */

export interface Song {
  id: number;
  filePath: string;
  fileName: string;
  folderId: number | null;
  displayTitle: string;
  titleOverride: string | null;
  artist: string;
  album: string;
  track: number | null;
  duration: number | null;
  mime: string | null;
  sizeBytes: number;
  favorite: number;
  appFolderId: number | null;
  coverPath: string | null;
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

export interface AppFolder {
  id: number;
  name: string;
  parentId: number | null;
  createdAt: number;
  updatedAt: number;
  songCount: number;
  coverPath: string | null;
  coverModified: number;
  coverVideo: number;
  position: number;
}

/** A folder node in the hierarchy tree (mirrors server FolderNode). */
export interface FolderNode extends AppFolder {
  children: FolderNode[];
  totalSongCount: number;
}

export interface Settings {
  volume: number;
  repeatMode: "off" | "all" | "one";
  shuffle: number;
  scanDir: string;
  /** User overrides for keyboard shortcuts (action -> combo string). */
  shortcuts: Partial<Record<string, string>>;
}

export type RepeatMode = Settings["repeatMode"];

/** Result of POST /api/settings/restore — what came back from a backup zip. */
export interface RestoreSummary {
  songs: number;
  folders: number;
  covers: number;
  downloads: number;
  /** Absolute paths rewritten from the exporting machine's data dir to this one. */
  remapped: number;
  /** External source folders relocated under the data dir on restore. */
  external: number;
  /** Set when the database restored but some payload files could not be written. */
  note?: string;
}

/**
 * Live state of a running (or just-finished) backup export — polled from
 * GET /api/settings/export/status to draw the progress bar and the ETA, and
 * to know the moment the stream finished.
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

export type Page =
  | "home"
  | "library"
  | "folders"
  | "favorites"
  | "settings"
  | "downloads";

// ---- Download engine (unstream) — mirrors server unstreamService types ----

export interface DlTrack {
  id: string;
  title: string;
  artists: string[];
  album: string;
  duration_ms: number;
  cover_url: string | null;
  source_url: string | null;
  preview_url: string | null;
  /** Set by resolve's find phase when no audio page exists for this track —
   *  the Download page marks the row red and makes it unselectable. */
  find_error?: string | null;
}

export interface DlCollection {
  kind: string;
  name: string;
  owner: string;
  cover_url: string | null;
  tracks: DlTrack[];
}

export interface DlTrackState {
  id: string;
  /** queued | searching | downloading | tagging | retrying | done | error | cancelled */
  status: string;
  progress: number;
  error: string | null;
  error_kind: string | null;
  ext: string | null;
  path: string | null;
}

export interface DlJob {
  id: string;
  name: string;
  quality: string;
  dir: string;
  tracks: DlTrackState[];
  done: number;
  failed: number;
  cancelled: number;
  total: number;
  finished: boolean;
}

/** Stream a fetched (not-yet-imported) track for the page's preview player. */
export const previewUrl = (jobId: string, trackId: string): string =>
  `/api/download/preview/${jobId}/${trackId}`;

export const coverUrl = (songId: number): string => `/api/covers/${songId}`;
export const folderCoverUrl = (folderId: number): string => `/api/folders/${folderId}/cover`;
export const audioUrl = (songId: number): string => `/api/audio/${songId}`;

/** True if a stored cover path points at an animated MP4 video. */
export function isVideoPath(path: string | null | undefined): boolean {
  return !!path && path.toLowerCase().endsWith(".mp4");
}
