import express from "express";
import fs from "node:fs";
import path from "node:path";
import { DATA, WEB_DIR } from "./config.js";
import { libraryRouter } from "./routes/library.js";
import { favoritesRouter } from "./routes/favorites.js";
import { foldersRouter } from "./routes/folders.js";
import { scanRouter } from "./routes/scan.js";
import { coversRouter } from "./routes/covers.js";
import { settingsRouter } from "./routes/settings.js";
import { audioRouter } from "./routes/audio.js";
import { downloadRouter } from "./routes/download.js";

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

  app.use(express.json({ limit: "1mb" }));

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
