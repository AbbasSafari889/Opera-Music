/**
 * Live-update bus: one EventTarget for "something the other views show changed".
 * Producers: the api client (single choke point — every mutation notifies).
 * Consumers: pages/hooks re-fetch, CoverArt re-renders with a fresh cache key.
 *
 * Cover revisions are tracked PER URL, not globally. A single upload used to
 * bump one counter shared by every CoverArt, so changing one cover appended a
 * new `?v=` to all ~400 thumbnails on screen and forced a refetch of each.
 * Every new URL also gets the boot timestamp so a fresh boot always bypasses
 * whatever the HTTP cache holds from a previous session.
 */

const bus = new EventTarget();

export type LiveKind = "songs" | "folders" | "covers" | "favorites" | "history";

export interface CoverChange {
  kind: "song" | "folder";
  id: number;
}

export interface SongsChange {
  coversMayHaveChanged?: boolean;
}

/** Carries the toggled song so listeners (the queue) can patch in place. */
export interface FavoriteChange {
  song: import("./types").Song;
}

export function notify(kind: LiveKind, detail?: CoverChange | FavoriteChange | SongsChange): void {
  bus.dispatchEvent(new CustomEvent(kind, { detail }));
}

function subscribe<T>(kind: LiveKind, fn: (detail: T) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<T>).detail);
  bus.addEventListener(kind, handler);
  return () => bus.removeEventListener(kind, handler);
}

export const onSongs = (fn: (d?: SongsChange) => void) => subscribe("songs", fn);
export const onFolders = (fn: () => void) => subscribe("folders", fn);
export const onCovers = (fn: (d: CoverChange | undefined) => void) => subscribe("covers", fn);
/** A favorite was toggled anywhere — carries the updated song when known. */
export const onFavorites = (fn: (d?: FavoriteChange) => void) => subscribe("favorites", fn);
/** Play history changed (a track started playing) — Home's history rows repaint. */
export const onHistory = (fn: () => void) => subscribe("history", fn);

/** Boot timestamp — the base cache-buster for every cover URL. */
const BOOT = Date.now();

/** Per-URL revision counter. Only the cover that actually changed moves. */
const coverRevs = new Map<string, number>();

/** Invalidate one cover (pass its bare URL, without any query string). */
export function bumpCoverVersion(url?: string): void {
  if (!url) return;
  coverRevs.set(url, (coverRevs.get(url) ?? BOOT) + 1);
}

/** Current cache key for a cover URL. Stable while nothing changed. */
export function coverVersion(url?: string): number {
  if (!url) return BOOT;
  return coverRevs.get(url) ?? BOOT;
}
