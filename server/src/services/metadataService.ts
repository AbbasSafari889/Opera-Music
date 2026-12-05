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
  if (m.includes("mp4")) return "mp4";
  if (m.includes("tiff")) return "tiff";
  if (m.includes("bmp")) return "bmp";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  return "jpg";
}

const ALLOWED_COVER_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
]);

/**
 * Validate an uploaded cover's Content-Type and magic bytes.
 * Returns the canonical extension and video flag, or null if unsupported.
 */
export function validateCoverUpload(
  bytes: Buffer,
  contentType: string,
): { ext: string; video: boolean } | null {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime && mime !== "application/octet-stream" && !ALLOWED_COVER_MIMES.has(mime)) {
    return null;
  }
  // Sniff magic bytes (PNG, JPEG, GIF, WebP, MP4).
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: "png", video: false };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", video: false };
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      bytes.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return { ext: "gif", video: false };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", video: false };
  }
  if (
    (bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp") ||
    (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "ftyp")
  ) {
    return { ext: "mp4", video: true };
  }
  return null;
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
