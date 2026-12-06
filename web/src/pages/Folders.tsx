import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { coverVersion, onCovers, onFolders, onSongs } from "../live";
import { folderCoverUrl, coverUrl } from "../types";
import type { AppFolder, FolderNode, Song } from "../types";
import { SongList, songIdFromDrag } from "../components/SongList";
import { isSongDrag } from "../drag";
import { CoverArt, DefaultCover } from "../components/CoverArt";
import { CoverPicker } from "../components/CoverPicker";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FolderIcon,
  ImageIcon,
  InboxIcon,
  LibraryIcon,
  PlayIcon,
  XMarkIcon,
} from "../components/icons";
import { useApp } from "../state/AppContext";
import { usePaginatedSongs } from "../hooks/usePaginatedSongs";
import { useReducedMotion } from "../hooks/useReducedMotion";
import { usePageVisible } from "../hooks/usePageVisible";
import { useVideoActivity } from "../hooks/useVideoActivity";
import { toast } from "../toast";
import { EmptyState, ErrorState, SkeletonRows } from "../components/States";

type View =
  | { kind: "grid" }
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "folder"; id: number };

function CollageVideo({
  src,
  reduced,
  pageVisible,
  gamingMode,
}: {
  src: string;
  reduced: boolean;
  pageVisible: boolean;
  gamingMode: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  useVideoActivity(videoRef, !reduced, pageVisible);
  if (gamingMode && !pageVisible) return null;
  return (
    <video
      ref={videoRef}
      className="collage-img"
      src={src}
      autoPlay={!reduced}
      muted
      loop={!reduced}
      playsInline
      preload={reduced ? "metadata" : "auto"}
      onError={(e) => ((e.target as HTMLVideoElement).style.opacity = "0")}
    />
  );
}

function CollageCover({ songs, size = 160 }: { songs: Song[]; size?: number }) {
  const picks = songs.slice(0, 4);
  const cell = size / 2;
  const { gamingMode } = useApp();
  const pageVisible = usePageVisible();
  // Up to four looping MP4s per card is a lot of motion and decoding; honour
  // the same preference CoverArt does and sit on the first frame.
  const reduced = useReducedMotion() || gamingMode;
  // Re-render trigger only: the actual key comes from coverVersion(url), so a
  // cover replaced elsewhere doesn't invalidate this cell's URL.
  const [, setTick] = useState(0);
  useEffect(() => onCovers(() => setTick((t) => t + 1)), []);

  // No songs to collage → a quiet folder glyph instead of a generic placeholder.
  if (picks.length === 0) {
    return (
      <span className="folder-fallback">
        <FolderIcon size={Math.round(size * 0.3)} />
      </span>
    );
  }
  return (
    <div className="collage">
      {picks.map((s) => {
        const rev = coverVersion(coverUrl(s.id));
        // Default note underneath each cell: a song with no cover fades its
        // img out and shows this instead of leaving a blank hole.
        // The key includes the cover revision: a 404 sets an imperative
        // opacity:0 that React never clears, so the cell stayed invisible even
        // after the song GOT a cover — a new key remounts a fresh <img>.
        return (
          <span key={`${s.id}-${rev}`} className="collage-cell">
            <DefaultCover size={cell} />
            {s.coverVideo ? (
              <CollageVideo
                src={`${coverUrl(s.id)}?v=${rev}`}
                reduced={reduced}
                pageVisible={pageVisible}
                gamingMode={gamingMode}
              />
            ) : (
              <img
                className="collage-img"
                src={`${coverUrl(s.id)}?v=${rev}`}
                alt=""
                loading="lazy"
                onError={(e) => ((e.target as HTMLImageElement).style.opacity = "0")}
              />
            )}
          </span>
        );
      })}
    </div>
  );
}

export function Folders() {
  const { folderFocus, setFolderFocus, playQueue } = useApp();
  const [view, setView] = useState<View>({ kind: "grid" });
  const [roots, setRoots] = useState<FolderNode[]>([]);
  const [children, setChildren] = useState<AppFolder[]>([]);
  const [path, setPath] = useState<AppFolder[]>([]);
  /** Up to 4 songs per folder, for the 2×2 collage — see loadCollages. */
  const [collages, setCollages] = useState<Record<number, Song[]>>({});
  /** True library-wide count of songs with no folder (NOT capped by a fetch). */
  const [noneCount, setNoneCount] = useState(0);
  const [dropTarget, setDropTarget] = useState<number | "none" | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  /** Folder being renamed inline (replaces the native `prompt()` dialog). */
  const [renaming, setRenaming] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const refreshTree = useCallback(
    () =>
      api
        .getFolderTree()
        .then(({ tree }) => setRoots(tree))
        .catch(() => undefined),
    [],
  );

  /**
   * Fetch a 4-song sample per folder for its collage — ONE batched request.
   * It used to pull `listSongs({ limit: 2000 })` once and slice it (folders
   * past row 2000 rendered empty collages), then one request per folder
   * (50 folders = 50 round trips on every refresh).
   */
  const loadCollages = useCallback((ids: number[]) => {
    if (ids.length === 0) return;
    void api
      .getFolderCollages(ids)
      .then((collages) => {
        setCollages((prev) => ({ ...prev, ...collages }));
      })
      .catch(() => undefined);
  }, []);

  /** The Unorganized tile's true count — refreshed on every library change. */
  const loadNoneCount = useCallback(() => {
    // limit=0 → no rows, but count=1 still returns the true total.
    api
      .listSongs({ appFolderId: null, limit: 0, count: true })
      .then((r) => setNoneCount(r.total ?? 0))
      .catch(() => undefined);
  }, []);

  // Root folders + the unorganized count.
  useEffect(() => {
    void refreshTree();
    loadNoneCount();
  }, [refreshTree, loadNoneCount]);

  // Live: scans, folder moves and imports repaint the count too — it used to
  // be fetched once on mount and went stale the moment anything changed.
  useEffect(
    () => {
      const offSongs = onSongs(loadNoneCount);
      const offFolders = onFolders(loadNoneCount);
      return () => {
        offSongs();
        offFolders();
      };
    },
    [loadNoneCount],
  );

  // Sample the root folders once the tree is known.
  useEffect(() => {
    loadCollages(roots.map((f) => f.id));
  }, [roots, loadCollages]);

  // Navigate to a folder when requested from the sidebar.
  useEffect(() => {
    if (folderFocus !== null) {
      setView({ kind: "folder", id: folderFocus });
      setFolderFocus(null);
    }
  }, [folderFocus, setFolderFocus]);

  // Composer state belongs to the view that opened it: carrying `creating`/
  // `newName`/`renaming` across a navigation used to show a stray subfolder
  // input in the new collection (or a dead "+ Subfolder" button while a
  // rename input existed for a folder that is no longer open).
  useEffect(() => {
    setCreating(false);
    setNewName("");
    setRenaming(null);
  }, [view]);

  // For the collection view, load breadcrumb path + child folders.
  useEffect(() => {
    if (view.kind !== "folder") return;
    // Drop the PREVIOUS folder's chain and children immediately: rendering them
    // under the new title offered links into unrelated folders.
    let cancelled = false;
    setPath([]);
    setChildren([]);
    const load = () => {
      api
        .getFolderPath(view.id)
        .then(({ path }) => {
          if (!cancelled) setPath(path);
        })
        .catch(() => {
          if (!cancelled) setPath([]);
        });
      api
        .listFolderChildren(view.id)
        .then(({ folders }) => {
          if (cancelled) return;
          setChildren(folders);
          // The OPEN folder needs its collage sample too — it only used to be
          // fetched while it sat in a grid as a root/child card, so a coverless
          // nested folder opened from the sidebar rendered a bare glyph.
          loadCollages([view.id, ...folders.map((f) => f.id)]);
        })
        .catch(() => undefined);
    };
    load();
    const off = onFolders(load);
    return () => {
      cancelled = true;
      off();
    };
  }, [view, loadCollages]);

  const folderQuery = useMemo(() => {
    if (view.kind === "folder") return { appFolderId: view.id, order: "manual" as const };
    if (view.kind === "none") return { appFolderId: null as null };
    // Grid view only needs `total` for the "All songs" tile — it renders no
    // rows, so don't ship a page nobody reads. ("all" does render rows.)
    if (view.kind === "grid") return { limit: 0 };
    return {};
  }, [view]);

  const resetKey = view.kind === "folder" ? `f${view.id}` : view.kind === "none" ? "none" : "all";
  const {
    songs,
    setSongs,
    total,
    setTotal,
    loading,
    initialLoaded,
    error,
    loadMore,
    loadAll,
    reload,
  } = usePaginatedSongs(folderQuery, view.kind === "grid" ? "grid" : resetKey, 300);

  const playAll = async () => {
    try {
      const all = await loadAll();
      if (all.length) playQueue(all, 0);
    } catch (e) {
      toast(`Could not start playback: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  // Only trust the breadcrumb when it belongs to the OPEN folder: `path` is
  // fetched async, so right after navigating A→B (or when the fetch fails)
  // it still holds A's chain — acting on it would rename/delete/cover A while
  // the list already shows B.
  const lastPath = view.kind === "folder" ? path[path.length - 1] : undefined;
  const currentFolder =
    view.kind === "folder" && lastPath && lastPath.id === view.id ? lastPath : undefined;

  // Prune collage samples no folder in view owns anymore. The map only ever
  // GREW across navigations (one entry per folder ever opened); now it keeps
  // just the folders the current view can actually render. The subfolder list
  // is cleared when leaving a collection view so its ids stop pinning entries.
  useEffect(() => {
    if (view.kind !== "folder" && children.length > 0) {
      setChildren([]);
      return;
    }
    const keep = new Set<number>(roots.map((f) => f.id));
    for (const c of children) keep.add(c.id);
    // The whole breadcrumb chain: the folder currently open may render its own
    // collage (when it has no cover) and was fetched while it was still a card.
    for (const f of path) keep.add(f.id);
    setCollages((prev) => {
      const keys = Object.keys(prev);
      if (keys.length > 0 && keys.every((k) => keep.has(Number(k)))) return prev;
      const next: Record<number, Song[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (keep.has(Number(k))) next[Number(k)] = v;
      }
      return next;
    });
  }, [view.kind, roots, children, path, currentFolder]);

  const moveSong = async (songId: number, appFolderId: number | null) => {
    try {
      await api.moveSong(songId, appFolderId);
      await refreshTree();
      // Refresh the visible list if it's a folder/all/none view.
      if (view.kind === "folder" || view.kind === "none") {
        setSongs((prev) => prev.filter((s) => s.id !== songId));
      }
      // The new home needs its collage sample too.
      if (appFolderId !== null) loadCollages([appFolderId]);
    } catch (e) {
      toast(`Could not move song: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const createFolder = async (parentId: number | null) => {
    const name = newName.trim();
    if (!name) return;
    try {
      await api.createAppFolder(name, parentId);
      setNewName("");
      setCreating(false);
      await refreshTree();
      if (parentId !== null) {
        api.listFolderChildren(parentId).then(({ folders }) => setChildren(folders)).catch(() => undefined);
      }
    } catch (e) {
      toast(`Could not create folder: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const renameFolder = async (id: number) => {
    const name = renameValue.trim();
    setRenaming(null);
    if (!name) return;
    try {
      await api.renameAppFolder(id, name);
      await refreshTree();
      if (view.kind === "folder") {
        setPath((prev) => prev.map((f) => (f.id === id ? { ...f, name } : f)));
      }
      setChildren((prev) => prev.map((f) => (f.id === id ? { ...f, name } : f)));
    } catch (e) {
      toast(`Rename failed: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const deleteFolder = async (id: number) => {
    if (!confirm("Delete this folder and all of its subfolders? Songs go back to 'No folder'.")) return;
    try {
      await api.deleteAppFolder(id);
      if (view.kind === "folder" && view.id === id) setView({ kind: "grid" });
      // A deleted SUBfolder leaves its card in the local `children` state
      // (only roots are refetched) — clicking the ghost navigated into a
      // 404 folder. Drop it here.
      setChildren((prev) => prev.filter((f) => f.id !== id));
      await refreshTree();
    } catch (e) {
      toast(`Could not delete folder: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  /** Move a card one step within its siblings (the ↑/↓ buttons) and persist. */
  const reorderCards = async (siblings: AppFolder[], index: number, dir: -1 | 1) => {
    const to = index + dir;
    if (to < 0 || to >= siblings.length) return;
    const ids = siblings.map((f) => f.id);
    [ids[index], ids[to]] = [ids[to], ids[index]];
    try {
      await api.reorderAppFolders(ids);
      await refreshTree(); // grid order + sidebar (api also notifies folders)
      if (view.kind === "folder") {
        // The children list is local state, not derived from the tree.
        setChildren((prev) => {
          const next = [...prev];
          [next[index], next[to]] = [next[to], next[index]];
          return next;
        });
      }
    } catch (e) {
      toast(`Could not reorder folders: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  // Drop handlers (grid cards + collection subfolders).
  const onCardDrop = (e: React.DragEvent, folderId: number | "none") => {
    e.preventDefault();
    setDropTarget(null);
    const songId = songIdFromDrag(e);
    if (songId === null) return;
    moveSong(songId, folderId === "none" ? null : folderId);
  };
  const onCardDragOver = (e: React.DragEvent, folderId: number | "none") => {
    // types, not getData(): during dragover the data store is protected and
    // getData() always returns "" — the old id-based guard never passed, so
    // preventDefault was never called and folders refused every drop.
    if (!isSongDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropTarget(folderId);
  };
  // Moving off a card (into the grid gaps) must drop the highlight: without
  // a dragleave the last hovered card kept its `.drop-over` ring while the
  // pointer rested somewhere that accepts nothing.
  const onCardDragLeave = (e: React.DragEvent, folderId: number | "none") => {
    if (dropTarget !== folderId) return;
    const to = e.relatedTarget as Node | null;
    if (to && e.currentTarget.contains(to)) return; // still inside this card
    setDropTarget(null);
  };

  // A drag that ends OUTSIDE any card (Esc, release in empty space) fires no
  // drop — without this the last `.drop-over` ring stayed lit indefinitely.
  useEffect(() => {
    const clear = () => setDropTarget(null);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, []);

  /** Collage sample for a folder (fetched per folder, not sliced from a cap). */
  const songsFor = (id: number) => collages[id] ?? [];

  // ---------------- GRID VIEW ----------------
  if (view.kind === "grid") {
    return (
      <div className="page">
        <div className="page-scroll">
          <div className="page-header">
            <div className="page-header-row">
              <h1>Folders</h1>
              <div className="page-actions" style={{ marginLeft: "auto" }}>
                {creating ? (
                  <div className="inline-create">
                    <input
                      autoFocus
                      value={newName}
                      placeholder="Folder name"
                      onChange={(e) => setNewName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") createFolder(null);
                        if (e.key === "Escape") setCreating(false);
                      }}
                    />
                    <button type="button" className="btn primary" onClick={() => createFolder(null)}>Create</button>
                    <button type="button" className="btn ghost" onClick={() => setCreating(false)}>Cancel</button>
                  </div>
                ) : (
                  <button type="button" className="btn ghost" onClick={() => setCreating(true)}>
                    + New folder
                  </button>
                )}
              </div>
            </div>
            <p>Drop songs onto a folder to organize them.</p>
          </div>

          <div className="folder-grid">
            {/* div[role=button] rather than <button>: the card contains a
                cover <div>, and a button's content model is phrasing content. */}
            <div
              role="button"
              tabIndex={0}
              className="folder-card"
              onClick={() => setView({ kind: "all" })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setView({ kind: "all" });
                }
              }}
            >
              <div className="folder-cover special-all">
                <LibraryIcon size={44} />
              </div>
              <span className="folder-name">All songs</span>
              <span className="folder-count">{total || "—"}</span>
            </div>

            <div
              role="button"
              tabIndex={0}
              className={`folder-card ${dropTarget === "none" ? "drop-over" : ""}`}
              onClick={() => setView({ kind: "none" })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setView({ kind: "none" });
                }
              }}
              onDragOver={(e) => onCardDragOver(e, "none")}
              onDragLeave={(e) => onCardDragLeave(e, "none")}
              onDrop={(e) => onCardDrop(e, "none")}
            >
              <div className="folder-cover special-none">
                <InboxIcon size={44} />
              </div>
              <span className="folder-name">Unorganized</span>
              {/* Server-side count — the old value sliced a 2000-row fetch and
                  silently under-counted larger libraries. */}
              <span className="folder-count">{noneCount} songs</span>
            </div>

            {roots.map((f, idx) => (
              <FolderCard
                key={f.id}
                folder={f}
                collage={<CollageCover songs={songsFor(f.id)} size={160} />}
                dropActive={dropTarget === f.id}
                onOpen={() => setView({ kind: "folder", id: f.id })}
                onDelete={() => deleteFolder(f.id)}
                onMove={(dir) => void reorderCards(roots, idx, dir)}
                canMoveUp={idx > 0}
                canMoveDown={idx < roots.length - 1}
                onDragOver={(e) => onCardDragOver(e, f.id)}
                onDragLeave={(e) => onCardDragLeave(e, f.id)}
                onDrop={(e) => onCardDrop(e, f.id)}
              />
            ))}
          </div>

          {roots.length === 0 && (
            <EmptyState message="No folders yet — create one to start organizing your library." />
          )}
        </div>
      </div>
    );
  }

  // ---------------- COLLECTION VIEW ----------------
  const isFolder = view.kind === "folder";
  const title = isFolder ? currentFolder?.name ?? "Folder" : view.kind === "none" ? "Unorganized" : "All songs";

  return (
    <div className="page">
      <div className="collection-scroll">
        <div className="collection-head">
          <div className="collection-cover">
            {isFolder && currentFolder?.coverPath ? (
              <CoverArt src={folderCoverUrl(currentFolder.id)} video={!!currentFolder.coverVideo} size={192} />
            ) : isFolder && currentFolder ? (
              <CollageCover songs={songsFor(currentFolder.id)} size={192} />
            ) : (
              <CollageCover songs={[]} size={192} />
            )}
            {isFolder && currentFolder && (
              <div className="collection-overlay">
                <CoverPicker
                  onPick={async (file) => {
                    try {
                      const r = await api.uploadFolderCover(currentFolder.id, file, file.type);
                      // Patch the breadcrumb in place: `currentFolder` derives
                      // from `path`, and nothing refetches it here — without
                      // this a first-time cover only appeared after navigating
                      // away and back (the header still showed the collage).
                      setPath((prev) =>
                        prev.map((f) =>
                          f.id === currentFolder.id
                            ? { ...f, coverPath: r.coverPath, coverVideo: r.coverVideo ? 1 : 0 }
                            : f,
                        ),
                      );
                      refreshTree();
                    } catch (e) {
                      toast(`Cover upload failed: ${e instanceof Error ? e.message : String(e)}`, "error");
                    }
                  }}
                >
                  <span className="overlay-chip">
                    <ImageIcon size={16} />
                    Change cover
                  </span>
                </CoverPicker>
              </div>
            )}
          </div>

          <div className="collection-meta" style={{ minWidth: 0 }}>
            <div className="collection-type">{isFolder ? "Folder" : view.kind === "none" ? "Unorganized" : "Library"}</div>
            <h1 className="collection-title">{title}</h1>
            <div>
              {total.toLocaleString("en-US")} song{total === 1 ? "" : "s"}
              {isFolder && children.length
                ? ` · ${children.length} subfolder${children.length === 1 ? "" : "s"}`
                : ""}
            </div>
            <div className="collection-actions">
              <button
                type="button"
                className="play-round small"
                disabled={total === 0}
                onClick={() => void playAll()}
                title="Play"
                aria-label="Play"
              >
                <PlayIcon size={20} />
              </button>
              {isFolder && currentFolder && (
                <>
                  {renaming === currentFolder.id ? (
                    <div className="inline-create">
                      <input
                        autoFocus
                        value={renameValue}
                        placeholder="Folder name"
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void renameFolder(currentFolder.id);
                          if (e.key === "Escape") setRenaming(null);
                        }}
                      />
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => void renameFolder(currentFolder.id)}
                      >
                        Save
                      </button>
                      <button type="button" className="btn ghost" onClick={() => setRenaming(null)}>
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => {
                        // Inline edit instead of the native prompt() dialog, to
                        // match the "+ Subfolder" control right next to it.
                        setRenameValue(currentFolder.name);
                        setRenaming(currentFolder.id);
                      }}
                    >
                      Rename
                    </button>
                  )}
                  <button type="button" className="btn ghost" onClick={() => deleteFolder(currentFolder.id)}>
                    Delete
                  </button>
                  {creating && (
                    <div className="inline-create">
                      <input
                        autoFocus
                        value={newName}
                        placeholder="Subfolder name"
                        onChange={(e) => setNewName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") createFolder(currentFolder.id);
                          if (e.key === "Escape") setCreating(false);
                        }}
                      />
                      <button type="button" className="btn primary" onClick={() => createFolder(currentFolder.id)}>Add</button>
                    </div>
                  )}
                  {!creating && renaming === null && (
                    <button type="button" className="btn ghost" onClick={() => setCreating(true)}>
                      + Subfolder
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div style={{ padding: "0 28px 40px" }}>
          <div className="breadcrumb">
            <button type="button" onClick={() => setView({ kind: "grid" })}>Folders</button>
            {path.map((f, i) => (
              <span key={f.id} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>/</span>
                {i === path.length - 1 ? (
                  <span style={{ color: "var(--text)" }}>{f.name}</span>
                ) : (
                  <button type="button" onClick={() => setView({ kind: "folder", id: f.id })}>{f.name}</button>
                )}
              </span>
            ))}
          </div>

          {children.length > 0 && (
            <>
              <div className="section-label">SUBFOLDERS</div>
              <div className="folder-grid" style={{ marginBottom: 28 }}>
                {children.map((c, idx) => (
                  <FolderCard
                    key={c.id}
                    folder={c}
                    collage={<CollageCover songs={songsFor(c.id)} size={160} />}
                    dropActive={dropTarget === c.id}
                    onOpen={() => setView({ kind: "folder", id: c.id })}
                    onDelete={() => deleteFolder(c.id)}
                    onMove={(dir) => void reorderCards(children, idx, dir)}
                    canMoveUp={idx > 0}
                    canMoveDown={idx < children.length - 1}
                    onDragOver={(e) => onCardDragOver(e, c.id)}
                    onDragLeave={(e) => onCardDragLeave(e, c.id)}
                    onDrop={(e) => onCardDrop(e, c.id)}
                  />
                ))}
              </div>
            </>
          )}

          <div className="section-label">TRACKS</div>
          {!initialLoaded ? (
            <SkeletonRows rows={8} />
          ) : error ? (
            <ErrorState message={error} />
          ) : (
            <SongList
              songs={songs}
              setSongs={setSongs}
              total={total}
              setTotal={setTotal}
              onLoadMore={loadMore}
              loadingMore={loading}
              reorderable={isFolder}
              onReorder={(ids) => {
                api.reorderSongs(ids).catch((e) => {
                  toast(`Could not save the new order: ${e instanceof Error ? e.message : String(e)}`, "error");
                  // The optimistic local order must not outlive a failed
                  // persist: reload the server's truth (dragEnd's restore
                  // only covers a drag that never dropped).
                  reload();
                });
              }}
              emptyMessage={
                view.kind === "none"
                  ? "Nothing here — songs you organize move out of 'Unorganized'."
                  : "No songs in this folder yet. Drop some onto it from the grid."
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}

function FolderCard({
  folder,
  collage,
  dropActive,
  onOpen,
  onDelete,
  onMove,
  canMoveUp,
  canMoveDown,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  folder: AppFolder;
  collage: React.ReactNode;
  dropActive: boolean;
  onOpen: () => void;
  onDelete: () => void;
  onMove?: (dir: -1 | 1) => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
}) {
  return (
    // div[role=button] instead of <button>: the card holds a cover <div> and
    // nested controls (delete + reorder). The previous markup was invalid
    // HTML and made the delete affordance unreachable from the keyboard.
    <div
      role="button"
      tabIndex={0}
      className={`folder-card ${dropActive ? "drop-over" : ""}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        // Only the CARD itself reacts to Enter/Space. The nested delete and
        // ↑/↓ buttons live inside this div: without this guard their keydown
        // bubbled here, preventDefault cancelled the button's activation, and
        // the card opened instead — those buttons were unreachable by keyboard.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="folder-cover">
        {folder.coverPath ? (
          <CoverArt src={folderCoverUrl(folder.id)} video={!!folder.coverVideo} size={160} />
        ) : (
          collage
        )}
        {onMove && (
          <div className="folder-move">
            <button
              type="button"
              className="folder-move-btn"
              aria-label={`Move ${folder.name} up`}
              title="Move up"
              disabled={!canMoveUp}
              onClick={(e) => {
                e.stopPropagation();
                onMove(-1);
              }}
            >
              <ChevronUpIcon size={13} />
            </button>
            <button
              type="button"
              className="folder-move-btn"
              aria-label={`Move ${folder.name} down`}
              title="Move down"
              disabled={!canMoveDown}
              onClick={(e) => {
                e.stopPropagation();
                onMove(1);
              }}
            >
              <ChevronDownIcon size={13} />
            </button>
          </div>
        )}
        <button
          type="button"
          aria-label={`Delete folder ${folder.name}`}
          className="folder-delete"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
        >
          <XMarkIcon size={13} />
        </button>
      </div>
      <span className="folder-name">{folder.name}</span>
      <span className="folder-count">
        {(folder as FolderNode).totalSongCount ?? folder.songCount} songs
        {(folder as FolderNode).children?.length
          ? ` · ${(folder as FolderNode).children.length} subfolder${(folder as FolderNode).children!.length === 1 ? "" : "s"}`
          : ""}
      </span>
    </div>
  );
}
