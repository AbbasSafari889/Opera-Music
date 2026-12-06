import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DATA, ENGINE_BIN_DIR, ENGINE_RUNTIME_DIR, UNSTREAM_DIR, UNSTREAM_JOBS_DIR, UNSTREAM_URL } from "../config.js";

/**
 * Client for the Unstream engine (a local FastAPI service in Python) — the
 * YouTube resolve/download core behind the Downloads page.
 *
 * The engine is spawned lazily on first use (importing yt-dlp is slow, so a
 * server boot must not pay for a feature nobody opened) and kept alive for the
 * rest of the process. OPERA_UNSTREAM_URL skips the spawn entirely and points
 * at an already-running instance — that is what the self-check uses.
 */

// ---- Types (mirrors of unstream's response shapes) ----

export interface UnstreamTrack {
  id: string;
  title: string;
  artists: string[];
  album: string;
  duration_ms: number;
  cover_url: string | null;
  track_number: number;
  release_date: string;
  source_url: string | null;
  preview_url: string | null;
}

export interface UnstreamCollection {
  kind: "track" | "album" | "playlist";
  name: string;
  owner: string;
  cover_url: string | null;
  tracks: UnstreamTrack[];
}

export interface UnstreamTrackState {
  id: string;
  /** queued | searching | downloading | tagging | retrying | done | error | cancelled */
  status: string;
  progress: number;
  error: string | null;
  error_kind: string | null;
  ext: string | null;
  path: string | null;
}

export interface UnstreamJob {
  id: string;
  name: string;
  quality: string;
  dir: string;
  tracks: UnstreamTrackState[];
  done: number;
  failed: number;
  cancelled: number;
  total: number;
  finished: boolean;
}

/** The engine could not be reached or started — a 503 at the route. */
export class EngineUnavailableError extends Error {}

/** The engine answered with a status (400/404/429…) — forwarded as-is. */
export class UnstreamHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---- Engine lifecycle ----

let child: ChildProcess | null = null;
let baseUrl = "";
let startPromise: Promise<string> | null = null;
let lastSpawnError = "";
let needsHealthCheck = false;
const activeJobs = new Set<string>();
let lastActivityAt = 0;
let inFlightCalls = 0;
let idleTimer: ReturnType<typeof setInterval> | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** The venv interpreter, if unstream has one (uv creates it on `uv sync`). */
function venvPython(): string | null {
  const candidates = [
    path.join(UNSTREAM_DIR, ".venv", "Scripts", "python.exe"),
    path.join(UNSTREAM_DIR, ".venv", "bin", "python"),
    // Installed app: engine/ lives under Program Files (read-only), so its
    // virtualenv is built inside the writable data directory instead.
    path.join(DATA.dir, "engine-venv", "Scripts", "python.exe"),
    path.join(DATA.dir, "engine-venv", "bin", "python"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/** The pre-built runtime staged into the installer (`npm run stage:engine`),
 *  or null in a repo checkout that never staged one. */
function bundledRuntime(): { venv: string; pythonDir: string } | null {
  if (!ENGINE_RUNTIME_DIR) return null;
  const venv = path.join(ENGINE_RUNTIME_DIR, "venv");
  const pythonDir = path.join(ENGINE_RUNTIME_DIR, "python");
  const hasCfg = fs.existsSync(path.join(venv, "pyvenv.cfg"));
  const hasPython =
    fs.existsSync(path.join(pythonDir, "python.exe")) ||
    fs.existsSync(path.join(pythonDir, "bin", "python3"));
  return hasCfg && hasPython ? { venv, pythonDir } : null;
}

/**
 * Install the bundled runtime into the writable data dir.
 *
 * pyvenv.cfg's `home` is an absolute path pointing at the BUILD machine's
 * Python — one rewrite to the installed location is all relocation needs; the
 * venv launcher and the interpreter resolve everything else relative to their
 * own paths. This replaces the old first-run `uv sync`, which demanded `uv`,
 * a network and a Python on a machine the user was told "needs nothing".
 */
function installBundledRuntime(parts: { venv: string; pythonDir: string }): void {
  const dest = path.join(DATA.dir, "engine-venv");
  fs.mkdirSync(DATA.dir, { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(parts.venv, dest, { recursive: true });
  const cfg = path.join(dest, "pyvenv.cfg");
  let text = fs.readFileSync(cfg, "utf8");
  const line = `home = ${parts.pythonDir}`;
  text = /^home\s*=.*$/m.test(text) ? text.replace(/^home\s*=.*$/m, line) : `${text}\n${line}\n`;
  fs.writeFileSync(cfg, text);
  // Carry the release stamp with the install; the next update sees a
  // different version in the bundle and rebuilds this environment.
  const stamp = path.join(ENGINE_RUNTIME_DIR, "BUNDLE");
  if (fs.existsSync(stamp)) fs.copyFileSync(stamp, path.join(dest, "BUNDLE"));
}

/** The data-dir venv was installed by THIS release (same BUNDLE stamp). */
function runtimeIsFresh(venvDir: string): boolean {
  try {
    const bundled = fs.readFileSync(path.join(ENGINE_RUNTIME_DIR, "BUNDLE"), "utf8").trim();
    const installed = fs.readFileSync(path.join(venvDir, "BUNDLE"), "utf8").trim();
    return bundled === installed;
  } catch {
    return false; // missing stamp on either side → reinstall
  }
}

async function probeHealth(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Create engine/.venv on first use — the engine is vendored without one so
 * no machine-specific interpreter paths ever land in the repo. `uv sync`
 * installs exactly what uv.lock pins (fastapi, yt-dlp, mutagen, …).
 */
function syncVenv(): Promise<void> {
  return new Promise((resolve, reject) => {
    // A read-only engine folder (Program Files) can't hold a .venv — uv puts
    // the environment in the data dir instead.
    const env = { ...process.env };
    try {
      fs.accessSync(UNSTREAM_DIR, fs.constants.W_OK);
    } catch {
      env.UV_PROJECT_ENVIRONMENT = path.join(DATA.dir, "engine-venv");
    }
    const proc = spawn("uv", ["sync", "--locked"], {
      cwd: UNSTREAM_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let tail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      tail = (tail + chunk.toString()).slice(-1500);
    });
    proc.on("error", () => {
      reject(
        new EngineUnavailableError(
          "Setting up the download engine needs `uv` on PATH (https://uv.sh) — " +
            "install it, or create engine/.venv yourself with `uv sync`.",
        ),
      );
    });
    proc.on("exit", (code) => {
      if (code === 0 && venvPython()) return resolve();
      reject(
        new EngineUnavailableError(
          `Setting up the download engine failed${tail ? `: ${tail.trim().split("\n").slice(-3).join(" ")}` : ` (exit ${code})`}`,
        ),
      );
    });
  });
}

async function spawnEngine(): Promise<string> {
  if (!fs.existsSync(path.join(UNSTREAM_DIR, "app", "main.py"))) {
    throw new EngineUnavailableError(
      `Download engine not found at ${UNSTREAM_DIR} — set OPERA_UNSTREAM_DIR to an engine folder.`,
    );
  }
  fs.mkdirSync(UNSTREAM_JOBS_DIR, { recursive: true });

  // First run / update: prefer the runtime bundled in the installer (pre-synced
  // venv + its base Python) — no uv, no Python, no network on the target
  // machine. Reinstalled when the data-dir copy is missing OR carries a
  // different release's BUNDLE stamp, so updating the app refreshes the venv
  // instead of silently inheriting the previous version's environment.
  // `uv sync` stays as the fallback for dev checkouts without a staged bundle.
  const bundled = bundledRuntime();
  const dataVenvDir = path.join(DATA.dir, "engine-venv");
  const currentPython = venvPython();
  const usingDataVenv = currentPython !== null && currentPython.startsWith(dataVenvDir);
  if (bundled && (!currentPython || (usingDataVenv && !runtimeIsFresh(dataVenvDir)))) {
    try {
      installBundledRuntime(bundled);
      console.log("[unstream] installed bundled engine runtime into", DATA.dir);
    } catch (err) {
      console.error("[unstream] bundled runtime install failed, falling back to uv:", err);
    }
  }
  if (!venvPython()) await syncVenv();

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const python = venvPython();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Bundled ffmpeg / node / CRT first on PATH: yt-dlp shells out to them by
    // name, and the installed app must work on a machine that has none.
    ...(ENGINE_BIN_DIR
      ? { PATH: `${ENGINE_BIN_DIR}${path.delimiter}${process.env.PATH ?? ""}` }
      : {}),
    // Stage into Opera's data dir so nothing lands in the unstream checkout,
    // and so a finalize can jail the paths it is willing to move files from.
    UNSTREAM_DOWNLOADS_DIR: UNSTREAM_JOBS_DIR,
    // Single local user: the per-IP budgets exist for public instances and
    // would 429 a normal browsing session (20 downloads/hour by default).
    RATE_LIMITS_ENABLED: "false",
    // Large playlists are a normal ask here (700+ track links happen), and the
    // download pool is a single global set of workers regardless — these caps
    // only bought rejections on a single-user machine. 0 = unlimited in the
    // engine; the Node side keeps its own 2000-id sanity bound.
    MAX_TRACKS_PER_JOB: "0",
    MAX_ACTIVE_JOBS_PER_CLIENT: "0",
    // Staged files must outlive a reload (the store restores and finalizes
    // later), but "never expire" leaks: an abandoned preview — closed tab,
    // discarded listen — would sit in data/unstream-jobs forever, since the
    // only cleanup paths are explicit discard. 72 h is far longer than any
    // realistic finalize delay and still lets the engine's sweeper collect
    // what nobody came back for.
    DOWNLOADS_TTL_HOURS: "72",
    MAX_DOWNLOADS_GB: "0",
    // YouTube bot-checks most videos without a signed-in session; reading the
    // local browser's cookies is unstream's documented desktop fix.
    YTDLP_COOKIES_FROM_BROWSER: process.env.OPERA_YTDLP_COOKIES ?? "firefox",
    // Keep the engine's own SQLite files in the WRITABLE data dir: their
    // default is <install>/resources/engine/data/, which fails silently on a
    // Program Files install and is wiped by every update.
    ANALYTICS_DB_PATH: path.join(DATA.dir, "engine-analytics.db"),
    LYRICS_DB_PATH: path.join(DATA.dir, "engine-lyrics.db"),
    UNSTREAM_DESKTOP: process.env.UNSTREAM_DESKTOP ?? "1",
  };

  let cmd: string;
  let args: string[];
  if (python) {
    cmd = python;
    args = [
      "-m",
      "uvicorn",
      "app.main:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      // No access log: polling a large job would otherwise print a line every
      // 700 ms forever — hundreds of KB of pure noise on stdout.
      "--no-access-log",
    ];
  } else {
    // No venv — fall back to uv, which resolves the project itself.
    cmd = "uv";
    args = [
      "run",
      "--project",
      UNSTREAM_DIR,
      "--no-sync",
      "uvicorn",
      "app.main:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-access-log",
    ];
  }

  const proc = spawn(cmd, args, {
    cwd: UNSTREAM_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child = proc;
  lastSpawnError = "";

  let stderrTail = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });
  // stdout MUST be consumed: an unread pipe fills its 64 KB kernel buffer and
  // the engine blocks forever on its next write — a hung sidecar that no
  // amount of "resume" could ever fix. Kept as a bounded tail (uvicorn startup
  // lines, errors) — enough to quote in a failure message, never unbounded.
  proc.stdout?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });
  proc.on("error", (err) => {
    lastSpawnError = err.message;
  });
  proc.on("exit", (code) => {
    if (child === proc) {
      child = null;
      baseUrl = "";
      needsHealthCheck = false;
      if (code !== 0 && code !== null) lastSpawnError = `engine exited (code ${code})`;
    }
  });

  // yt-dlp and friends import slowly — give the first boot a generous window.
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (!proc.pid && lastSpawnError) {
      stopEngine();
      throw new EngineUnavailableError(`Could not start the download engine: ${lastSpawnError}`);
    }
    if (proc.exitCode !== null) {
      throw new EngineUnavailableError(
        `Unstream engine failed to start${stderrTail ? `: ${stderrTail.trim().split("\n").slice(-3).join(" ")}` : ""}`,
      );
    }
    if (await probeHealth(url)) {
      lastSpawnError = "";
      return url;
    }
    await sleep(300);
  }
  // Route the timeout through stopEngine(): on Windows the venv launcher
  // re-executes the base interpreter, so a bare proc.kill() leaves the real
  // engine process (holding the port and staging files) orphaned — and the
  // next attempt would spawn a second copy beside it.
  stopEngine();
  throw new EngineUnavailableError("Unstream engine did not become healthy within 45s.");
}

/** Resolve the engine base URL, spawning it on first use. Single-flight. */
export async function ensureEngine(): Promise<string> {
  if (UNSTREAM_URL) {
    if (!(await probeHealth(UNSTREAM_URL, 3000))) {
      throw new EngineUnavailableError(`Unstream engine at ${UNSTREAM_URL} is not responding.`);
    }
    return UNSTREAM_URL;
  }
  if (startPromise) return startPromise;
  startPromise = (async () => {
    if (baseUrl && child && child.exitCode === null) {
      const url = baseUrl;
      const runningChild = child;
      if (!needsHealthCheck) return url;
      const ok =
        (await probeHealth(url, 5000)) ||
        (await sleep(1000).then(() => probeHealth(url, 5000)));
      if (ok && child === runningChild) {
        needsHealthCheck = false;
        return url;
      }
      if (child === runningChild) stopEngine();
    }
    baseUrl = await spawnEngine();
    needsHealthCheck = false;
    return baseUrl;
  })().finally(() => {
    startPromise = null;
  });
  return startPromise;
}

/**
 * Kill the spawned engine (server shutdown). No-op for OPERA_UNSTREAM_URL.
 *
 * Windows needs a tree kill: the venv's python.exe re-executes the base
 * interpreter, so killing only the direct child would orphan the process
 * that actually holds the port and the staging files.
 */
export function stopEngine(): void {
  if (child && child.exitCode === null && child.pid !== undefined) {
    if (process.platform === "win32") {
      // spawnSync: this also runs from the synchronous 'exit' handler.
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child.kill();
    }
  }
  child = null;
  baseUrl = "";
  needsHealthCheck = false;
  activeJobs.clear();
}

/**
 * Stop the Python download sidecar when Gaming Mode is active and no downloads
 * are running, freeing ~80–110 MB of RAM. The next download request re-spawns
 * it lazily via ensureEngine().
 */
export async function stopEngineIfIdle(minIdleMs = 30_000): Promise<boolean> {
  if (!child || UNSTREAM_URL || inFlightCalls > 0) return false;
  if (Date.now() - lastActivityAt < minIdleMs) return false;
  for (const jobId of [...activeJobs]) {
    try {
      const job = await call<UnstreamJob>(`/api/jobs/${jobId}`, undefined, 5_000, false);
      if (job.finished) activeJobs.delete(jobId);
    } catch (err) {
      if (err instanceof UnstreamHttpError && err.status === 404) {
        activeJobs.delete(jobId);
      } else {
        return false;
      }
    }
  }
  if (activeJobs.size > 0 || inFlightCalls > 0) return false;
  stopEngine();
  return true;
}

export function setEngineIdleShutdown(enabled: boolean): void {
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  if (enabled) {
    idleTimer = setInterval(() => {
      void stopEngineIfIdle(60_000);
    }, 60_000);
    idleTimer.unref();
  }
}

export interface EngineStatus {
  running: boolean;
  /** True when the engine has ever been started this session. */
  started: boolean;
  url: string;
  dir: string;
  error: string;
}

export async function engineStatus(): Promise<EngineStatus> {
  const configured = UNSTREAM_URL || baseUrl;
  const running = configured ? await probeHealth(configured, 2000) : false;
  return {
    running,
    started: Boolean(configured),
    url: configured,
    dir: UNSTREAM_DIR,
    error: running ? "" : lastSpawnError,
  };
}

// ---- HTTP client ----

async function call<T>(
  route: string,
  init?: RequestInit,
  timeoutMs = 60_000,
  trackActivity = true,
): Promise<T> {
  if (trackActivity) lastActivityAt = Date.now();
  let url: string;
  try {
    url = await ensureEngine();
  } catch (err) {
    if (err instanceof EngineUnavailableError) throw err;
    throw new EngineUnavailableError(err instanceof Error ? err.message : String(err));
  }
  let res: Response;
  inFlightCalls += 1;
  try {
    res = await fetch(`${url}${route}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    needsHealthCheck = false;
  } catch (err) {
    // Do NOT blank baseUrl here: a timeout means the engine is alive but
    // wedged, and clearing the URL skipped ensureEngine()'s probe branch —
    // which exists precisely to kill-and-replace such a zombie. Blanking it
    // spawned a SECOND engine beside the live one, orphaning every running
    // job (404 "Unknown job") and leaving an unkillable process behind.
    // A genuinely dead engine is already handled by its own 'exit' handler.
    needsHealthCheck = true;
    throw new EngineUnavailableError(
      `Could not reach the download engine: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    inFlightCalls = Math.max(0, inFlightCalls - 1);
    if (trackActivity) lastActivityAt = Date.now();
  }
  const body = (await res.json().catch(() => ({}))) as T & { detail?: string };
  if (!res.ok) {
    throw new UnstreamHttpError(res.status, body?.detail ?? `Engine error (${res.status})`);
  }
  return body;
}

function post<T>(route: string, payload: unknown, timeoutMs = 60_000): Promise<T> {
  return call<T>(
    route,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    timeoutMs,
  );
}

// ---- API ----

/**
 * Resolve a link to its metadata. With `find` the engine also locates the
 * audio page for every track (parallel, time-boxed) and reports failures as
 * track.find_error — the Download page needs both halves up front.
 */
export function resolveUrl(url: string, find = false): Promise<UnstreamCollection> {
  // 180 s, not the default 60: for a 700-track playlist resolve_any itself
  // takes ~17 s (paged metadata) and the find phase is time-boxed at 45 s —
  // the default aborted mid-fetch on big links.
  return post<UnstreamCollection>("/api/resolve", find ? { url, find: true } : { url }, 180_000);
}

/**
 * Start a fetch job. `sources` carries the audio pages the find phase already
 * located (trackId → url); the engine hands them straight to the pipeline so
 * those tracks never pay for a second search.
 */
export function startJob(
  url: string,
  trackIds: string[],
  sources?: Record<string, string>,
): Promise<{ jobId: string }> {
  return post<{ job_id: string }>("/api/download", {
    url,
    track_ids: trackIds,
    quality: "192",
    lyrics: false,
    ...(sources && Object.keys(sources).length > 0 ? { sources } : {}),
  }).then((r) => {
    activeJobs.add(r.job_id);
    return { jobId: r.job_id };
  });
}

export function getJob(jobId: string): Promise<UnstreamJob> {
  return call<UnstreamJob>(`/api/jobs/${jobId}`, undefined, 15_000).then((job) => {
    if (job.finished) activeJobs.delete(jobId);
    return job;
  });
}

export function cancelJob(jobId: string): Promise<UnstreamJob> {
  return post<UnstreamJob>(`/api/jobs/${jobId}/cancel`, {}, 15_000).then((job) => {
    if (job.finished) activeJobs.delete(jobId);
    return job;
  });
}

/** Re-queue one failed/cancelled track inside the same job (pause → resume). */
export function retryTrack(jobId: string, trackId: string): Promise<UnstreamJob> {
  activeJobs.add(jobId);
  return post<UnstreamJob>(`/api/jobs/${jobId}/tracks/${trackId}/retry`, {}, 15_000);
}

export interface TrackPath {
  path: string;
  dir: string;
  filename: string;
}

export function getTrackPath(jobId: string, trackId: string): Promise<TrackPath> {
  return call<TrackPath>(`/api/jobs/${jobId}/tracks/${trackId}/path`, undefined, 15_000);
}
