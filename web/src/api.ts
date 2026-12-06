import type {
  AppFolder,
  BackupProgress,
  DlCollection,
  DlJob,
  FolderNode,
  RestoreSummary,
  Settings,
  Song,
} from "./types";
import { coverUrl, folderCoverUrl } from "./types";
import { bumpCoverVersion, notify } from "./live";

/**
 * Thin typed client for the local Opera Music REST API.
 * Every request goes to the same origin (Vite proxies /api to Express in dev).
 */

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
  return body;
}

function json(method: string, data?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  };
}

export interface SongsQuery {
  search?: string;
  favoriteOnly?: boolean;
  appFolderId?: number | null;
  /** "played"/"plays" return only played songs ordered by play history. */
  order?: "manual" | "recent" | "played" | "plays";
  limit?: number;
  offset?: number;
  count?: boolean;
}

export const api = {
  listSongs: (q: SongsQuery = {}) => {
    const p = new URLSearchParams();
    if (q.search) p.set("search", q.search);
    if (q.favoriteOnly) p.set("favoriteOnly", "1");
    if (q.appFolderId !== undefined) {
      // null means the "unorganized" filter (app_folder_id IS NULL).
      p.set("appFolderId", q.appFolderId === null ? "null" : String(q.appFolderId));
    }
    if (q.order) p.set("order", q.order);
    if (q.limit !== undefined) p.set("limit", String(q.limit));
    if (q.offset !== undefined && q.offset > 0) p.set("offset", String(q.offset));
    if (q.count) p.set("count", "1");
    const qs = p.toString();
    return request<{ songs: Song[]; total?: number }>(`/api/songs${qs ? `?${qs}` : ""}`);
  },

  /** Persist a manual drag-and-drop song order (list of ids by position). */
  reorderSongs: async (ids: number[]) => {
    const r = await request<{ ok: boolean }>(`/api/songs/reorder`, json("POST", { ids }));
    notify("songs");
    return r;
  },

  getSong: (id: number) => request<{ song: Song }>(`/api/songs/${id}`),

  /** Fetch specific songs in the requested id order (session restore). */
  getSongsByIds: (ids: number[]) =>
    request<{ songs: Song[] }>(`/api/songs/by-ids`, json("POST", { ids })),

  /** Record that a track started playing (drives Recently/Top played). */
  recordPlay: async (id: number) => {
    const r = await request<{ playCount: number; lastPlayedAt: number }>(
      `/api/songs/${id}/play`,
      { method: "POST" },
    );
    // Only Home's history rows depend on this — don't refetch whole lists.
    notify("history");
    return r;
  },


  updateSong: async (
    id: number,
    patch: Partial<Pick<Song, "displayTitle" | "artist" | "album">> & {
      favorite?: boolean;
      appFolderId?: number | null;
    },
  ) => {
    const r = await request<{ song: Song }>(`/api/songs/${id}`, json("PATCH", patch));
    // Titles/artists/folder moves must show up in every open view immediately.
    notify("songs");
    if ("appFolderId" in patch) notify("folders");
    return r;
  },

  deleteSong: async (id: number) => {
    await request<void>(`/api/songs/${id}`, { method: "DELETE" });
    notify("songs");
    notify("folders");
  },

  toggleFavorite: async (id: number) => {
    const r = await request<{ song: Song }>(`/api/favorites/${id}/toggle`, { method: "POST" });
    // Carry the updated song: AppContext patches the queue from this detail,
    // so the Now-Playing panel and player bar stay in step with lists/context
    // menus that toggle a favorite without touching the queue themselves.
    notify("favorites", { song: r.song });
    return r;
  },

  listAppFolders: () => request<{ folders: AppFolder[] }>(`/api/folders`),

  /** Full nested folder hierarchy. */
  getFolderTree: () => request<{ tree: FolderNode[] }>(`/api/folders/tree`),

  /** Up to 4 collage sample songs per folder, in one round trip. */
  getFolderCollages: (ids: number[]) =>
    request<{ collages: Record<string, Song[]> }>(
      `/api/folders/collages?ids=${ids.map((n) => Math.floor(n)).join(",")}`,
    ).then((r) => r.collages as Record<number, Song[]>),

  /** Direct child folders of a folder (null = roots). */
  listFolderChildren: (parentId: number | null) => {
    if (parentId === null) return request<{ folders: AppFolder[] }>(`/api/folders/roots`);
    return request<{ folders: AppFolder[] }>(`/api/folders/${parentId}/children`);
  },

  /** Ancestor breadcrumb chain for a folder. */
  getFolderPath: (id: number) =>
    request<{ path: AppFolder[] }>(`/api/folders/${id}/path`),

  /** Paginated songs within a folder. */
  listFolderSongs: (id: number, q: { limit?: number; offset?: number } = {}) => {
    const p = new URLSearchParams();
    if (q.limit) p.set("limit", String(q.limit));
    if (q.offset) p.set("offset", String(q.offset));
    const qs = p.toString();
    return request<{ songs: Song[]; total: number }>(`/api/folders/${id}/songs${qs ? `?${qs}` : ""}`);
  },

  createAppFolder: async (name: string, parentId: number | null = null) => {
    const r = await request<{ folder: AppFolder }>(`/api/folders`, json("POST", { name, parentId }));
    notify("folders");
    return r;
  },

  /** Persist manual folder ordering (sibling ids in display order). */
  reorderAppFolders: async (ids: number[]) => {
    const r = await request<{ ok: boolean }>(`/api/folders/reorder`, json("POST", { ids }));
    notify("folders");
    return r;
  },

  renameAppFolder: async (id: number, name: string) => {
    const r = await request<{ ok: boolean }>(`/api/folders/${id}`, json("PATCH", { name }));
    notify("folders");
    return r;
  },

  deleteAppFolder: async (id: number) => {
    await request<void>(`/api/folders/${id}`, { method: "DELETE" });
    notify("folders");
    notify("songs");
  },

  moveSong: async (songId: number, appFolderId: number | null) => {
    const r = await request<{ song: Song }>(
      `/api/folders/move`,
      json("POST", { songId, appFolderId }),
    );
    notify("folders");
    notify("songs");
    return r;
  },

  getScanFolders: () =>
    request<{ folders: Array<{ id: number; name: string; path: string }> }>(`/api/scan/folders`),

  removeScanFolder: async (id: number) => {
    await request<void>(`/api/scan/folders/${id}`, { method: "DELETE" });
    notify("folders");
  },

  scan: async (path: string) => {
    const r = await request<{
      added: number;
      updated: number;
      unchanged: number;
      duplicates: number;
      failed: number;
      totalSongs: number;
      elapsedMs: number;
    }>(`/api/scan`, json("POST", { path }));
    // A scan can add songs and counts anywhere — refresh every view.
    notify("songs", { coversMayHaveChanged: true });
    notify("folders");
    return r;
  },

  scanStatus: () => request<{ scanning: boolean }>(`/api/scan/status`),

  /** Import a mixed drop of directories and loose audio files (drag & drop). */
  importPaths: async (paths: string[]) => {
    const r = await request<{
      added: number;
      updated: number;
      unchanged: number;
      duplicates: number;
      failed: number;
      totalSongs: number;
      elapsedMs: number;
    }>(`/api/scan/paths`, json("POST", { paths }));
    notify("songs", { coversMayHaveChanged: true });
    notify("folders");
    return r;
  },


  // ---- Downloads (YouTube links → the unstream engine → the library) ----

  /** Sidecar status: `error` is set only when a spawn attempt failed. */
  dlEngine: () =>
    request<{ running: boolean; started: boolean; url: string; dir: string; error: string }>(
      `/api/download/engine`,
    ),

  /** URL → title / channel / cover / track list, before anything downloads.
   *  `find` (on by default) also locates each track's audio page in the same
   *  call: successes carry source_url, failures carry find_error. */
  dlResolve: (url: string, find = true) =>
    request<DlCollection>(`/api/download/resolve`, json("POST", find ? { url, find } : { url })),

  /** Start fetching audio for the given tracks. `sources` (trackId → url) are
   *  the find phase's results — those tracks skip their own search. */
  dlStart: (url: string, trackIds: string[], sources?: Record<string, string>) =>
    request<{ jobId: string }>(
      `/api/download/start`,
      json("POST", sources && Object.keys(sources).length > 0 ? { url, trackIds, sources } : { url, trackIds }),
    ),

  dlJob: (jobId: string) => request<DlJob>(`/api/download/job/${jobId}`),

  dlCancel: (jobId: string) =>
    request<DlJob>(`/api/download/job/${jobId}/cancel`, json("POST")),

  /** Re-queue one cancelled/failed track in the same job (pause → resume). */
  dlRetry: (jobId: string, trackId: string) =>
    request<DlJob>(`/api/download/job/${jobId}/retry/${trackId}`, json("POST")),

  /** Cancel the job and wipe its staging folder (abandoned downloads). */
  dlDiscard: (jobId: string) =>
    request<{ ok: boolean }>(`/api/download/job/${jobId}/discard`, json("POST")),

  /** Move the fetched file into the library with the edited title/artist. */
  dlFinalize: async (
    jobId: string,
    trackId: string,
    title: string,
    artist: string,
    folderId?: number,
  ) => {
    const r = await request<{ songId?: number; duplicate?: boolean; folderId?: number }>(
      `/api/download/finalize`,
      json("POST", { jobId, trackId, title, artist, folderId }),
    );
    // The server imported the file outside this client — tell the views here.
    if (r.songId) {
      notify("songs", { coversMayHaveChanged: true });
      notify("folders");
    }
    return r;
  },

  /** Full library backup as a zip — streamed by the server, downloaded
   *  through a plain link so multi-GB archives never enter JS memory. */
  exportBackupUrl: "/api/settings/export",

  /** The same export, scoped to the given app folders (their songs, covers and
   *  structure only — everything else is left out of the zip). */
  exportBackupFoldersUrl: (ids: number[]) =>
    `/api/settings/export?folders=${ids.map((n) => Math.floor(n)).join(",")}`,

  /** Polled while an export runs: percent / elapsed / ETA, and the finished
   *  state afterwards (bytes, duration, cancelled/error). */
  backupStatus: () => request<BackupProgress>(`/api/settings/export/status`),

  /** Restore a backup zip. The server swaps the database (keeping a
   *  .before-restore copy) and remaps file paths; the caller reloads. */
  restoreBackup: async (file: Blob): Promise<RestoreSummary> => {
    const res = await fetch(`/api/settings/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: file,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body?.error ?? `Restore failed (${res.status})`);
    }
    // A 200 with an empty/non-JSON body must not surface a succeeded restore
    // as a thrown SyntaxError.
    return (await res.json().catch(() => ({}))) as RestoreSummary;
  },

  getSettings: () => request<{ settings: Settings }>(`/api/settings`),

  updateSettings: (patch: Partial<Settings>) =>
    request<{ settings: Settings }>(`/api/settings`, json("PATCH", patch)),

  trimMemory: () => request<{ ok: boolean }>(`/api/settings/trim`, { method: "POST" }),

  /** Upload raw cover bytes (image or MP4 video) for a song. */
  uploadCover: async (id: number, blob: Blob, mime: string) => {
    const res = await fetch(`/api/covers/${id}`, {
      method: "PUT",
      headers: { "Content-Type": mime },
      body: blob,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? "Cover upload failed");
    }
    // Fresh cache key for THIS cover only + notify: every CoverArt showing it
    // re-renders the new image, while unrelated thumbnails keep their URL.
    bumpCoverVersion(coverUrl(id));
    notify("covers", { kind: "song", id });
    return (await res.json().catch(() => ({}))) as { coverPath: string; coverVideo: boolean };
  },

  /** Upload raw cover bytes (image or MP4 video) for a folder. */
  uploadFolderCover: async (id: number, blob: Blob, mime: string) => {
    const res = await fetch(`/api/folders/${id}/cover`, {
      method: "PUT",
      headers: { "Content-Type": mime },
      body: blob,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? "Folder cover upload failed");
    }
    bumpCoverVersion(folderCoverUrl(id));
    notify("covers", { kind: "folder", id });
    return (await res.json().catch(() => ({}))) as { coverPath: string; coverVideo: boolean };
  },
};
