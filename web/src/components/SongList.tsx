import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useApp } from "../state/AppContext";
import { api } from "../api";
import { coverUrl } from "../types";
import type { AppFolder, Song } from "../types";
import { CoverArt } from "./CoverArt";
import { CoverPicker } from "./CoverPicker";
import { Modal } from "./Modal";
import { ContextMenu, copyPath } from "./ContextMenu";
import type { MenuItem } from "./ContextMenu";
import { formatTime } from "./format";
import { toast } from "../toast";
import { startSongDrag, readSongId } from "../drag";
import { HeartFilledIcon, HeartIcon, PencilIcon, TrashIcon } from "./icons";
import { EmptyState } from "./States";

const ROW_H = 56;
/** Song table columns: index / title / duration / actions. */
const GRID = "32px minmax(0, 1fr) 56px 96px";

interface SongListProps {
  songs: Song[];
  setSongs: Dispatch<SetStateAction<Song[]>>;
  /** Total matching songs (for "load more" progress). */
  total?: number;
  /** Kept in sync when a row is removed, so headers don't show stale counts. */
  setTotal?: Dispatch<SetStateAction<number>>;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  /** Enable drag-and-drop reorder within the list. */
  reorderable?: boolean;
  onReorder?: (ids: number[]) => void;
  /** Drop rows that lose their favorite flag (used on the Liked Songs page). */
  removeOnUnfavorite?: boolean;
  emptyMessage?: string;
}

export function SongList({
  songs,
  setSongs,
  total,
  setTotal,
  onLoadMore,
  loadingMore,
  reorderable = false,
  onReorder,
  removeOnUnfavorite = false,
  emptyMessage = "No songs here yet.",
}: SongListProps) {
  const { currentSong, playing, playSong, playNext, addToQueue, setQueue, togglePlay, gamingMode } = useApp();
  const [editId, setEditId] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ song: Song; x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: gamingMode ? 20 : 40 });

  const editSong = songs.find((s) => s.id === editId) ?? null;

  // ---- Drag & drop reorder ------------------------------------------------
  const dragIdRef = useRef<number | null>(null);
  const droppedRef = useRef(false);
  const orderAtStartRef = useRef<Song[] | null>(null);
  const latestOrderRef = useRef<Song[]>(songs);
  latestOrderRef.current = songs;

  const mutate = (updated: Song) =>
    setSongs((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));

  const onFavorite = async (song: Song) => {
    try {
      const { song: updated } = await api.toggleFavorite(song.id);
      // On a favorites-filtered list an unfavorite must remove the row,
      // otherwise the song sits there until a reload.
      if (removeOnUnfavorite && !updated.favorite) {
        setSongs((prev) => prev.filter((s) => s.id !== updated.id));
        setTotal?.((t) => Math.max(0, t - 1));
      } else {
        mutate(updated);
      }
    } catch (e) {
      toast(`Could not toggle favorite: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const onDelete = async (id: number) => {
    if (!confirm("Remove this song from the library? (file on disk is kept)")) return;
    try {
      await api.deleteSong(id);
      setSongs((prev) => prev.filter((s) => s.id !== id));
      setTotal?.((t) => Math.max(0, t - 1));
    } catch (e) {
      toast(`Could not remove song: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  // Right-click menu — the standard set: transport, queue, favorite, file ops.
  const buildMenuItems = (song: Song): MenuItem[] => {
    const items: MenuItem[] = [
      {
        label: "Play now",
        onClick: () => playSong(song, songs),
      },
      { label: "Play next", onClick: () => playNext(song) },
      { label: "Add to queue", onClick: () => addToQueue(song) },
      "sep",
      {
        label: song.favorite ? "Remove from Liked Songs" : "Add to Liked Songs",
        onClick: () => void onFavorite(song),
      },
      { label: "Copy file path", onClick: () => void copyPath(song.filePath) },
    ];
    if (window.desktopBridge?.revealPath) {
      items.push({ label: "Show in Explorer", onClick: () => void window.desktopBridge!.revealPath!(song.filePath) });
    }
    items.push(
      "sep",
      { label: "Edit…", onClick: () => setEditId(song.id) },
      { label: "Remove from library", danger: true, onClick: () => void onDelete(song.id) },
    );
    return items;
  };

  // ---- Virtual window -----------------------------------------------------
  const updateRange = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const st = el.scrollTop;
    const vh = el.clientHeight;
    const overscan = gamingMode ? 2 : 10;
    const rawStart = Math.max(0, Math.floor(st / ROW_H) - overscan);
    const start = Math.min(rawStart, Math.max(0, songs.length - 1));
    const end = Math.max(start, Math.min(songs.length, Math.ceil((st + vh) / ROW_H) + overscan));
    // Bail out when nothing moved, so scroll events that don't change the
    // window don't schedule a render.
    setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, [songs.length, gamingMode]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && songs.length > 0 && el.scrollTop > songs.length * ROW_H) {
      el.scrollTop = 0;
    }
    updateRange();
  }, [songs, updateRange]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => updateRange());
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", updateRange);
    return () => window.removeEventListener("resize", updateRange);
  }, [updateRange]);

  // One rAF per frame at most: handleScroll used to setState on every scroll
  // event, which re-rendered the whole list during fast scrolling.
  const rafRef = useRef<number | null>(null);
  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      updateRange();
      const el = scrollRef.current;
      if (onLoadMore && el && el.scrollHeight - el.scrollTop - el.clientHeight < 800) {
        onLoadMore();
      }
    });
  }, [updateRange, onLoadMore]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  // ---- Reorder drag handlers ---------------------------------------------
  const handleRowDragStart = (e: React.DragEvent, song: Song) => {
    dragIdRef.current = song.id;
    droppedRef.current = false;
    orderAtStartRef.current = reorderable ? songs : null;
    startSongDrag(e, song);
  };

  const handleRowDragOver = (e: React.DragEvent, index: number) => {
    const fromId = dragIdRef.current;
    if (fromId === null) return;
    // ALWAYS accept the drop for our own drag, even when the pointer has
    // settled (from === index): the LAST dragover before mouseup decides
    // droppability, so skipping preventDefault on the settled row made the
    // drop fire never and the reorder silently snapped back.
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setSongs((prev) => {
      const from = prev.findIndex((s) => s.id === fromId);
      if (from < 0 || from === index) return prev;
      const arr = [...prev];
      const [moved] = arr.splice(from, 1);
      arr.splice(index, 0, moved);
      latestOrderRef.current = arr;
      return arr;
    });
  };

  const handleRowDrop = (e: React.DragEvent) => {
    e.preventDefault();
    // Only a song drag of OURS reorders: an OS file dropped on a row (or any
    // foreign drag) used to fire a reorder POST with unchanged ids, writing
    // sort_order for every row for nothing.
    if (dragIdRef.current === null) return;
    droppedRef.current = true;
    dragIdRef.current = null;
    onReorder?.(latestOrderRef.current.map((s) => s.id));
  };

  const handleRowDragEnd = () => {
    // Dropped somewhere that isn't a row (or cancelled): the local reorder was
    // never persisted, so restore what the server actually has. Previously the
    // list just kept a phantom order until the next refetch.
    if (reorderable && !droppedRef.current && orderAtStartRef.current) {
      setSongs(orderAtStartRef.current);
    }
    dragIdRef.current = null;
    droppedRef.current = false;
    orderAtStartRef.current = null;
  };

  const rows = songs.slice(range.start, range.end);

  return (
    <div
      className="song-table-scroll"
      ref={scrollRef}
      onScroll={handleScroll}
      // A real table structure for assistive tech: the rows already carried
      // role="row" but had no table ancestor, so a screen reader saw a pile of
      // orphaned rows. aria-rowcount covers rows not loaded yet.
      role="table"
      aria-rowcount={total ?? songs.length}
      aria-label="Songs"
    >
      <div className="table-head" style={{ gridTemplateColumns: GRID }} role="row">
        <span role="columnheader" />
        {/* Not sortable — no click handler. It previously carried the
            .sortable class (pointer cursor + hover), which promised a control
            that did not exist. */}
        <span role="columnheader">Title</span>
        <span className="col-duration" role="columnheader">
          Time
        </span>
        <span role="columnheader" />
      </div>

      {songs.length === 0 && <EmptyState message={emptyMessage} />}

      <div style={{ height: songs.length * ROW_H, position: "relative" }} role="rowgroup">
        {rows.map((song, i) => {
          const index = range.start + i;
          return (
            <SongRow
              key={song.id}
              song={song}
              index={index}
              isCurrent={song.id === currentSong?.id}
              isPlaying={song.id === currentSong?.id && playing}
              style={{ top: index * ROW_H }}
              // Rows are ALWAYS draggable so a song can be dropped onto a
              // folder from any page (the sidebar is the drop target there);
              // only the reorder handlers are folder-view-specific.
              onDragStart={(e) => handleRowDragStart(e, song)}
              onDragOver={reorderable ? (e) => handleRowDragOver(e, index) : undefined}
              onDrop={reorderable ? handleRowDrop : undefined}
              onDragEnd={handleRowDragEnd}
              onPlay={() => playSong(song, songs)}
              onToggle={togglePlay}
              onFavorite={() => void onFavorite(song)}
              onEdit={() => setEditId(song.id)}
              onDelete={() => void onDelete(song.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ song, x: e.clientX, y: e.clientY });
              }}
            />
          );
        })}
      </div>

      {menu && (
        <ContextMenu
          // Remount per target so a second right-click while a menu is open
          // gets a fresh instance (the old one was mid-exit-animation).
          key={`${menu.song.id}-${menu.x}-${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.song)}
          onClose={() => setMenu(null)}
        />
      )}

      {loadingMore && (
        <div className="load-more">
          <span className="spinner" />
        </div>
      )}
      {!loadingMore && onLoadMore && songs.length < (total ?? Infinity) && (
        <div className="load-more">
          <button type="button" className="btn ghost" onClick={onLoadMore}>
            Load more
          </button>
        </div>
      )}

      {editSong && (
        <EditSongModal
          song={editSong}
          onClose={() => setEditId(null)}
          onSave={(updated) => {
            mutate(updated);
            // Keep the now-playing queue in sync so the player shows new titles.
            setQueue((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
            setEditId(null);
          }}
          onCoverSaved={(updated) => {
            // uploadCover() tells us whether the new artwork is a still image or
            // an animated MP4. Without writing that flag back here, CoverArt
            // kept rendering an <img> at an .mp4 URL and fell back to the
            // placeholder until the whole list was refetched.
            mutate(updated);
            setQueue((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          }}
        />
      )}
    </div>
  );
}

interface SongRowProps {
  song: Song;
  index: number;
  isCurrent: boolean;
  isPlaying: boolean;
  style?: React.CSSProperties;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  onDragEnd?: () => void;
  onPlay: () => void;
  onToggle: () => void;
  onFavorite: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}

function SongRow({
  song,
  index,
  isCurrent,
  isPlaying,
  style,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onPlay,
  onToggle,
  onFavorite,
  onEdit,
  onDelete,
  onContextMenu,
}: SongRowProps) {
  // stopPropagation on every action so a single click on the row can play the
  // track (the only reliable affordance on touch, where double-tap is awkward)
  // without also firing the heart / edit / delete button underneath.
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  return (
    <div
      className={`table-row ${isCurrent ? "current" : ""} ${style ? "virtual-row" : ""} draggable`}
      style={{ ...style, height: ROW_H, gridTemplateColumns: GRID, display: "grid" }}
      onClick={onPlay}
      onContextMenu={onContextMenu}
      // Keyboard parity with the mouse: focusable, Enter plays, Space toggles play/pause for current.
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          onPlay();
        } else if (e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          if (isCurrent) onToggle();
          else onPlay();
        }
      }}
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      role="row"
    >
      <span className="col-index" role="cell">
        {isPlaying ? (
          <span className="eq" role="img" aria-label="Now playing">
            <i />
            <i />
            <i />
          </span>
        ) : (
          <span className="num">{index + 1}</span>
        )}
      </span>

      <div className="col-title" role="cell">
        <CoverArt src={coverUrl(song.id)} video={!!song.coverVideo} size={40} />
        <div className="title-meta">
          <span className="title">{song.displayTitle}</span>
          <span className="artist">{song.artist || "Unknown artist"}</span>
        </div>
      </div>

      <span className="col-duration" role="cell">
        {formatTime(song.duration)}
      </span>

      <div className="col-actions" role="cell">
        <button
          type="button"
          className={`icon-btn ${song.favorite ? "active" : ""}`}
          title={song.favorite ? "Remove from favorites" : "Add to favorites"}
          aria-label={song.favorite ? "Remove from favorites" : "Add to favorites"}
          onClick={(e) => {
            stop(e);
            onFavorite();
          }}
        >
          {song.favorite ? <HeartFilledIcon size={18} /> : <HeartIcon size={18} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Edit"
          aria-label="Edit song"
          onClick={(e) => {
            stop(e);
            onEdit();
          }}
        >
          <PencilIcon size={16} />
        </button>
        <button
          type="button"
          className="icon-btn danger"
          title="Remove"
          aria-label="Remove song"
          onClick={(e) => {
            stop(e);
            onDelete();
          }}
        >
          <TrashIcon size={16} />
        </button>
      </div>
    </div>
  );
}

interface EditSongModalProps {
  song: Song;
  onClose: () => void;
  onSave: (song: Song) => void;
  /** Called after a cover upload so the row/player pick up coverVideo. */
  onCoverSaved: (song: Song) => void;
}

function EditSongModal({ song, onClose, onSave, onCoverSaved }: EditSongModalProps) {
  const [title, setTitle] = useState(song.displayTitle);
  const [artist, setArtist] = useState(song.artist);
  const [album, setAlbum] = useState(song.album);
  const [folderId, setFolderId] = useState<number | "none">(song.appFolderId ?? "none");
  const [folders, setFolders] = useState<AppFolder[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.listAppFolders().then(({ folders }) => setFolders(folders)).catch(() => undefined);
  }, []);

  const canSave = title.trim().length > 0;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const { song: updated } = await api.updateSong(song.id, {
        displayTitle: title.trim(),
        artist,
        album,
        appFolderId: folderId === "none" ? null : folderId,
      });
      onSave(updated);
    } catch (e) {
      toast(`Failed to save: ${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const onPickCover = async (file: File) => {
    try {
      // CoverArt subscribes to the live bus — the new artwork appears everywhere
      // (this modal, the row, the player, cards) without any manual cache key.
      const { coverPath, coverVideo } = await api.uploadCover(song.id, file, file.type);
      // ONLY the cover field: pushing the form's draft title/artist/album into
      // the row/queue made unsaved edits look committed (until a refetch).
      onCoverSaved({ ...song, coverPath, coverModified: 1, coverVideo: coverVideo ? 1 : 0 });
    } catch (e) {
      toast(`Cover upload failed: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const folderPath = (f: AppFolder): string => {
    const byId = new Map(folders.map((x) => [x.id, x]));
    const chain: string[] = [f.name];
    let cur = f;
    const seen = new Set<number>([f.id]);
    while (cur.parentId != null) {
      if (seen.has(cur.parentId)) break;
      seen.add(cur.parentId);
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      chain.unshift(parent.name);
      cur = parent;
    }
    return chain.join(" › ");
  };

  return (
    <Modal title="Edit song" onClose={onClose} width={460}>
      <div className="edit-form">
        <div className="cover-edit-row">
          <CoverArt
            src={coverUrl(song.id)}
            video={!!song.coverVideo}
            size={112}
            alt={`Cover art for ${song.displayTitle}`}
          />
          <div className="cover-edit-controls">
            <CoverPicker onPick={onPickCover}>Change cover</CoverPicker>
            <p className="hint">
              JPG / PNG / WebP / GIF, or an <strong>MP4</strong> for an animated live cover.
            </p>
          </div>
        </div>
        <label>
          Title
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSave && !saving) void save();
            }}
            autoFocus
          />
        </label>
        {!canSave && <p className="pick-error">A title is required.</p>}
        <label>
          Artist
          <input
            value={artist}
            onChange={(e) => setArtist(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSave && !saving) void save();
            }}
          />
        </label>
        <label>
          Album
          <input
            value={album}
            onChange={(e) => setAlbum(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSave && !saving) void save();
            }}
          />
        </label>
        <label>
          Move to folder
          <select value={String(folderId)} onChange={(e) => setFolderId(e.target.value === "none" ? "none" : Number(e.target.value))}>
            <option value="none">No folder</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {folderPath(f)}
              </option>
            ))}
          </select>
        </label>
        <div className="form-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={save} disabled={saving || !canSave}>
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Read a song id from a drag event (for folder drop targets). */
export function songIdFromDrag(e: React.DragEvent): number | null {
  return readSongId(e);
}
