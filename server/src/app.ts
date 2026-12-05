import express from "express";
import fs from "node:fs";
import path from "node:path";
import { DATA, HOST, WEB_DIR } from "./config.js";
import { libraryRouter } from "./routes/library.js";
import { favoritesRouter } from "./routes/favorites.js";
import { foldersRouter } from "./routes/folders.js";
import { scanRouter } from "./routes/scan.js";
import { coversRouter } from "./routes/covers.js";
import { settingsRouter } from "./routes/settings.js";
import { audioRouter } from "./routes/audio.js";
import { downloadRouter } from "./routes/download.js";
import { isRestoreActive } from "./services/libraryExclusive.js";
import os from "node:os";
import net from "node:net";

export function createApp(): express.Express {
  const app = express();

  app.disable("x-powered-by");

  // Baseline hardening on EVERY response (API, static UI, covers, audio) —
  // registered BEFORE express.json: a body-parse failure jumps straight to
  // the error handler, skipping middleware registered after the parser, so
  // the 400/413 responses used to ship WITHOUT these headers.
  // nosniff stops a served file from being re-interpreted as another type;
  // the CSP locks scripts/styles/media/fonts to this origin (the SPA's inline
  // pre-paint theme script needs 'unsafe-inline', and the Download draft
  // shows catalog artwork from remote https/http URLs); frame-ancestors and
  // the referrer policy keep the app from being embedded or leaked.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https: http:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "form-action 'self'",
      ].join("; "),
    );
    next();
  });

  // ---- Local-only request gate ----
  // The API has no authentication and usually binds loopback. Without this,
  // any web page could POST simple cross-site requests at it (favorite/play),
  // and DNS rebinding could read the whole library through a same-origin fetch
  // (Host: evil.example). Browsers cannot forge either header, so checking them
  // is enough. LAN mode is an explicit opt-in (OPERA_HOST), so the Host check
  // only runs for the default loopback bind; the Origin check always runs.
  const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  const loopbackBind =
    HOST === "127.0.0.1" || HOST === "localhost" || HOST === "::1";
  const hostnameOf = (value: string | undefined): string => {
    if (!value) return "";
    try {
      return new URL(`http://${value}`).hostname.toLowerCase();
    } catch {
      return "";
    }
  };
  // LAN mode must still refuse foreign *names*: a DNS-rebinding page serves
  // its own domain as both Host and Origin, which defeats a bare
  // originHost === host comparison. A legitimate LAN client reaches this
  // server by an IP literal, by the machine's own name (with any suffix,
  // e.g. `mypc.local`), or by loopback — anything else never names this host.
  const machine = os.hostname().toLowerCase();
  const bareIp = (name: string): string =>
    name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  const hostIsLocal = (name: string): boolean =>
    LOOPBACK_HOSTS.has(name) ||
    net.isIP(bareIp(name)) !== 0 ||
    name === machine ||
    name.startsWith(`${machine}.`);
  app.use((req, res, next) => {
    const host = hostnameOf(req.headers.host);
    // A request with no readable Host (HTTP/1.0, a proxy) is refused on the
    // default bind: nothing legitimate reaches this server that way.
    if (!host || (loopbackBind && !LOOPBACK_HOSTS.has(host))) {
      return res.status(403).json({ error: "Forbidden host" });
    }
    if (!loopbackBind && !hostIsLocal(host)) {
      return res.status(403).json({ error: "Forbidden host" });
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost = "";
      try {
        const parsed = new URL(origin);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          originHost = parsed.hostname.toLowerCase();
        }
      } catch {
        /* "null" or malformed — refused below */
      }
      if (
        !originHost ||
        (!LOOPBACK_HOSTS.has(originHost) && originHost !== host)
      ) {
        return res.status(403).json({ error: "Forbidden origin" });
      }
    }
    next();
  });

  app.use(express.json({ limit: "1mb" }));

  // ---- Restore exclusivity for library writers ----
  // A restore closes and swaps the SQLite file. Scan and finalize already
  // refuse during a restore; every OTHER mutating route (song/folder edits,
  // favorites, covers, settings) used to run straight into the closed
  // database (a 500) or commit into the file that is about to be replaced
  // (a silently lost change). Refuse them all with one gate. Reads stay
  // allowed — the swap window is milliseconds — and the download proxy is
  // untouched (only finalize touches the library, and it carries its own
  // specific guard).
  app.use("/api", (req, res, next) => {
    if (
      isRestoreActive() &&
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.method !== "OPTIONS" &&
      !req.path.startsWith("/download/")
    ) {
      return res
        .status(409)
        .json({ error: "A backup is being imported — try again in a moment." });
    }
    next();
  });

  // ---- API ----
  app.use("/api/songs", libraryRouter);
  app.use("/api/favorites", favoritesRouter);
  app.use("/api/folders", foldersRouter);
  app.use("/api/scan", scanRouter);
  app.use("/api/covers", coversRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/audio", audioRouter);
  app.use("/api/download", downloadRouter);

  // ---- Health ---- (registered before the /api 404 so it's reachable)
  app.get("/api/health", (_req, res) =>
    res.json({
      ok: true,
      app: "opera-music",
    }),
  );

  // ---- JSON 404 for unmatched /api routes (instead of the HTML default) ----
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // ---- Stored cover art (persisted local files) ----
  app.use("/data/covers", express.static(path.join(DATA.coversDir)));

  // ---- Frontend (production build) ----
  if (fs.existsSync(WEB_DIR)) {
    app.use(express.static(WEB_DIR));
    app.get(/^\/(?!api|data).*/, (_req, res) => {
      res.sendFile(path.join(WEB_DIR, "index.html"));
    });
  }

  // ---- JSON error handler: return structured JSON even for body-parse failures ----
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction,
    ) => {
      const e = err as { type?: string; status?: number; message?: string };
      if (e.type === "entity.parse.failed") {
        return res.status(400).json({ error: "Invalid JSON in request body" });
      }
      const status = typeof e.status === "number" ? e.status : 500;
      if (status >= 500) console.error(err);
      res.status(status).json({ error: e.message ?? "Internal error" });
    },
  );

  return app;
}
