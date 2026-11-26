import fs from "node:fs";
import path from "node:path";
import { parseFile } from "music-metadata";

export interface ParsedMetadata {
  title: string;
  artist: string;
  album: string;
  track: number | null;
  duration: number | null;
  mime: string | null;
  /** Embedded cover art as raw image bytes (JPEG/PNG). */
  cover: Buffer | null;
  /** MIME type of the embedded cover, if any. */
  coverMime: string | null;
}

/**
 * Read audio tags from a file using music-metadata (pure JS, no native deps).
 * Never throws on missing tags; returns sensible defaults so a file with no
 * metadata still becomes a usable library entry.
 */
export async function readMetadata(filePath: string): Promise<ParsedMetadata> {
  let meta;
  try {
    meta = await parseFile(filePath, { duration: true });
  } catch {
    // Unparseable container — fall back to the file name.
    return {
      title: "",
      artist: "",
      album: "",
      track: null,
      duration: null,
      mime: null,
      cover: null,
      coverMime: null,
    };
  }

  const common = meta.common ?? {};
  const format = meta.format ?? {};
  const picture = Array.isArray(common.picture) ? common.picture[0] : undefined;

  return {
    title: common.title ?? "",
    artist: (common.artist ?? "") as string,
    album: (common.album ?? "") as string,
    track: common.track?.no ?? null,
    duration: typeof format.duration === "number" ? format.duration : null,
    mime: mimeFromExt(filePath),
    cover: picture ? Buffer.from(picture.data) : null,
    coverMime: picture?.format ?? null,
  };
}

/**
 * Detect a file extension for a cover, given the upload's content type.
 * Images map to their usual extension; MP4 video is kept for animated/live covers.
 * Unsupported image types keep a truthful extension instead of being renamed
 * to .jpg — bytes served as image/jpeg that the browser cannot decode used to
 * freeze a permanently broken cover (cover_checked = 1, never retried). The
 * UI falls back to its placeholder for those, which is the honest outcome.
 */
export function coverExtForMime(mime: string | null): string {
  if (!mime) return "jpg";
  const m = mime.toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("mp4") || m.includes("video")) return "mp4";
  if (m.includes("tiff")) return "tiff";
  if (m.includes("bmp")) return "bmp";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  return "jpg";
}

const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
  ".wma": "audio/x-ms-wma",
};

function mimeFromExt(filePath: string): string | null {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? null;
}

/**
 * Content type for an audio file on disk. Single source of truth — routes used
 * to carry their own copy of this exact table.
 */
export function contentTypeFor(filePath: string): string {
  return mimeFromExt(filePath) ?? "application/octet-stream";
}

export function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * Last-modification time (ms since epoch), or 0 when unreadable. Stored on the
 * song row so the scanner's cheap "unchanged" pass can catch an in-place edit
 * that happens to keep the file's size.
 */
export function fileMtime(filePath: string): number {
  try {
    return Math.round(fs.statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}
