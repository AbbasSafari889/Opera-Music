import type { Song } from "./types";

/** Custom MIME type used to identify a dragged song across drop targets. */
export const SONG_MIME = "application/x-opera-song";

/** Begin dragging a song; writes its id to the data transfer. */
export function startSongDrag(e: React.DragEvent, song: Song): void {
  const id = String(song.id);
  e.dataTransfer.setData(SONG_MIME, id);
  e.dataTransfer.setData("text/plain", id);
  e.dataTransfer.effectAllowed = "copyMove";
  e.dataTransfer.setDragImage(e.currentTarget as HTMLElement, 20, 20);
}

/**
 * Is THIS drag a song row being dragged? Safe to ask during
 * `dragover`/`dragenter`: `dataTransfer.types` is readable even while the data
 * store is in protected mode, unlike getData() (which returns "" there and made
 * the old guard dead — drop targets never called preventDefault, so folders
 * simply refused every drop).
 */
export function isSongDrag(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes(SONG_MIME);
}

/**
 * Read the dragged song id from a data transfer (or null).
 *
 * Only call this on `drop` — the data store is protected during
 * `dragover`/`dragenter` (use isSongDrag there). Two further traps this
 * already guards against: any numeric text dragged from elsewhere parsed into
 * an id, and (before the fix) Number("") === 0 turning "nothing readable yet"
 * into a bogus id 0.
 */
export function readSongId(e: React.DragEvent): number | null {
  const raw =
    e.dataTransfer.getData(SONG_MIME) || e.dataTransfer.getData("text/plain");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}
