import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the runtime data directory.
 * - Default: <project-root>/data (two levels up from this compiled module).
 * - Override with OPERA_DATA_DIR for custom local-first layouts.
 */
let DATA_DIR = path.resolve(
  process.env.OPERA_DATA_DIR ?? path.resolve(__dirname, "../../data"),
);

// Canonicalize once when the directory already exists (a previous run created
// it): a data dir reached through a junction/subst drive would otherwise
// lexical-prefix-match against realpath'd song/source paths and misclassify
// backup payloads. A not-yet-created dir keeps its lexical form — db.ts
// creates it before anything path-classifying runs.
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  DATA_DIR = fs.realpathSync(DATA_DIR);
} catch {
  /* unwritable path — leave lexical so db.ts surfaces the error */
}

/**
 * Port the local Express server listens on. `0` is allowed (the desktop shell
 * uses it to get a free port); anything else non-numeric or out of range is a
 * boot-time configuration error with a message that names the variable.
 */
export const PORT = parsePort(process.env.OPERA_PORT ?? "3001");

function parsePort(raw: string): number {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(
      `OPERA_PORT must be an integer between 0 and 65535 (got "${raw}").`,
    );
  }
  return n;
}

/** True when `abs` resolves inside the app-owned data directory. */
export function insideDataDir(abs: string): boolean {
  const rel = path.relative(DATA_DIR, abs);
  if (rel === "" || rel === "..") return false;
  return !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Host to bind. Loopback by default: the API has no authentication, so
 * exposing it to the LAN would let anyone on the network read every track,
 * import arbitrary folders and change settings. Deliberately sharing on the
 * network is an explicit opt-in: OPERA_HOST=0.0.0.0 (see README → LAN).
 */
export const HOST = process.env.OPERA_HOST ?? "127.0.0.1";

/**
 * Web UI assets to serve (production build). Defaults to <project-root>/web/dist;
 * the desktop shell overrides it with the packaged resources path.
 */
export const WEB_DIR = path.resolve(
  process.env.OPERA_WEB_DIR ?? path.resolve(__dirname, "../../web/dist"),
);

export const DATA = {
  dir: DATA_DIR,
  dbPath: path.join(DATA_DIR, "library.db"),
  coversDir: path.join(DATA_DIR, "covers"),
} as const;

// ---------------------------------------------------------------------------
// Unstream download engine (Python sidecar) — the YouTube fetch/download core.
// See services/unstreamService.ts for the lifecycle and routes/download.ts.
// ---------------------------------------------------------------------------

/** Repo root, derived from this module's location (src/ or dist/ — both two levels down). */
const REPO_ROOT = path.resolve(__dirname, "../..");

/**
 * The bundled download engine — the vendored Unstream backend in `engine/`
 * (Python/FastAPI; see engine/README.md). Its `.venv` is created on first use
 * by unstreamService.ts, so the folder ships without one. Override with
 * OPERA_UNSTREAM_DIR to run an external copy instead.
 *
 * Two layouts must both resolve: in the repo this module sits at
 * `<root>/server/dist/…` so the engine is `<root>/engine`; in the packaged app
 * it sits at `<resources>/server-dist/…` and the engine was copied to
 * `<resources>/engine` — one directory deeper relative to REPO_ROOT.
 */
function defaultEngineDir(): string {
  const candidates = [
    path.join(REPO_ROOT, "engine"),
    path.join(REPO_ROOT, "resources", "engine"),
    path.resolve(__dirname, "..", "engine"),
  ];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "app", "main.py"))) ?? candidates[0];
}

export const UNSTREAM_DIR = path.resolve(process.env.OPERA_UNSTREAM_DIR ?? defaultEngineDir());

/**
 * The pre-built engine runtime staged by `npm run stage:engine` — a slimmed
 * base CPython plus the synced virtualenv. The installer ships it so the
 * target machine needs no Python, uv or network on first use; unstreamService
 * copies it into the data dir and rewrites pyvenv.cfg `home` (see
 * installBundledRuntime). First candidate is the repo's build output (dev),
 * second the packaged resources/.
 */
export const ENGINE_RUNTIME_DIR = [
  path.join(REPO_ROOT, "build", "engine-runtime"),
  path.join(REPO_ROOT, "resources", "engine-runtime"),
  path.resolve(__dirname, "..", "engine-runtime"),
].find((dir) => fs.existsSync(path.join(dir, "venv", "pyvenv.cfg"))) ?? "";

/**
 * Bundled binaries (ffmpeg.exe, node.exe, vcruntime*.dll) prepended to the
 * engine's PATH so yt-dlp finds them on a machine with nothing installed.
 */
export const ENGINE_BIN_DIR = [
  path.join(REPO_ROOT, "build", "engine-bin"),
  path.join(REPO_ROOT, "resources", "bin"),
  path.resolve(__dirname, "..", "bin"),
].find((dir) => fs.existsSync(path.join(dir, "ffmpeg.exe"))) ?? "";

/**
 * Point at an already-running engine instead of spawning one (tests, remote
 * sidecars). When set, nothing is ever spawned.
 */
export const UNSTREAM_URL = (process.env.OPERA_UNSTREAM_URL ?? "").replace(/\/+$/, "");

/** Staging folder unstream downloads into before Opera imports the file. */
export const UNSTREAM_JOBS_DIR = path.join(DATA_DIR, "unstream-jobs");

/** Finished downloads land here; this folder becomes a scanned source folder. */
export const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");

/** Audio file extensions we recognize and scan. */
export const AUDIO_EXTENSIONS = [
  ".mp3",
  ".m4a",
  ".aac",
  ".flac",
  ".ogg",
  ".opus",
  ".wav",
  ".aiff",
  ".aif",
  ".wma",
  ".mp4",
] as const;

export function isAudioFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return (AUDIO_EXTENSIONS as readonly string[]).includes(ext);
}
