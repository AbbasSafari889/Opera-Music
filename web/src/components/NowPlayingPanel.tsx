import { useEffect, useRef, useState } from "react";
import { useApp } from "../state/AppContext";
import { api } from "../api";
import { onFolders } from "../live";
import { coverUrl } from "../types";
import type { AppFolder } from "../types";
import { CoverArt } from "./CoverArt";
import { formatTime } from "./format";
import { ContextMenu, copyPath } from "./ContextMenu";
import type { MenuItem } from "./ContextMenu";
import {
  ChevronDownIcon,
  FolderIcon,
  HeartFilledIcon,
  HeartIcon,
  MusicNoteIcon,
  XMarkIcon,
} from "./icons";
import { toast } from "../toast";

/**
 * Right-hand "Now playing" detail panel (Spotify-style): big cover, artist,
 * album and the folder the track lives in. Auto-opens on an explicit play and
 * can be dismissed; dismissed state survives track auto-advances.
 */
export function NowPlayingPanel({ closing = false }: { closing?: boolean }) {
  const { currentSong, playing, gamingMode, setNpOpen, setQueue, setPage, openFolder } = useApp();
  const [folders, setFolders] = useState<AppFolder[]>([]);
  const [moving, setMoving] = useState(false);
  /** Set when a move just finished; lets the effect below re-focus the trigger. */
  const refocusTrigger = useRef(false);
  /** Anchor for the folder menu, in viewport coordinates. */
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Folder names for the "where it lives" rows (app folder + source folder).
  useEffect(() => {
    const load = () =>
      api.listAppFolders().then(({ folders }) => setFolders(folders)).catch(() => undefined);
    load();
    return onFolders(load);
  }, []);

  /**
   * The menu hands focus back to the trigger on close — but that runs while the
   * move is still in flight and the trigger is `disabled`, and a disabled
   * button refuses focus, so focus used to land on <body> after every pick.
   * Retry once the control is usable again.
   */
  useEffect(() => {
    if (moving || !refocusTrigger.current) return;
    refocusTrigger.current = false;
    triggerRef.current?.focus();
  }, [moving]);

  /** Full ancestor path of a folder, so two folders with the same name differ. */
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

  const song = currentSong;

  if (!song) {
    return (
      <aside
      className={`np-panel${closing ? " is-closing" : ""}`}
      aria-label="Now playing"
    >
        <div className="np-head">
          <span className="np-head-label">Now playing</span>
          <button
            type="button"
            className="icon-btn"
            title="Close"
            aria-label="Close now playing panel"
            onClick={() => setNpOpen(false)}
          >
            <XMarkIcon size={16} />
          </button>
        </div>
        <div className="np-empty">
          <MusicNoteIcon size={34} />
          <p>Nothing playing yet.</p>
        </div>
      </aside>
    );
  }

  const appFolder = song.appFolderId != null
    ? folders.find((f) => f.id === song.appFolderId)
    : undefined;
  // Source folder = the scanned root this file came from (name from its path).
  const sourceName = song.filePath.split(/[\\/]/).slice(-2)[0] ?? "";
  const liked = song.favorite === 1;

  const toggleLike = async () => {
    try {
      const { song: updated } = await api.toggleFavorite(song.id);
      setQueue((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      toast(`Could not toggle favorite: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  /** Move this track to another (or no) app folder without leaving the panel. */
  const moveToFolder = async (value: string) => {
    const id = value === "" ? null : Number(value);
    setMoving(true);
    try {
      const { song: updated } = await api.moveSong(song.id, id);
      // currentSong derives from the queue, so patching it updates this panel,
      // the player bar and the media-session metadata in one go.
      setQueue((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      const target = id === null ? undefined : folders.find((f) => f.id === id);
      toast(target ? `Moved to “${folderPath(target)}”` : "Moved to Unorganized");
    } catch (e) {
      toast(`Couldn’t move the song: ${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      setMoving(false);
      refocusTrigger.current = true;
    }
  };


  /**
   * Folder choices for the menu — including the current one, marked checked.
   * Sorted by path so the nesting reads top-to-bottom instead of in insert
   * order, which used to put "Road Trip" after its own children.
   */
  const folderMenuItems = (): MenuItem[] => {
    const ordered = [...folders].sort((a, b) => folderPath(a).localeCompare(folderPath(b)));
    return [
      { label: "No folder", checked: song.appFolderId == null, onClick: () => void moveToFolder("") },
      ...ordered.map((f) => ({
        label: folderPath(f),
        checked: song.appFolderId === f.id,
        onClick: () => void moveToFolder(String(f.id)),
      })),
    ];
  };

  /** Anchor the menu under the trigger (ContextMenu clamps it into view). */
  const openFolderMenu = () => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    setMenuPos({ x: Math.round(r.left), y: Math.round(r.bottom + 6) });
  };

  return (
    <aside
      className={`np-panel${closing ? " is-closing" : ""}`}
      aria-label="Now playing"
    >
      <div className="np-head">
        <span className="np-head-label">Now playing</span>
        <button
          type="button"
          className="icon-btn"
          title="Close"
          aria-label="Close now playing panel"
          onClick={() => setNpOpen(false)}
        >
          <XMarkIcon size={16} />
        </button>
      </div>

      <div className="np-scroll">
        <div className="np-cover-wrap">
          <div
            key={gamingMode ? "static" : song.id}
            className={gamingMode ? "np-cover" : "np-cover np-cover-anim"}
          >
            <CoverArt
              src={coverUrl(song.id)}
              video={!!song.coverVideo}
              size={340}
              alt={`Cover art for ${song.displayTitle}`}
            />
          </div>
        </div>

        <div className="np-title-row">
          <div className="np-meta">
            <span className="np-title">{song.displayTitle}</span>
            <span className="np-artist">{song.artist || "Unknown artist"}</span>
          </div>
          <button
            type="button"
            className={`icon-btn np-like ${liked ? "active" : ""}`}
            title={liked ? "Remove from favorites" : "Save to favorites"}
            aria-label="Toggle favorite"
            onClick={toggleLike}
          >
            {liked ? <HeartFilledIcon size={20} /> : <HeartIcon size={20} />}
          </button>
        </div>

        <div className="np-card">
          <div className="np-card-row">
            <span className="np-k">Album</span>
            <span className="np-v">{song.album || "—"}</span>
          </div>
          <div className="np-card-row">
            <span className="np-k">Length</span>
            <span className="np-v">{formatTime(song.duration)}</span>
          </div>
          <div className="np-card-row">
            <span className="np-k">Plays</span>
            <span className="np-v">{song.playCount}</span>
          </div>
        </div>

        <div className="np-card np-folder-card">
          {/* The song's folder, changeable in place — it used to be a
              read-only button that only navigated away. The row itself is a
              div so the label, the select and the "go to folder" button stay
              three separate controls (a <button> nested in a <label> would
              fire both). */}
          <div className="np-folder-row picking">
            <FolderIcon size={16} />
            <span className="np-k" id="np-move-to-label">
              App folder
            </span>
            <span className="np-v np-folder-controls">
              {/* A button + the app's own menu, not a native <select>: the OS
                  popup can't take border-radius, hover states, icons or the
                  theme's colours, so it always read as someone else's widget. */}
              <span className={`np-folder-select-wrap ${menuPos ? "open" : ""}`}>
                <button
                  ref={triggerRef}
                  type="button"
                  className="np-folder-trigger"
                  disabled={moving}
                  aria-haspopup="menu"
                  aria-expanded={menuPos !== null}
                  aria-labelledby="np-move-to-label"
                  title={appFolder ? `Currently in “${folderPath(appFolder)}”` : "Not in a folder"}
                  onClick={() => {
                    // Only ever open here. When the menu is already open,
                    // ContextMenu's own outside-click handler plays the close
                    // animation — force-clearing the state would cut it short.
                    if (menuPos === null) openFolderMenu();
                  }}
                >
                  {appFolder ? folderPath(appFolder) : "No folder"}
                </button>
                <ChevronDownIcon size={14} className="np-folder-chev" />
              </span>
              {appFolder && (
                <button
                  type="button"
                  className="np-folder-open"
                  title={`Open “${folderPath(appFolder)}”`}
                  aria-label={`Open folder ${folderPath(appFolder)}`}
                  onClick={() => openFolder(appFolder.id)}
                >
                  <FolderIcon size={14} />
                </button>
              )}
            </span>
          </div>
          <div className="np-folder-row static">
            <FolderIcon size={16} />
            <span className="np-k">Source</span>
            <span className="np-v" title={song.filePath}>
              {sourceName || "—"}
            </span>
          </div>
          <button type="button" className="np-folder-row" onClick={() => setPage("folders")}>
            <MusicNoteIcon size={16} />
            <span className="np-k">Browse</span>
            <span className="np-v">All folders</span>
          </button>
        </div>

        <div className="np-actions">
          <button
            type="button"
            className={`btn ghost ${liked ? "liked" : ""}`}
            onClick={toggleLike}
          >
            {liked ? "Liked" : "Like"}
          </button>
          <button type="button" className="btn ghost" onClick={() => void copyPath(song.filePath)}>
            Copy path
          </button>
          {window.desktopBridge?.revealPath && (
            <button
              type="button"
              className="btn ghost"
              onClick={() => void window.desktopBridge!.revealPath!(song.filePath)}
            >
              Show in Explorer
            </button>
          )}
        </div>

        <p className="np-status">
          {playing ? "Playing now" : "Paused"} · {song.fileName}
        </p>
      </div>
      {menuPos && (
        <ContextMenu
          // Remount per target so re-opening while a menu is closing gets a
          // fresh instance instead of inheriting the exit animation.
          key={`${menuPos.x}-${menuPos.y}`}
          x={menuPos.x}
          y={menuPos.y}
          items={folderMenuItems()}
          anchorRef={triggerRef}
          onClose={() => setMenuPos(null)}
        />
      )}
    </aside>
  );
}
