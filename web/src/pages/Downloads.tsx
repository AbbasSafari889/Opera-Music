import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { downloadProgress, downloads, useDownloads } from "../downloadStore";
import { CoverPicker } from "../components/CoverPicker";
import { ProgressBar } from "../components/ProgressBar";
import { ProgressRing } from "../components/ProgressRing";
import { EmptyState, ErrorState } from "../components/States";
import { formatTime } from "../components/format";
import {
  AlertCircleIcon,
  CheckCircleIcon,
  DownloadIcon,
  FolderIcon,
  MusicNoteIcon,
  PauseIcon,
  PlayIcon,
  TrashIcon,
} from "../components/icons";
import { previewUrl } from "../types";
import type { DlCollection, DlTrack } from "../types";
import { useApp } from "../state/AppContext";
import { player } from "../audio/player";

/**
 * Download page — draft a link, listen first, save into a folder.
 *
 * Two independent streams live here, kept apart on purpose in the store:
 *   • the **active download** (top panel + header bubble) — persistent,
 *     pausable, counted;
 *   • a **preview** (this page only) — a throwaway listen to confirm a song,
 *     never counted, never auto-saved.
 * The whole page scrolls as one (`page-scroll`); the track list is not its
 * own scroll box.
 */

const KIND_LABEL: Record<string, string> = {
  track: "Song",
  album: "Album",
  playlist: "Playlist",
};

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function providerOf(url: string): string {
  const u = url.toLowerCase();
  if (u.includes("spotify")) return "Spotify";
  if (u.includes("deezer")) return "Deezer";
  if (u.includes("apple.com")) return "Apple Music";
  if (u.includes("soundcloud")) return "SoundCloud";
  if (u.includes("youtu")) return "YouTube";
  return "Link";
}

function statusWord(status: string): string {
  switch (status) {
    case "fetching":
      return "Downloading";
    case "paused":
      return "Paused";
    case "finalizing":
      return "Saving";
    case "ready":
      return "Ready";
    case "done":
      return "Finished";
    default:
      return status;
  }
}

export function Downloads() {
  const { openFolder, volume } = useApp();
  const { active, preview } = useDownloads();

  // ---- draft (the link being prepared) ----
  const [url, setUrl] = useState("");
  const [resolving, setResolving] = useState(false);
  const [collection, setCollection] = useState<DlCollection | null>(null);
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [folderName, setFolderName] = useState("");
  const [folderCoverFile, setFolderCoverFile] = useState<File | null>(null);
  const [folderCoverUrl, setFolderCoverUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);

  // ---- preview player (follows the preview stream, not the download) ----
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Last element the ref-callback saw. React nulls audioRef the instant the
  // <audio> unmounts — and a DETACHED element keeps playing — so stopAudio()
  // falls back to this handle to guarantee the stream is actually released.
  const lastAudioEl = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const coverUrlRef = useRef<string | null>(null);
  const folderCoverUrlRef = useRef<string | null>(null);

  const stopAudio = useCallback(() => {
    const a = audioRef.current ?? lastAudioEl.current;
    if (!a) return;
    a.pause();
    a.removeAttribute("src");
    a.load();
    setPlaying(false);
    setPos(0);
    setDur(0);
  }, []);

  // A preview is a second <audio>; starting the main player must not leave it
  // playing underneath (the reverse is handled by the preview's onPlay).
  useEffect(() => player.subscribe((e) => {
    if (e.type === "play") audioRef.current?.pause();
  }), []);

  const setAudioEl = useCallback(
    (el: HTMLAudioElement | null) => {
      audioRef.current = el;
      if (el) {
        lastAudioEl.current = el;
        el.volume = volume;
      }
    },
    [volume],
  );

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);

  const trackCount = collection?.tracks.length ?? 0;
  const single = collection !== null && trackCount === 1;
  const track: DlTrack | null = single ? collection!.tracks[0] : null;
  const provider = providerOf(url);
  const downloadBusy =
    active?.status === "fetching" || active?.status === "finalizing" || resolving;
  const previewBusy = preview?.status === "fetching";

  const previewTrack = preview
    ? preview.collection.tracks.find((t) => t.id === preview.trackId)
    : undefined;
  const previewReady = preview?.status === "ready";
  const previewInThisDraft =
    preview !== null && collection !== null && preview.url === url.trim();
  const activeInThisDraft =
    active !== null && collection !== null && active.url === url.trim();

  const progress = downloadProgress(active);
  const unsavedDone = active?.job
    ? active.job.tracks.filter(
        (t) => t.status === "done" && active.selected.includes(t.id) && !active.savedIds.includes(t.id),
      ).length
    : 0;
  const retryableCount = active?.job
    ? active.job.tracks.filter(
        (t) => (t.status === "cancelled" || t.status === "error") && active.selected.includes(t.id),
      ).length
    : 0;

  // Tracks the find phase could not locate: red, never selectable, excluded
  // from every download action. The rest are downloadable now (found) or will
  // be searched during download (pending) — both fine to select.
  const missingCount = collection ? collection.tracks.filter((t) => !!t.find_error).length : 0;
  const selectableCount = trackCount - missingCount;
  const nothingToDownload = collection !== null && trackCount > 0 && selectableCount === 0;

  /** Combined row state: the download job if it covers this draft, else preview. */
  const stateOf = (id: string) =>
    (activeInThisDraft ? active?.job?.tracks.find((t) => t.id === id) : undefined) ??
    (previewInThisDraft ? preview?.job?.tracks.find((t) => t.id === id) : undefined);

  // Engine status: fetched on mount AND after every resolve attempt. The
  // banner used to load exactly once, so a spawn failure discovered when the
  // user first pressed Fetch (or a recovered engine) stayed stale until the
  // page was remounted.
  useEffect(() => {
    api
      .dlEngine()
      .then((s) => setEngineError(s.error || null))
      .catch(() => undefined);
  }, [resolving]);

  useEffect(() => {
    return () => {
      if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
      if (folderCoverUrlRef.current) URL.revokeObjectURL(folderCoverUrlRef.current);
      // A detached <audio> KEEPS PLAYING: leaving the page must stop it
      // explicitly (audioRef is already null here — stopAudio falls back to
      // the last-seen element). A preview is also scoped to this page:
      // leaving (or reloading) cancels the throwaway job and wipes its staged
      // file. Without the discard the file sat in data/unstream-jobs with no
      // reference to it anywhere — nothing else knew it existed.
      stopAudio();
      void downloads.discardPreview();
    };
  }, [stopAudio]);

  const resetDraft = useCallback(() => {
    if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
    if (folderCoverUrlRef.current) URL.revokeObjectURL(folderCoverUrlRef.current);
    coverUrlRef.current = null;
    folderCoverUrlRef.current = null;
    void downloads.discardPreview();
    setUrl("");
    setCollection(null);
    setTitle("");
    setArtist("");
    setCoverFile(null);
    setCoverUrl(null);
    setSelected(new Set());
    setFolderName("");
    setFolderCoverFile(null);
    setFolderCoverUrl(null);
    setError(null);
  }, []);

  const resolve = useCallback(async () => {
    const link = url.trim();
    if (!link) return;
    setResolving(true);
    setError(null);
    void downloads.discardPreview();
    // A new draft must not inherit the previous draft's picks: the cover
    // chosen for an earlier single song (or its folder cover) used to ride
    // into the NEXT resolve and be uploaded onto every track of the new
    // collection.
    if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
    if (folderCoverUrlRef.current) URL.revokeObjectURL(folderCoverUrlRef.current);
    coverUrlRef.current = null;
    folderCoverUrlRef.current = null;
    setCoverFile(null);
    setCoverUrl(null);
    setFolderCoverFile(null);
    setFolderCoverUrl(null);
    setTitle("");
    setArtist("");
    try {
      const raw = await api.dlResolve(link);
      // Deduplicate repeated track IDs in a playlist so UI selection, React keys,
      // and engine jobs.start() stay 1:1.
      const seenIds = new Set<string>();
      const c: DlCollection = {
        ...raw,
        tracks: raw.tracks.filter((t) => {
          if (seenIds.has(t.id)) return false;
          seenIds.add(t.id);
          return true;
        }),
      };
      setCollection(c);
      // Missing tracks start (and stay) unselected — the checkbox is disabled
      // for them, so they can never ride along into a download.
      setSelected(new Set(c.tracks.filter((t) => !t.find_error).map((t) => t.id)));
      // Collections default to their own folder; single songs use Downloads.
      setFolderName(c.tracks.length > 1 ? c.name : "");
      if (c.tracks.length === 1) {
        setTitle(c.tracks[0].title);
        setArtist(c.owner || c.tracks[0].artists.join(", ") || "Unknown");
        if (c.tracks[0].find_error) {
          setError(`No downloadable copy of this song was found: ${c.tracks[0].find_error}`);
        }
      }
      if (c.tracks.length === 0) setError("This link has no tracks to download.");
    } catch (e) {
      setError(errMsg(e));
      setCollection(null);
      setSelected(new Set());
    } finally {
      setResolving(false);
    }
  }, [url]);

  const toggleSelected = useCallback(
    (id: string) => {
      // Belt for the disabled checkbox: a missing track can never be selected.
      if (collection?.tracks.find((t) => t.id === id)?.find_error) return;
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [collection],
  );

  const pickFolderCover = useCallback((file: File) => {
    if (folderCoverUrlRef.current) URL.revokeObjectURL(folderCoverUrlRef.current);
    const next = URL.createObjectURL(file);
    folderCoverUrlRef.current = next;
    setFolderCoverFile(file);
    setFolderCoverUrl(next);
  }, []);

  const pickCover = useCallback((file: File) => {
    if (coverUrlRef.current) URL.revokeObjectURL(coverUrlRef.current);
    const next = URL.createObjectURL(file);
    coverUrlRef.current = next;
    setCoverFile(file);
    setCoverUrl(next);
  }, []);

  /**
   * Row ▶ — a pure listen: fetch just this song as a preview. It never counts
   * as a download; the real save only happens via a Download button.
   */
  const previewOne = useCallback(
    async (t: DlTrack) => {
      if (resolving || previewBusy || t.find_error) return;
      setError(null);
      const ok = await downloads.startPreview({
        url: url.trim(),
        collection: collection!,
        trackId: t.id,
      });
      if (!ok) setError("Could not start the preview.");
    },
    [resolving, previewBusy, url, collection],
  );

  /** ⤓ on a row: save just this track (into the collection's folder). */
  const downloadOne = useCallback(
    async (t: DlTrack) => {
      if (downloadBusy || t.find_error) return;
      const ok = await downloads.start({
        url: url.trim(),
        collection: collection!,
        selected: [t.id],
        autoFinalize: true,
        folderName: folderName.trim(),
        folderCover: folderCoverFile,
        cover: coverFile,
      });
      if (ok) setError(null);
    },
    [downloadBusy, url, collection, folderName, folderCoverFile, coverFile],
  );

  /** Primary button — the whole album/playlist (or the single song). */
  const downloadAll = useCallback(async () => {
    if (!collection) return;
    if (single && track) {
      if (track.find_error) {
        setError(`No downloadable copy of this song was found: ${track.find_error}`);
        return;
      }
      const t = title.trim();
      const a = artist.trim();
      if (!t || !a) {
        setError("A title and an artist are required.");
        return;
      }
      const edited = { ...collection, name: t, owner: a, tracks: [{ ...track, title: t, artists: [a] }] };
      // The preview already fetched it — promote that file instead of
      // downloading a second copy.
      if (
        previewReady &&
        previewInThisDraft &&
        active === null &&
        preview?.job?.tracks.find((x) => x.id === track.id)?.status === "done"
      ) {
        // Release the file handle BEFORE finalize: the store renames the
        // staged file, which fails on Windows while <audio> still reads it.
        stopAudio();
        const promoted = await downloads.downloadFromPreview({
          folderName: "",
          collection: edited,
          cover: coverFile,
        });
        if (promoted) {
          setError(null);
          return;
        }
      }
      const ok = await downloads.start({
        url: url.trim(),
        collection: edited,
        selected: [track.id],
        autoFinalize: true,
        folderName: "",
        folderCover: null,
        cover: coverFile,
      });
      if (ok) setError(null);
      return;
    }
    // Missing tracks are never part of the download — "all" means all that
    // actually exist somewhere.
    const ids = collection.tracks.filter((t) => !t.find_error).map((t) => t.id);
    if (ids.length === 0) {
      setError("None of these tracks have a downloadable copy.");
      return;
    }
    const ok = await downloads.start({
      url: url.trim(),
      collection,
      selected: ids,
      autoFinalize: true,
      folderName: folderName.trim(),
      folderCover: folderCoverFile,
      cover: coverFile,
    });
    if (ok) setError(null);
  }, [collection, single, track, title, artist, previewReady, previewInThisDraft, active, preview, url, folderName, folderCoverFile, coverFile, stopAudio]);

  /** Ghost button — only the ticked subset. */
  const downloadSelected = useCallback(async () => {
    if (!collection || single) return;
    const ids = collection.tracks
      .filter((t) => selected.has(t.id) && !t.find_error)
      .map((t) => t.id);
    if (ids.length === 0) {
      setError("Select at least one song.");
      return;
    }
    const ok = await downloads.start({
      url: url.trim(),
      collection,
      selected: ids,
      autoFinalize: true,
      folderName: folderName.trim(),
      folderCover: folderCoverFile,
      cover: coverFile,
    });
    if (ok) setError(null);
  }, [collection, single, selected, url, folderName, folderCoverFile, coverFile]);

  // A preview file must be released before anything moves it (Windows rename
  // fails on an open file). Keyed on the same condition that MOUNTS the
  // element: when preview ends OR the draft no longer matches (URL edited),
  // the <audio> unmounts — audioRef is already null by the time this effect
  // runs, so stopAudio() uses the last-seen handle to actually stop it.
  const audioMounted = !!(previewReady && previewInThisDraft && previewTrack);
  useEffect(() => {
    if (!audioMounted) stopAudio();
  }, [audioMounted, stopAudio]);

  const togglePreview = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => undefined);
    else a.pause();
  }, []);

  const draftCover = coverUrl ?? collection?.cover_url ?? null;
  const totalSeconds = collection
    ? collection.tracks.reduce((s, t) => s + (t.duration_ms || 0), 0) / 1000
    : 0;
  const kindWord = (KIND_LABEL[collection?.kind ?? "track"] ?? "link").toLowerCase();

  return (
    <div className="page dl-page">
      <div className="page-scroll">
        <div className="page-header">
          <div className="page-header-row">
            <h1>Download</h1>
          </div>
          <p>
            Paste a link — a song, album or playlist from Spotify, Deezer, Apple Music or
            SoundCloud — listen to it first, then save it into your library.
          </p>
        </div>

        {engineError && <ErrorState message={engineError} />}

        <div className="scan-row dl-urlbar">
          <input
            type="url"
            placeholder="https://open.spotify.com/album/…  ·  https://www.youtube.com/watch?v=…"
            value={url}
            aria-label="Link to a song, album or playlist"
            disabled={resolving}
            onChange={(e) => {
              const next = e.target.value;
              if (next.trim() !== url.trim()) {
                setCollection(null);
                setError(null);
                void downloads.discardPreview();
              }
              setUrl(next);
            }}
            onKeyDown={(e) => e.key === "Enter" && !resolving && void resolve()}
          />
          <button
            type="button"
            className="btn primary"
            disabled={resolving || !url.trim()}
            onClick={() => void resolve()}
          >
            {resolving ? "Fetching…" : "Fetch"}
          </button>
          {collection && !downloadBusy && (
            <button type="button" className="btn ghost" onClick={resetDraft}>
              Clear
            </button>
          )}
        </div>

        {error && <ErrorState message={error} />}

        {/* ================= active download (global store) ================= */}
        {active && (
          <section className="card dl-active" aria-live="polite">
            <div className="dl-active-main">
              <ProgressRing
                value={progress.percent / 100}
                size={76}
                label={`${progress.percent}%`}
                ariaLabel={`${progress.done} of ${progress.total} songs downloaded`}
              />
              <div className="dl-active-info">
                <div className="dl-meta">
                  <span className={`dl-chip ${active.status}`}>
                    {statusWord(active.status)}
                  </span>
                  <span>{providerOf(active.url)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{KIND_LABEL[active.collection.kind] ?? "Link"}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {active.status === "finalizing"
                      ? `${active.savedCount}/${active.saveTotal} saved`
                      : `${progress.done}/${progress.total} downloaded`}
                  </span>
                  {active.folderName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="dl-active-folder">
                        <FolderIcon size={14} /> {active.folderName}
                      </span>
                    </>
                  )}
                </div>
                <div className="dl-active-name">{active.collection.name}</div>
                {active.collection.owner && (
                  <div className="dl-owner">by {active.collection.owner}</div>
                )}
                {active.error && <p className="dl-active-error">{active.error}</p>}
              </div>
            </div>

            <div className="dl-active-controls">
              {active.status === "fetching" && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => void downloads.pause()}
                >
                  <PauseIcon size={15} />
                  Pause
                </button>
              )}
              {(active.status === "paused" || active.status === "ready") && retryableCount > 0 && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void downloads.resume()}
                >
                  <PlayIcon size={15} />
                  Resume
                </button>
              )}
              {(active.status === "paused" || active.status === "ready") && unsavedDone > 0 && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => downloads.saveNow()}
                >
                  Save {unsavedDone} finished
                </button>
              )}
              {active.status !== "finalizing" && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => {
                    // Finished already → just hide the panel; still running →
                    // cancel and wipe the staging folder for good.
                    if (active.status === "done") downloads.clear();
                    else void downloads.discard();
                  }}
                >
                  <TrashIcon size={15} />
                  {active.status === "done" ? "Dismiss" : "Discard"}
                </button>
              )}
              {active.status === "done" && active.folderId !== null && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    openFolder(active.folderId!);
                    downloads.clear();
                  }}
                >
                  <FolderIcon size={15} />
                  Open folder
                </button>
              )}
            </div>
          </section>
        )}

        {/* ================= draft ================= */}
        {collection && trackCount === 0 && !error && (
          <EmptyState message="This link has no tracks to download." />
        )}

        {collection && trackCount > 0 && (
          <section className={`card dl-card ${downloadBusy ? "is-busy" : ""}`}>
            <div className="dl-main">
              <div className="dl-cover">
                {draftCover ? (
                  <img
                    src={draftCover}
                    alt=""
                    onError={(e) => (e.currentTarget.style.display = "none")}
                  />
                ) : (
                  <MusicNoteIcon size={42} />
                )}
              </div>

              <div className="dl-info">
                <div className="dl-meta">
                  <span className="dl-chip">{provider}</span>
                  <span className="dl-chip">{KIND_LABEL[collection.kind] ?? "Link"}</span>
                  <span>
                    {trackCount} song{trackCount === 1 ? "" : "s"}
                  </span>
                  {trackCount > 1 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatTime(totalSeconds)}</span>
                    </>
                  )}
                  {single && track?.source_url && (
                    <>
                      <span aria-hidden="true">·</span>
                      <a href={track.source_url} target="_blank" rel="noreferrer noopener">
                        Open link
                      </a>
                    </>
                  )}
                </div>

                {single ? (
                  <>
                    <div className="dl-fields">
                      <div className="dl-field">
                        <label htmlFor="dl-title">Title</label>
                        <input
                          id="dl-title"
                          type="text"
                          value={title}
                          maxLength={300}
                          disabled={downloadBusy}
                          onChange={(e) => setTitle(e.target.value)}
                        />
                      </div>
                      <div className="dl-field">
                        <label htmlFor="dl-artist">Artist</label>
                        <input
                          id="dl-artist"
                          type="text"
                          value={artist}
                          maxLength={300}
                          disabled={downloadBusy}
                          onChange={(e) => setArtist(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="dl-cover-row">
                      <CoverPicker onPick={pickCover} />
                      {coverFile && (
                        <>
                          <span className="hint">{coverFile.name}</span>
                          <button
                            type="button"
                            className="btn ghost"
                            onClick={() => {
                              if (coverUrlRef.current)
                                URL.revokeObjectURL(coverUrlRef.current);
                              coverUrlRef.current = null;
                              setCoverFile(null);
                              setCoverUrl(null);
                            }}
                          >
                            Use original cover
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="dl-name">{collection.name}</div>
                    {collection.owner && <div className="dl-owner">by {collection.owner}</div>}

                    {/* Where these songs will live */}
                    <div className="dl-folder-bar">
                      <FolderIcon size={16} />
                      {folderCoverUrl && (
                        <img className="dl-folder-thumb" src={folderCoverUrl} alt="" />
                      )}
                      <input
                        type="text"
                        className="dl-folder-name"
                        value={folderName}
                        placeholder="Folder name for this album / playlist"
                        aria-label="Folder name"
                        disabled={downloadBusy}
                        maxLength={120}
                        onChange={(e) => setFolderName(e.target.value)}
                      />
                      <CoverPicker onPick={pickFolderCover}>
                        <span className="cover-picker-chip">
                          {folderCoverFile ? "Folder cover set" : "Folder cover"}
                        </span>
                      </CoverPicker>
                      {folderCoverFile && (
                        <button
                          type="button"
                          className="btn ghost"
                          onClick={() => {
                            if (folderCoverUrlRef.current)
                              URL.revokeObjectURL(folderCoverUrlRef.current);
                            folderCoverUrlRef.current = null;
                            setFolderCoverFile(null);
                            setFolderCoverUrl(null);
                          }}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <p className="hint dl-folder-hint">
                      {folderName.trim()
                        ? `Songs are saved into "${folderName.trim()}" — rename any time before saving.`
                        : "No folder name — songs go to your Downloads folder."}
                    </p>
                  </>
                )}
              </div>
            </div>

            {/* track list (collections) */}
            {trackCount > 1 && (
              <>
                <div className="dl-toolbar">
                  <div className="dl-select">
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={downloadBusy}
                      onClick={() =>
                        setSelected(
                          new Set(
                            collection.tracks.filter((t) => !t.find_error).map((t) => t.id),
                          ),
                        )
                      }
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={downloadBusy}
                      onClick={() => setSelected(new Set())}
                    >
                      None
                    </button>
                    <span className="hint">
                      {selected.size} of {selectableCount} selected
                    </span>
                    {missingCount > 0 && (
                      <span className="hint dl-missing-count" title="No downloadable copy exists for these tracks">
                        ✕ {missingCount} not found
                      </span>
                    )}
                  </div>
                  <span className="hint">
                    {formatTime(
                      collection.tracks
                        .filter((t) => selected.has(t.id))
                        .reduce((s, t) => s + (t.duration_ms || 0), 0) / 1000,
                    )}
                  </span>
                </div>

                <ul className="dl-tracks" role="list">
                  {collection.tracks.map((t, i) => {
                    const st = stateOf(t.id);
                    const isChecked = selected.has(t.id);
                    const isSaved = activeInThisDraft && active?.savedIds.includes(t.id);
                    const missing = !!t.find_error;
                    return (
                      <li
                        key={t.id}
                        className={`dl-track ${st?.status === "error" ? "is-error" : ""} ${
                          missing ? "is-missing" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="dl-check"
                          checked={isChecked}
                          disabled={downloadBusy || missing}
                          aria-label={missing ? `${t.title} — not found` : `Select ${t.title}`}
                          onChange={() => toggleSelected(t.id)}
                        />
                        <span className="dl-track-no">
                          <span className="no-num">{i + 1}</span>
                          <button
                            type="button"
                            className="dl-play-sm dl-play-hover"
                            aria-label={`Preview ${t.title}`}
                            disabled={resolving || previewBusy || missing}
                            onClick={() => void previewOne(t)}
                          >
                            <PlayIcon size={13} />
                          </button>
                        </span>
                        <span className="dl-track-title">{t.title}</span>
                        <span className="dl-track-artist">{t.artists.join(", ")}</span>
                        <span className="dl-track-dur">
                          {formatTime((t.duration_ms || 0) / 1000)}
                        </span>
                        <span
                          className="dl-track-state"
                          title={missing ? t.find_error! : (st?.error ?? undefined)}
                        >
                          {missing && <AlertCircleIcon size={15} />}
                          {!missing && isSaved && <CheckCircleIcon size={15} />}
                          {!missing && !isSaved && st?.status === "done" && (
                            <CheckCircleIcon size={15} />
                          )}
                          {!missing && st?.status === "error" && !isSaved && (
                            <AlertCircleIcon size={15} />
                          )}
                          {previewBusy && preview?.trackId === t.id && (
                            <span className="dl-track-listening">preparing…</span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="dl-play-sm"
                          aria-label={`Download ${t.title}`}
                          disabled={downloadBusy || isSaved || missing}
                          title={missing ? "No downloadable copy found" : "Download this song"}
                          onClick={() => void downloadOne(t)}
                        >
                          <DownloadIcon size={14} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}

            {/* actions */}
            <div className="dl-actions">
              {single && (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={resolving || previewBusy || !!track?.find_error}
                  onClick={() => track && void previewOne(track)}
                >
                  <PlayIcon size={16} />
                  {previewBusy ? "Preparing…" : "Preview"}
                </button>
              )}
              <button
                type="button"
                className="btn primary"
                disabled={downloadBusy || nothingToDownload}
                onClick={() => void downloadAll()}
              >
                <DownloadIcon size={16} />
                {active?.status === "fetching"
                  ? "Downloading…"
                  : active?.status === "finalizing"
                    ? "Saving…"
                    : single
                      ? "Download"
                      : `Download ${kindWord} (${selectableCount})`}
              </button>
              {!single && selected.size > 0 && selected.size < selectableCount && (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={downloadBusy}
                  onClick={() => void downloadSelected()}
                >
                  Download selected ({selected.size})
                </button>
              )}
              {trackCount > 1 && (
                <span className="hint">▶ listens first · ⤓ saves just that row</span>
              )}
            </div>

            {/* preview player — lives with the draft, never in the download panel */}
            {previewReady && previewInThisDraft && previewTrack && (
              <>
                <div className="dl-player">
                  <button
                    type="button"
                    className="dl-play"
                    aria-label={playing ? "Pause preview" : "Play preview"}
                    onClick={togglePreview}
                  >
                    {playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
                  </button>
                  <div className="dl-player-meta">
                    <span className="dl-player-title">{previewTrack.title}</span>
                    <span className="dl-player-artist">
                      {previewTrack.artists.join(", ")}
                    </span>
                  </div>
                  <ProgressBar
                    currentTime={pos}
                    duration={dur}
                    onSeek={(t) => {
                      if (audioRef.current) audioRef.current.currentTime = t;
                    }}
                  />
                  <span className="hint">listening only — not saved yet</span>
                </div>
                <audio
                  ref={setAudioEl}
                  src={previewUrl(preview.jobId, preview.trackId)}
                  preload="metadata"
                  onLoadedMetadata={(e) => setDur(e.currentTarget.duration)}
                  onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)}
                  onPlay={() => {
                    player.pause();
                    setPlaying(true);
                  }}
                  onPause={() => setPlaying(false)}
                  onEnded={() => setPlaying(false)}
                />
              </>
            )}
          </section>
        )}

        {/* ================= idle hero ================= */}
        {!collection && !active && !error && !engineError && (
          <div className="card dl-hero">
            <div className="dl-hero-icon">
              <DownloadIcon size={30} />
            </div>
            <div className="dl-hero-body">
              <h2>Turn links into library songs</h2>
              <ul className="dl-hero-list">
                <li>
                  <PlayIcon size={15} /> Listen first — a preview never counts as a download
                </li>
                <li>
                  <FolderIcon size={15} /> Albums &amp; playlists save into their own folder,
                  with its cover
                </li>
                <li>
                  <CheckCircleIcon size={15} /> Artist and artwork come from the source —
                  Spotify, Deezer, Apple Music, SoundCloud or YouTube
                </li>
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
