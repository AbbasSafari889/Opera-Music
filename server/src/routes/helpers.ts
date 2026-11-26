import type { Request, Response, NextFunction, RequestHandler } from "express";
import fs from "node:fs";

/**
 * Pipe a file stream to the response with error handling.
 *
 * Without this, a read failure (file deleted/locked mid-stream, permission
 * change) emits an unhandled 'error' on the stream, which becomes an
 * uncaughtException and kills the whole server — there is no
 * process-level handler for it (see index.ts).
 */
function pipeToFile(res: Response, stream: fs.ReadStream): void {
  stream.on("error", (err) => {
    console.error("[stream] read failed:", err);
    if (res.headersSent) res.destroy();
    else res.status(500).json({ error: "Could not read file" });
  });
  // Client went away — stop reading instead of draining the file to EOF.
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

/**
 * Stream a media file with HTTP Range support (used for audio and for MP4 video
 * covers, so browsers can seek/loop reliably).
 */
export function streamFile(req: Request, res: Response, filePath: string, contentType: string): void {
  // The file can vanish between the caller's existsSync and this stat (or be
  // unreadable) — answer 404 instead of letting the throw surface as a 500.
  let total: number;
  try {
    total = fs.statSync(filePath).size;
  } catch {
    throw Object.assign(new Error("File not found"), { status: 404 });
  }
  const range = req.headers.range;

  if (range) {
    // Full-match single range only: multi-range specs and unknown units are
    // ignored per RFC 7233 §3.1 (the full representation is served instead of
    // a misleading single-part 206).
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.writeHead(200, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": total,
      });
      pipeToFile(res, fs.createReadStream(filePath));
      return;
    }
    // RFC 7233: "bytes=START-END", "bytes=START-" (to end), "bytes=-N" (last N).
    let start: number;
    let end: number;
    if (m[1] === "" && m[2] === "") {
      // "bytes=-" is malformed — reject.
      res.setHeader("Content-Range", `bytes */${total}`);
      res.status(416).end();
      return;
    }
    if (m[1] === "") {
      // Suffix range: last N bytes.
      const n = parseInt(m[2], 10);
      if (!Number.isFinite(n) || n <= 0) {
        res.setHeader("Content-Range", `bytes */${total}`);
        res.status(416).end();
        return;
      }
      start = Math.max(0, total - n);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? parseInt(m[2], 10) : total - 1;
    }
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start > end ||
      start >= total ||
      start < 0
    ) {
      res.setHeader("Content-Range", `bytes */${total}`);
      res.status(416).end();
      return;
    }
    if (end >= total) end = total - 1;
    res.writeHead(206, {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${total}`,
    });
    pipeToFile(res, fs.createReadStream(filePath, { start, end }));
  } else {
    res.writeHead(200, {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": total,
    });
    pipeToFile(res, fs.createReadStream(filePath));
  }
}

/**
 * Wrap an async route handler so rejected promises become a JSON 500 instead
 * of an unhandled rejection. Express 4 does not forward async errors on its own.
 */
export function handle(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch((err) => {
      // Full detail stays in the server log. The wire gets a generic message
      // for 5xx (README §12 promises "generic JSON" errors) so an unexpected
      // filesystem/path failure never leaks internals to the LAN; explicit
      // 4xx responses built by the routes keep their own human messages.
      console.error(err);
      const status = typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
      // A response that already started (streaming backup, range audio) can
      // only be abandoned — writing status/headers here would throw
      // ERR_HTTP_HEADERS_SENT *inside this catch*, and the resulting
      // unhandled rejection kills the whole server on modern Node.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(status).json({
        error: status >= 500 ? "Internal error" : err instanceof Error ? err.message : "Request failed",
      });
    });
  };
}

/** Hard ceiling on a raw cover upload — enforced WHILE the body streams in. */
export const MAX_COVER_BYTES = 25 * 1024 * 1024;

/**
 * Buffer a raw (non-JSON) request body, refusing to HOLD more than `maxBytes`
 * (returns null once the cap is crossed). Checking the size only after
 * concatenating would let a LAN client stream gigabytes into heap first — the
 * cap exists to bound memory, so it fires while the bytes are still arriving.
 *
 * The stream is still read to completion, deliberately: returning early from
 * `for await` calls the iterator's return(), which DESTROYS the request (and
 * its socket) — the 413 response and every keep-alive request after it would
 * die with it. Draining costs bandwidth, not memory, and the caller can
 * answer 413 on a healthy connection exactly as the old fully-buffering code
 * did.
 */
export async function readBodyLimited(req: Request, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      overflow = true;
      chunks.length = 0; // release the ≤ maxBytes held so far, right now
      continue;
    }
    chunks.push(buf);
  }
  return overflow ? null : Buffer.concat(chunks);
}

export function num(v: string | undefined): number | undefined {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Read a positive integer route param or bail with a 400. IDs start at 1. */
export function intParam(v: string, res: Response): number | null {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) {
    res.status(400).json({ error: "Invalid id" });
    return null;
  }
  return n;
}
