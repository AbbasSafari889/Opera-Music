import { useSyncExternalStore } from "react";
import { api } from "./api";
import type { DlCollection, DlJob } from "./types";
import { toast } from "./toast";

/**
 * Global download lifecycle — lives OUTSIDE React pages so a download never
 * stops when you switch tabs, and so the sidebar badge can show progress on
 * every screen.
 *
 * One active job at a time (the engine supports many, but the UI is clearer
 * with a single stream of progress). The job itself runs server-side; this
 * store only polls, finalizes, and survives reloads via localStorage.
 *
 * Pause/resume rides the engine's cancel + per-track retry: cancelling settles
 * every unfinished track as `cancelled` (finished ones keep their files), and
 * retrying re-queues them inside the SAME job — so the job id, the staging
 * folder and the already-downloaded files never change.
 */

export type DownloadStatus = "fetching" | "paused" | "ready" | "finalizing" | "done";

export interface ActiveDownload {
  jobId: string;
  url: string;
  /** Snapshot of the resolved link (may be an album/playlist). */
  collection: DlCollection;
  /** Track ids the user asked to save. */
  selected: string[];
  autoFinalize: boolean;
  /** Target app folder name ("" = the default Downloads folder). */
  folderName: string;
  /** Folder id once created/found at finalize time. */
  folderId: number | null;
  /** Tracks already moved into the library (finalize is resumable). */
  savedIds: string[];
  status: DownloadStatus;
  job: DlJob | null;
  error: string | null;
  saveTotal: number;
  savedCount: number;
}

/**
 * A listen-before-you-decide fetch. Deliberately NOT a download: it never
 * counts toward the header badge, never auto-saves, and is never persisted —
 * the audio only exists so the row can be confirmed by ear.
 */
export interface PreviewState {
  jobId: string;
  url: string;
  collection: DlCollection;
  trackId: string;
  status: "fetching" | "ready";
  job: DlJob | null;
}

interface StoreState {
  active: ActiveDownload | null;
  preview: PreviewState | null;
  /** True until the localStorage restore has settled. */
  restoring: boolean;
}

const KEY = "opera-download";
const POLL_MS = 700;
/**
 * A 700-track job is a normal ask here, and each poll returns every track.
 * Polling that every 700 ms moves ~150 KB/s and re-renders 700 rows for no
 * visible gain; bigger jobs get a slower clock.
 */
const BIG_JOB_TRACKS = 150;
const BIG_JOB_POLL_MS = 2000;

let state: StoreState = { active: null, preview: null, restoring: true };
const listeners = new Set<() => void>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let previewTimer: ReturnType<typeof setInterval> | null = null;
let ownerLockHeld = false;
let releaseOwnerLock: (() => void) | null = null;
let ownerLockAcquiring = false;
let restoreStarted = false;
let starting = false;
let resumingJob: string | null = null;
let previewGeneration = 0;
/** Serializes startPreview calls: two rapid ▶ clicks used to leak a job. */
let previewStartChain: Promise<unknown> = Promise.resolve();

function emit(next: Partial<StoreState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function setActive(patch: Partial<ActiveDownload>, persistToo = true): void {
  if (!state.active) return;
  const next = { ...state.active, ...patch };
  emit({ active: next });
  // Poll ticks only change `job` (re-fetched on restore anyway) — skip the write.
  if (persistToo) persist(next);
}

/** Only the resume-worthy fields — job/progress are re-fetched from the engine. */
function persist(a: ActiveDownload): void {
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        jobId: a.jobId,
        url: a.url,
        collection: a.collection,
        selected: a.selected,
        autoFinalize: a.autoFinalize,
        folderName: a.folderName,
        folderId: a.folderId,
        savedIds: a.savedIds,
        status: a.status,
      }),
    );
  } catch {
    /* storage full/unavailable — resume across reloads is best-effort */
  }
}

function forget(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

/** Parse the persisted resume record — shared by restore() and the
 *  cross-tab storage listener below. Returns null for anything malformed. */
function parseActive(raw: string | null): ActiveDownload | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<ActiveDownload>;
    if (p.jobId && p.collection && Array.isArray(p.selected)) {
      return {
        jobId: p.jobId,
        url: p.url ?? "",
        collection: p.collection,
        selected: p.selected,
        autoFinalize: !!p.autoFinalize,
        folderName: p.folderName ?? "",
        folderId: p.folderId ?? null,
        savedIds: p.savedIds ?? [],
        status: (p.status as DownloadStatus) ?? "fetching",
        job: null,
        error: null,
        saveTotal: 0,
        savedCount: 0,
      };
    }
  } catch {
    /* corrupt record — treat as absent */
  }
  return null;
}

function stopPoll(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  ownerLockHeld = false;
  if (releaseOwnerLock) {
    releaseOwnerLock();
    releaseOwnerLock = null;
  }
}

function tryAcquireOwnerLock(): void {
  if (ownerLockHeld || ownerLockAcquiring || !navigator.locks) return;
  ownerLockAcquiring = true;
  void navigator.locks
    .request("opera-download-owner", { ifAvailable: true }, (lock) => {
      ownerLockAcquiring = false;
      if (!lock) return;
      ownerLockHeld = true;
      return new Promise<void>((resolve) => {
        releaseOwnerLock = resolve;
      });
    })
    .catch(() => {
      ownerLockAcquiring = false;
    });
}

function ensurePolling(): void {
  if (pollTimer || state.active?.status !== "fetching") return;
  const active = state.active;
  const tracks = active?.job?.total ?? active?.selected.length ?? 0;
  const interval = tracks > BIG_JOB_TRACKS ? BIG_JOB_POLL_MS : POLL_MS;
  // Consecutive failures before pausing: one timed-out poll (engine busy,
  // thread hiccup) must not condemn a healthy job — only a job the engine has
  // genuinely forgotten gets the terminal treatment below.
  let failures = 0;
  let lastMirrorWrite = 0;
  tryAcquireOwnerLock();
  pollTimer = setInterval(async () => {
    const a = state.active;
    if (!a || a.status !== "fetching") {
      stopPoll();
      return;
    }
    // Cross-tab ownership: hold ONE persistent Web Lock for the lifetime of
    // polling in the owning tab. Mirror tabs stay read-only and only take over
    // if the owning tab closes and releases its lock.
    if (!navigator.locks || ownerLockHeld) {
      await pollOnce(a.jobId);
      return;
    }
    tryAcquireOwnerLock();
    // A mirror tab: give its UI periodic progress from the owner's writes —
    // poll ticks skip the persist, so refresh read-only every few seconds.
    if (Date.now() - lastMirrorWrite > 4000) {
      lastMirrorWrite = Date.now();
      try {
        const job = await api.dlJob(a.jobId);
        if (state.active?.jobId === a.jobId) setActive({ job }, false);
      } catch {
        /* owner reports engine loss */
      }
    }
  }, interval);

  async function pollOnce(jobId: string): Promise<void> {
    try {
      const job = await api.dlJob(jobId);
      failures = 0;
      // Re-validate after the await: a Pause (or discard) landing while this
      // request was in flight must not be overwritten by the pre-cancel
      // snapshot — that stranded the paused state with no retryable tracks.
      if (state.active?.jobId !== jobId || state.active.status !== "fetching") return;
      setActive({ job }, false);
      if (job.finished) {
        stopPoll();
        if (state.active?.autoFinalize) void runFinalize();
        else setActive({ status: "ready" });
      }
    } catch (e) {
      if (state.active?.jobId !== jobId || state.active.status !== "fetching") return;
      const message = e instanceof Error ? e.message : String(e);
      // "Unknown job" = the engine restarted and holds nothing for this id.
      // Resume/retry can never bring THAT back, so offering it is a lie —
      // clear the session honestly instead. (Anything already finalized into
      // the library is untouched; staging files are swept by TTL.)
      if (message.includes("Unknown job")) {
        stopPoll();
        emit({ active: null });
        forget();
        toast(
          "The download engine restarted, so this download session is gone. " +
            "Songs already saved are still in your library — start the download again.",
          "error",
        );
        return;
      }
      failures += 1;
      if (failures < 3) return; // keep polling through transient hiccups
      stopPoll();
      failures = 0;
      setActive({
        status: "paused",
        error: `Lost contact with the download engine — resume to retry. (${message})`,
      });
    }
  }
}

function setPreview(patch: Partial<PreviewState>): void {
  if (!state.preview) return;
  emit({ preview: { ...state.preview, ...patch } });
}

function stopPreviewPoll(): void {
  if (previewTimer) {
    clearInterval(previewTimer);
    previewTimer = null;
  }
}

/** Track the listen-first fetch; on finish it becomes "ready" or disappears. */
function ensurePreviewPolling(): void {
  if (previewTimer || state.preview?.status !== "fetching") return;
  previewTimer = setInterval(async () => {
    const p = state.preview;
    if (!p || p.status !== "fetching") {
      stopPreviewPoll();
      return;
    }
    try {
      const job = await api.dlJob(p.jobId);
      if (state.preview?.jobId !== p.jobId || state.preview.status !== "fetching") return;
      setPreview({ job });
      if (job.finished) {
        stopPreviewPoll();
        const st = job.tracks.find((t) => t.id === p.trackId);
        if (st?.status === "done") setPreview({ status: "ready" });
        else {
          emit({ preview: null });
          toast(st?.error || "Preview failed.", "error");
        }
      }
    } catch {
      if (state.preview?.jobId !== p.jobId || state.preview.status !== "fetching") return;
      stopPreviewPoll();
      emit({ preview: null });
      toast("Preview lost contact with the engine.", "error");
    }
  }, POLL_MS);
}

/**
 * The find phase's results: every track that already has an audio page.
 * Sent with the start request so those tracks go straight to downloading
 * instead of paying for a second search each.
 */
function foundSources(collection: DlCollection): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const t of collection.tracks) {
    if (t.source_url) sources[t.id] = t.source_url;
  }
  return sources;
}

function trackTitleArtist(a: ActiveDownload, id: string): { title: string; artist: string } | null {
  const t = a.collection.tracks.find((x) => x.id === id);
  if (!t) return null;
  return { title: t.title, artist: t.artists.join(", ") || "Unknown" };
}

/** Find or create the target app folder for a collection download.
 *  One listAppFolders() call serves both the "does my folderId still exist?"
 *  check and the "does a root folder of this name already exist?" lookup —
 *  it used to fetch the whole list twice per finalize. */
async function ensureFolder(a: ActiveDownload): Promise<number> {
  const folders = (await api.listAppFolders()).folders;
  if (a.folderId) {
    const current = folders.find((f) => f.id === a.folderId);
    if (current) {
      if (current.name !== a.folderName) {
        await api.renameAppFolder(a.folderId, a.folderName).catch(() => undefined);
      }
      return a.folderId;
    }
  }
  const existing = folders.find((f) => f.parentId === null && f.name === a.folderName);
  const id = existing ? existing.id : (await api.createAppFolder(a.folderName)).folder.id;
  // Cover chosen before the folder existed — attach it on creation.
  const cover = folderCover.get(a.jobId);
  if (cover) await api.uploadFolderCover(id, cover, cover.type).catch(() => undefined);
  return id;
}

/** Folder covers chosen in the session (a File cannot be persisted). */
const folderCover = new Map<string, File>();

/**
 * Per-song cover chosen in the single-song draft. Like folderCover it cannot
 * be persisted (a File is memory-only), but it must actually be UPLOADED —
 * the picker used to collect it and then silently drop it on finalize.
 * Keyed by jobId; applied to every song the job finalizes (one track in the
 * UI that offers it).
 */
const songCover = new Map<string, File>();

/** Move every finished, selected, not-yet-saved track into the library.
 *
 * Guarded by the Web Locks API: localStorage is shared, so BOTH tabs restore
 * the same job and both polls can decide to finalize the moment the fetch
 * finishes. The lock lets exactly one of them move files; the other adopts
 * the outcome through the storage listener below. (No locks API → old
 * single-tab behaviour.) */
async function runFinalize(): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    await navigator.locks.request("opera-finalize", { ifAvailable: true }, async (lock) => {
      if (lock) await runFinalizeBody();
    });
    return;
  }
  await runFinalizeBody();
}

async function runFinalizeBody(): Promise<void> {
  const a = state.active;
  if (!a || !a.job || a.status === "finalizing") return;

  const targets = a.job.tracks
    .filter((t) => t.status === "done" && a.selected.includes(t.id) && !a.savedIds.includes(t.id))
    .map((t) => {
      const meta = trackTitleArtist(a, t.id);
      return meta ? { id: t.id, ...meta } : null;
    })
    .filter((x): x is { id: string; title: string; artist: string } => x !== null);

  if (targets.length === 0) {
    const allSaved = a.selected.every((id) => a.savedIds.includes(id));
    if (allSaved && a.savedIds.length > 0) {
      setActive({ status: "done", error: null });
    } else {
      setActive({
        status: "ready",
        error: "Nothing downloaded successfully yet — resume or try again.",
      });
    }
    return;
  }

  setActive({ status: "finalizing", error: null, saveTotal: targets.length, savedCount: 0 });

  const jobId = a.jobId;
  let folderId = a.folderId ?? undefined;
  if (a.folderName) {
    try {
      folderId = await ensureFolder(a);
    } catch (e) {
      if (state.active?.jobId === jobId && state.active.status === "finalizing") {
        setActive({ status: "ready", error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (state.active?.jobId !== jobId || state.active.status !== "finalizing") return;
    setActive({ folderId });
  }

  let ok = 0;
  let dup = 0;
  const fails: string[] = [];
  for (const item of targets) {
    // The user discarded (or started something else) mid-loop — stop.
    if (state.active?.jobId !== jobId || state.active.status !== "finalizing") return;
    try {
      const r = await api.dlFinalize(jobId, item.id, item.title, item.artist, folderId);
      // The user may have discarded while this request was in flight —
      // state.active is null now, so check before the dereferences below.
      if (state.active?.jobId !== jobId || state.active.status !== "finalizing") return;
      // A cover chosen in the draft rides along right after the import —
      // uploadCover marks it user-set, which is exactly what it is. Failure
      // here must not fail the save (the song is already in the library).
      const cover = songCover.get(jobId);
      if (cover && r.songId) {
        await api.uploadCover(r.songId, cover, cover.type).catch(() => undefined);
      }
      // The cover upload is ANOTHER await after the finalize: a discard (or a
      // storage-event adoption of another job) during it used to throw on
      // state.active! below — or worse, credit this track to the NEW job's
      // savedIds.
      if (state.active?.jobId !== jobId || state.active.status !== "finalizing") return;
      if (r.duplicate) dup += 1;
      else ok += 1;
      if (r.folderId) folderId = r.folderId;
      setActive({
        savedIds: [...(state.active!.savedIds), item.id],
        savedCount: ok + dup,
        folderId: folderId ?? null,
      });
    } catch (e) {
      fails.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (state.active?.jobId !== jobId) return;

  const total = ok + dup;
  if (total === 0) {
    setActive({ status: "ready", error: fails[0] || "Could not save the download." });
    return;
  }
  const allSaved = state.active!.selected.every((id) =>
    state.active!.savedIds.includes(id),
  );
  if (allSaved) {
    setActive({ status: "done", error: null });
    const parts = [`${total} song${total === 1 ? "" : "s"} saved`];
    if (dup) parts.push(`${dup} already in your library`);
    if (fails.length) parts.push(`${fails.length} failed`);
    toast(parts.join(" · "), fails.length ? "error" : undefined);
  } else {
    // Some tracks still pending (paused) or failed — let the user continue.
    setActive({
      status: state.active!.status === "finalizing" ? "paused" : state.active!.status,
      error: fails.length
        ? `${fails.length} failed: ${fails[0]}`
        : `${total} saved — ${state.active!.selected.length - state.active!.savedIds.length} still pending.`,
    });
    toast(`${total} saved so far`, fails.length ? "error" : undefined);
  }
}

// ---------------------------------------------------------------------------
// public actions

export interface StartOptions {
  url: string;
  collection: DlCollection;
  selected: string[];
  autoFinalize: boolean;
  /** App folder for the collection ("" = default Downloads folder). */
  folderName: string;
  /** Folder cover to upload when the folder gets created at finalize time. */
  folderCover?: File | null;
  /** Song cover to upload right after each finalize succeeds (single-song draft). */
  cover?: File | null;
}

export const downloads = {
  /** Start a job. Refuses while another download is fetching/paused/saving. */
  async start(opts: StartOptions): Promise<boolean> {
    const cur = state.active;
    if (starting || resumingJob || (cur && (cur.status === "fetching" || cur.status === "paused" || cur.status === "finalizing"))) {
      toast("Another download is running — pause or finish it first.", "error");
      return false;
    }
    if (opts.selected.length === 0) {
      toast("Select at least one song.", "error");
      return false;
    }
    // Replacing a finished-but-unsaved job. The discard happens only AFTER
    // the new job exists — killing the old one first left a "Ready" panel
    // whose staged files were already gone when dlStart failed.
    stopPoll();
    starting = true;
    let startedId: string | undefined;
    try {
      const { jobId } = await api.dlStart(opts.url, opts.selected, foundSources(opts.collection));
      startedId = jobId;
      const job = await api.dlJob(jobId);
      if (state.active?.jobId !== cur?.jobId) {
        void api.dlDiscard(jobId).catch(() => undefined);
        return false;
      }
      if (cur && cur.jobId !== jobId) {
        void api.dlDiscard(cur.jobId).catch(() => undefined);
        folderCover.delete(cur.jobId);
        songCover.delete(cur.jobId);
      }
      emit({
        active: {
          jobId,
          url: opts.url,
          collection: opts.collection,
          selected: opts.selected,
          autoFinalize: opts.autoFinalize,
          folderName: opts.folderName,
          folderId: null,
          savedIds: [],
          status: "fetching",
          job,
          error: null,
          saveTotal: 0,
          savedCount: 0,
        },
      });
      persist(state.active!);
      if (opts.folderCover) folderCover.set(jobId, opts.folderCover);
      if (opts.cover) songCover.set(jobId, opts.cover);
      ensurePolling();
      return true;
    } catch (e) {
      if (startedId) void api.dlDiscard(startedId).catch(() => undefined);
      toast(e instanceof Error ? e.message : String(e), "error");
      return false;
    } finally {
      starting = false;
    }
  },

  /** Pause: cancel the engine job (finished tracks keep their files). */
  async pause(): Promise<void> {
    const a = state.active;
    if (!a || a.status !== "fetching") return;
    stopPoll();
    try {
      const job = await api.dlCancel(a.jobId);
      // A poll that was already in flight may have resolved `job.finished`
      // and kicked off an auto-finalize while this cancel was on the wire —
      // stomping it to "paused" used to strand a half-finished save.
      if (state.active?.jobId === a.jobId && state.active.status === "fetching") {
        setActive({ job, status: "paused", error: null });
      }
    } catch (e) {
      if (state.active?.jobId === a.jobId && state.active.status === "fetching") {
        setActive({ status: "paused", error: e instanceof Error ? e.message : String(e) });
      }
    }
  },

  /** Resume: re-queue every cancelled/failed track inside the same job. */
  async resume(): Promise<void> {
    const a = state.active;
    if (!a || !a.job || resumingJob || (a.status !== "paused" && a.status !== "ready")) return;
    const retryable = a.job.tracks.filter(
      (t) => (t.status === "cancelled" || t.status === "error") && a.selected.includes(t.id),
    );
    if (retryable.length === 0) {
      // Nothing to re-fetch — the remaining work may just be saving. `job
      // finished` covers a Pause that raced the engine's own completion (all
      // tracks already done): without it, a finished-but-paused job had a dead
      // Resume, a hidden "Save N finished" button, and only Discard left.
      const finished = a.job.finished;
      if ((a.status === "ready" || finished) && a.selected.some((id) => !a.savedIds.includes(id))) {
        void runFinalize();
      } else if (finished && a.selected.every((id) => a.savedIds.includes(id))) {
        setActive({ status: "done", error: null });
      }
      return;
    }
    resumingJob = a.jobId;
    let job = a.job;
    try {
      for (const t of retryable) {
        if (state.active?.jobId !== a.jobId || state.active.status !== a.status) return;
        job = await api.dlRetry(a.jobId, t.id);
      }
      if (state.active?.jobId === a.jobId && state.active.status === a.status) {
        setActive({ job, status: "fetching", error: null });
        ensurePolling();
      }
    } catch (e) {
      if (state.active?.jobId === a.jobId && state.active.status === a.status) {
        setActive({ job, status: job.finished ? "paused" : "fetching", error: e instanceof Error ? e.message : String(e) });
        ensurePolling();
      }
    } finally {
      resumingJob = null;
    }
  },

  /** Save what is already fetched (used while paused, or after finish). */
  saveNow(): void {
    if (!resumingJob) void runFinalize();
  },

  /** Cancel for good and delete the staging folder. */
  async discard(): Promise<void> {
    const a = state.active;
    if (!a) return;
    stopPoll();
    emit({ active: null });
    forget();
    folderCover.delete(a.jobId);
    songCover.delete(a.jobId);
    await api.dlDiscard(a.jobId).catch(() => undefined);
    toast("Download discarded");
  },

  /** Acknowledge the success state. */
  clear(): void {
    stopPoll();
    // Capture before emit(null): dismissing a finished download must also
    // release its folder/song cover Files (a File keeps its blob alive in
    // memory until the page unloads).
    const dismissed = state.active;
    emit({ active: null });
    forget();
    if (dismissed) {
      folderCover.delete(dismissed.jobId);
      songCover.delete(dismissed.jobId);
    }
  },

  /**
   * Fetch one song purely so it can be listened to. Never counted as a
   * download (no badge, no panel), never auto-saved, never persisted.
   * Runs alongside an active download — the engine allows both.
   */
  async startPreview(opts: { url: string; collection: DlCollection; trackId: string }): Promise<boolean> {
    // Serialized: two overlapping calls both awaited dlStart, the later
    // resolution replaced the UI, and the earlier job was never cancelled
    // (its staging folder leaked until TTL). A chain keeps last-click-wins.
    const generation = ++previewGeneration;
    const run = previewStartChain.then(async (): Promise<boolean> => {
      if (generation !== previewGeneration) return false;
      // One listener at a time — replace (and clean up) whatever was playing.
      const old = state.preview;
      if (old) {
        stopPreviewPoll();
        void api.dlDiscard(old.jobId).catch(() => undefined);
        emit({ preview: null });
      }
      let startedId: string | undefined;
      try {
        const { jobId } = await api.dlStart(opts.url, [opts.trackId], foundSources(opts.collection));
        startedId = jobId;
        const job = await api.dlJob(jobId);
        if (generation !== previewGeneration) {
          void api.dlDiscard(jobId).catch(() => undefined);
          return false;
        }
        emit({
          preview: {
            jobId,
            url: opts.url,
            collection: opts.collection,
            trackId: opts.trackId,
            status: "fetching",
            job,
          },
        });
        ensurePreviewPolling();
        return true;
      } catch (e) {
        if (startedId) void api.dlDiscard(startedId).catch(() => undefined);
        if (generation === previewGeneration) toast(e instanceof Error ? e.message : String(e), "error");
        return false;
      }
    });
    previewStartChain = run.catch(() => undefined);
    return run;
  },

  /** Throw the listen-first fetch away (leaving the page, fetching a new one). */
  async discardPreview(): Promise<void> {
    previewGeneration++;
    const p = state.preview;
    if (!p) return;
    stopPreviewPoll();
    emit({ preview: null });
    await api.dlDiscard(p.jobId).catch(() => undefined);
  },

  /**
   * The single song the preview already fetched → save it for real without
   * downloading a second copy (the job is promoted into the active download).
   * Returns false when the preview isn't ready, so the caller can fall back
   * to a normal start.
   */
  async downloadFromPreview(opts: {
    folderName: string;
    collection: DlCollection;
    folderCover?: File | null;
    cover?: File | null;
  }): Promise<boolean> {
    // Same refusal as start(): promoting must not clobber a live session
    // (a lagging storage-event adoption from another tab, or any other
    // caller) — the old job would keep running orphaned and its record was
    // simply overwritten.
    const cur = state.active;
    if (starting || resumingJob || (cur && (cur.status === "fetching" || cur.status === "paused" || cur.status === "finalizing"))) {
      toast("Another download is running — pause or finish it first.", "error");
      return false;
    }
    const p = state.preview;
    if (!p || p.status !== "ready" || !p.job) return false;
    const doneIds = p.job.tracks.filter((t) => t.status === "done").map((t) => t.id);
    if (doneIds.length === 0) return false;
    if (cur && cur.jobId !== p.jobId) {
      void api.dlDiscard(cur.jobId).catch(() => undefined);
      folderCover.delete(cur.jobId);
      songCover.delete(cur.jobId);
    }
    stopPreviewPoll();
    emit({
      preview: null,
      active: {
        jobId: p.jobId,
        url: p.url,
        collection: opts.collection,
        selected: doneIds,
        autoFinalize: true,
        folderName: opts.folderName,
        folderId: null,
        savedIds: [],
        status: "ready",
        job: p.job,
        error: null,
        saveTotal: 0,
        savedCount: 0,
      },
    });
    persist(state.active!);
    if (opts.folderCover) folderCover.set(p.jobId, opts.folderCover);
    if (opts.cover) songCover.set(p.jobId, opts.cover);
    void runFinalize();
    return true;
  },

  /** Restore an interrupted download after a reload (idempotent). */
  async restore(): Promise<void> {
    if (restoreStarted) return;
    restoreStarted = true;
    // localStorage can throw (blocked storage, private mode). A throw here
    // used to escape before `restoring: false`, hiding the header badge for
    // the entire session — including downloads started later.
    let saved: ActiveDownload | null = null;
    try {
      saved = parseActive(localStorage.getItem(KEY));
    } catch {
      saved = null;
    }
    if (!saved) {
      emit({ restoring: false });
      return;
    }
    emit({ active: saved, restoring: false });
    try {
      const job = await api.dlJob(saved.jobId);
      if (state.active?.jobId !== saved.jobId || state.active.status !== saved.status) return;
      setActive({ job }, false);
      if (saved.status === "finalizing") {
        // The finalize loop persisted "finalizing" before the reload; the
        // guard inside runFinalizeBody refuses a record already in that
        // status, so calling it directly deadlocked the session forever
        // ("Saving…" with no progress and no way out but Discard). Reset to
        // a resumable status first — targets are recomputed from savedIds,
        // so nothing is saved twice.
        setActive({ status: "ready", error: null });
        void runFinalize();
      } else if (job.finished) {
        if (saved.autoFinalize) void runFinalize();
        else setActive({ status: "ready" });
      } else if (saved.status === "fetching") {
        ensurePolling();
      }
    } catch {
      if (state.active?.jobId !== saved.jobId || state.active.status !== saved.status) return;
      // The engine restarted or never ran — the job is gone with it.
      emit({ active: null });
      forget();
      toast("The interrupted download could not be resumed.", "error");
    }
  },
};

// ---------------------------------------------------------------------------
// Unload + cross-tab safety

/**
 * Reload/close with a preview in flight: the page is going away, so cancel the
 * throwaway job with a keepalive POST (a plain fetch would be cut off with the
 * document). The ACTIVE download is deliberately not touched here — it is
 * persisted and resumes on the next load.
 */
window.addEventListener("pagehide", () => {
  previewGeneration++;
  const p = state.preview;
  if (!p) return;
  stopPreviewPoll();
  try {
    fetch(`/api/download/job/${p.jobId}/discard`, { method: "POST", keepalive: true });
  } catch {
    /* dying page — the engine's TTL sweeper is the backstop */
  }
});

/**
 * Another tab changed the persisted download (started / paused / saved /
 * dismissed). Adopt it instead of holding a stale view — without this a second
 * tab still showed "idle" and its Download button would start a competing job.
 * Only mirrored here: the tab that WROTE the state owns the polling and the
 * finalize loop (the Web Lock above arbitrates those), so this listener never
 * persists anything and cannot echo back into the other tab.
 */
window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  if (e.newValue === null) {
    stopPoll();
    emit({ active: null });
    return;
  }
  const saved = parseActive(e.newValue);
  if (!saved) return;
  stopPoll();
  emit({ active: saved });
  void (async () => {
    try {
      const job = await api.dlJob(saved.jobId);
      if (state.active?.jobId !== saved.jobId || state.active.status !== saved.status) return;
      setActive({ job }, false);
      if (saved.status === "fetching" && !job.finished) ensurePolling();
    } catch {
      /* the owning tab reports engine loss; nothing to do here */
    }
  })();
});

// ---------------------------------------------------------------------------
// React binding

export function useDownloads(): StoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state,
  );
}

/** Derived progress for the sidebar badge / active panel. */
export function downloadProgress(a: ActiveDownload | null): {
  total: number;
  done: number;
  percent: number;
} {
  if (!a?.job) return { total: a?.selected.length ?? 0, done: 0, percent: 0 };
  const total = a.job.total;
  const done = a.job.tracks.filter(
    (t) => t.status === "done" || a.savedIds.includes(t.id),
  ).length;
  const percent =
    a.status === "finalizing"
      ? a.saveTotal > 0
        ? Math.round((a.savedCount / a.saveTotal) * 100)
        : 0
      : total > 0
        ? Math.round(
            (a.job.tracks.reduce((s, t) => {
              if (["done", "error", "cancelled"].includes(t.status)) return s + 1;
              return s + Math.min(1, Math.max(0, t.progress || 0));
            }, 0) /
              total) *
              100,
          )
        : 0;
  return { total, done, percent: Math.min(100, percent) };
}
