import { Router, type Request, type Response } from "express";
import { handle, streamFile } from "./helpers.js";
import { contentTypeFor } from "../services/metadataService.js";
import { DownloadError, discardJob, finalizeDownload, stagedFile } from "../services/downloadService.js";
import {
  cancelJob,
  engineStatus,
  EngineUnavailableError,
  getJob,
  resolveUrl,
  retryTrack,
  startJob,
  UnstreamHttpError,
} from "../services/unstreamService.js";

export const downloadRouter = Router();

/** Engine job ids are 12 hex chars; be liberal but still single-segment. */
const JOB_RE = /^[A-Za-z0-9_-]{4,64}$/;
/** Track ids are YouTube video ids, Deezer/iTunes numbers, Spotify base62. */
const TRACK_RE = /^[A-Za-z0-9_-]{1,128}$/;
const URL_RE = /^https?:\/\/\S{4,2000}$/i;
const ALLOWED_SOURCE_HOSTS = [
  "youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "soundcloud.com",
];

function isAllowedSourceUrl(raw: string): boolean {
  if (!URL_RE.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_SOURCE_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/**
 * Map our error classes onto HTTP responses. Returns true when handled;
 * anything else is rethrown for handle()'s generic 500.
 */
function forward(res: Response, err: unknown): boolean {
  if (err instanceof EngineUnavailableError) {
    res.status(503).json({ error: err.message });
    return true;
  }
  if (err instanceof UnstreamHttpError) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  if (err instanceof DownloadError) {
    res.status(400).json({ error: err.message });
    return true;
  }
  return false;
}

function badId(res: Response, v: unknown, re: RegExp): boolean {
  if (typeof v !== "string" || !re.test(v)) {
    res.status(400).json({ error: "Invalid id" });
    return true;
  }
  return false;
}

// GET /api/download/engine — sidecar status for the Downloads page banner.
downloadRouter.get(
  "/engine",
  handle(async (_req, res) => {
    res.json(await engineStatus());
  }),
);

// POST /api/download/resolve  { url, find? } → collection (metadata, plus a
// located audio page per track when find=true; failures carry track.find_error)
downloadRouter.post(
  "/resolve",
  handle(async (req, res) => {
    const url = req.body?.url;
    if (typeof url !== "string" || !URL_RE.test(url.trim())) {
      return res.status(400).json({ error: "A valid http(s) link is required" });
    }
    try {
      res.json(await resolveUrl(url.trim(), req.body?.find === true));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// POST /api/download/start  { url, trackIds, sources? } → { jobId } — fetch the
// audio. `sources` (trackId → url) are the finder's results: those tracks
// skip their own search entirely.
downloadRouter.post(
  "/start",
  handle(async (req, res) => {
    const url = req.body?.url;
    const trackIds = req.body?.trackIds;
    const sources = req.body?.sources;
    if (typeof url !== "string" || !URL_RE.test(url.trim())) {
      return res.status(400).json({ error: "A valid http(s) link is required" });
    }
    if (
      !Array.isArray(trackIds) ||
      trackIds.length === 0 ||
      // 2000, not 500: real playlists run to 700+ tracks (the engine takes 0
      // = unlimited; this is only a sanity bound on the request itself).
      trackIds.length > 2000 ||
      trackIds.some((t) => typeof t !== "string" || !TRACK_RE.test(t))
    ) {
      return res.status(400).json({
        error: "trackIds must be an array of id strings (max 2000)",
      });
    }
    if (
      sources !== undefined &&
      (typeof sources !== "object" ||
        sources === null ||
        Array.isArray(sources) ||
        Object.keys(sources).length > 2000 ||
        Object.entries(sources).some(
          ([k, v]) => !TRACK_RE.test(k) || typeof v !== "string" || !isAllowedSourceUrl(v.trim()),
        ))
    ) {
      return res
        .status(400)
        .json({ error: "sources must map valid track ids to supported http(s) audio URLs" });
    }
    try {
      res.json(await startJob(url.trim(), trackIds as string[], sources as Record<string, string>));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// GET /api/download/job/:id — poll one job (per-track status/progress).
downloadRouter.get(
  "/job/:id",
  handle(async (req, res) => {
    if (badId(res, req.params.id, JOB_RE)) return;
    try {
      res.json(await getJob(req.params.id as string));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// POST /api/download/job/:id/cancel — stop a running fetch (the "pause" hit).
downloadRouter.post(
  "/job/:id/cancel",
  handle(async (req, res) => {
    if (badId(res, req.params.id, JOB_RE)) return;
    try {
      res.json(await cancelJob(req.params.id as string));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// POST /api/download/job/:id/retry/:trackId — re-queue one cancelled/failed
// track inside the same job (the "resume" half of pause).
downloadRouter.post(
  "/job/:id/retry/:trackId",
  handle(async (req, res) => {
    if (badId(res, req.params.id, JOB_RE)) return;
    if (badId(res, req.params.trackId, TRACK_RE)) return;
    try {
      res.json(await retryTrack(req.params.id as string, req.params.trackId as string));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// POST /api/download/job/:id/discard — cancel + delete the staging folder.
downloadRouter.post(
  "/job/:id/discard",
  handle(async (req, res) => {
    if (badId(res, req.params.id, JOB_RE)) return;
    try {
      await discardJob(req.params.id as string);
      res.json({ ok: true });
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// GET /api/download/preview/:jobId/:trackId — stream the fetched file so the
// page can play it before anything is added to the library (Range-seekable).
downloadRouter.get(
  "/preview/:jobId/:trackId",
  handle(async (req, res) => {
    if (badId(res, req.params.jobId, JOB_RE)) return;
    if (badId(res, req.params.trackId, TRACK_RE)) return;
    try {
      const file = await stagedFile(req.params.jobId as string, req.params.trackId as string);
      streamFile(req as Request, res, file, contentTypeFor(file));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);

// POST /api/download/finalize  { jobId, trackId, title, artist, folderId? }
// Move the fetched file into the library, apply the edited metadata, and file
// it under the given app folder (collections) or the default Downloads folder.
downloadRouter.post(
  "/finalize",
  handle(async (req, res) => {
    const { jobId, trackId, title, artist, folderId } = req.body ?? {};
    if (typeof jobId !== "string" || !JOB_RE.test(jobId)) {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (typeof trackId !== "string" || !TRACK_RE.test(trackId)) {
      return res.status(400).json({ error: "Invalid id" });
    }
    const t = typeof title === "string" ? title.trim().slice(0, 300) : "";
    const a = typeof artist === "string" ? artist.trim().slice(0, 300) : "";
    if (!t) return res.status(400).json({ error: "A title is required" });
    if (!a) return res.status(400).json({ error: "An artist is required" });
    let fid: number | undefined;
    if (folderId !== undefined && folderId !== null) {
      if (!Number.isInteger(folderId) || (folderId as number) < 1) {
        return res.status(400).json({ error: "Invalid folder" });
      }
      fid = folderId as number;
    }
    try {
      res.json(await finalizeDownload(jobId, trackId, t, a, fid));
    } catch (err) {
      if (forward(res, err)) return;
      throw err;
    }
  }),
);
