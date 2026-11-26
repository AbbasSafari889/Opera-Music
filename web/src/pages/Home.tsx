import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { onCovers, onFavorites, onFolders, onHistory, onSongs } from "../live";
import { useApp } from "../state/AppContext";
import { folderCoverUrl, coverUrl } from "../types";
import type { FolderNode, Song } from "../types";
import { CoverArt, DefaultCover } from "../components/CoverArt";
import { ContextMenu, copyPath } from "../components/ContextMenu";
import type { MenuItem } from "../components/ContextMenu";
import { ErrorState } from "../components/States";
import { PlayIcon } from "../components/icons";
import { toast } from "../toast";

/** Time-of-day greeting — was hardcoded to "Good evening" for every hour. */
function greeting(): string {
  const h = new Date().getHours();
  if (h < 5) return "Good night";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/**
 * One horizontal card row, shared by the five shelves below — they differ only
 * in data source and the second line of text.
 */
function CardRow<T extends { id: number }>({
  label,
  items,
  renderCover,
  title,
  desc,
  onOpen,
  onContextMenu,
}: {
  label: string;
  items: T[];
  renderCover: (item: T) => React.ReactNode;
  title: (item: T) => string;
  desc: (item: T) => string;
  onOpen: (item: T) => void;
  onContextMenu?: (item: T, e: React.MouseEvent) => void;
}) {
  if (items.length === 0) return null;
  return (
    <>
      <div className="card-row-label">{label}</div>
      <div className="card-row">
        {items.map((item) => (
          // <span>s rather than <div>s: these live inside a <button>, whose
          // content model is phrasing content only.
          <button
            key={item.id}
            type="button"
            className="card-item"
            onClick={() => onOpen(item)}
            onContextMenu={(e) => {
              e.preventDefault();
              onContextMenu?.(item, e);
            }}
          >
            <span className="card-cover">
              {renderCover(item)}
              <span className="card-play">
                <PlayIcon size={22} />
              </span>
            </span>
            <span className="card-name">{title(item)}</span>
            <span className="card-desc">{desc(item)}</span>
          </button>
        ))}
      </div>
    </>
  );
}

export function Home() {
  const { openFolder, playSong, playNext, addToQueue, setPage } = useApp();
  const [roots, setRoots] = useState<FolderNode[]>([]);
  const [recent, setRecent] = useState<Song[]>([]);
  const [liked, setLiked] = useState<Song[]>([]);
  const [played, setPlayed] = useState<Song[]>([]);
  const [topPlayed, setTopPlayed] = useState<Song[]>([]);
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // Set when the initial/most recent refresh rejected — without it a failed
  // fetch rendered the "Add your music" empty hero over a full library.
  const [loadError, setLoadError] = useState(false);
  const [menu, setMenu] = useState<{ song: Song; list: Song[]; x: number; y: number } | null>(
    null,
  );

  // Right-click menu shared by every card row on this page.
  const buildMenuItems = (song: Song, list: Song[]): MenuItem[] => {
    const items: MenuItem[] = [
      { label: "Play now", onClick: () => playSong(song, list) },
      { label: "Play next", onClick: () => playNext(song) },
      { label: "Add to queue", onClick: () => addToQueue(song) },
      "sep",
      {
        label: song.favorite ? "Remove from Liked Songs" : "Add to Liked Songs",
        onClick: () => {
          // Surfaced like every other favorite toggle — this used to swallow
          // the rejection and leave the menu looking like nothing happened.
          api.toggleFavorite(song.id).catch((e) =>
            toast(`Could not update favorites: ${e instanceof Error ? e.message : String(e)}`, "error"),
          );
        },
      },
      { label: "Copy file path", onClick: () => void copyPath(song.filePath) },
    ];
    if (window.desktopBridge?.revealPath) {
      items.push({
        label: "Show in Explorer",
        onClick: () => void window.desktopBridge!.revealPath!(song.filePath),
      });
    }
    return items;
  };

  // Coalesce refreshes: a scan emits `songs` AND `folders`, and every track
  // change emits `history`, so this used to fire five requests — twice over —
  // for a single user action.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      Promise.all([
        api.getFolderTree(),
        // "Recently added" must actually be recent — ask the server for
        // first-imported order instead of the default tag ordering.
        api.listSongs({ limit: 12, count: true, order: "recent" }),
        api.listSongs({ favoriteOnly: true, limit: 8 }),
        // Play history (server returns only played songs for these orders).
        api.listSongs({ limit: 12, order: "played" }),
        api.listSongs({ limit: 12, order: "plays" }),
      ])
        .then(([tree, recentRes, likedRes, playedRes, topRes]) => {
          setRoots(tree.tree);
          setRecent(recentRes.songs);
          setLiked(likedRes.songs);
          setPlayed(playedRes.songs);
          setTopPlayed(topRes.songs);
          setTotal(recentRes.total ?? recentRes.songs.length);
          setLoadError(false);
        })
        .catch((e) => {
          // Only getFolderTree had a .catch before: one rejected call rejected
          // the whole Promise.all, and `.finally` left the page on a spinner
          // with an unhandled rejection.
          console.error("[home] refresh failed:", e);
          setLoadError(true);
        })
        .finally(() => setLoaded(true));
    }, 150);
  }, []);

  useEffect(() => {
    refresh();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [refresh]);

  // Live: scans, folder changes, like/unlike, play events and cover uploads
  // repaint this page.
  useEffect(() => {
    const subs = [
      onSongs(refresh),
      onFolders(refresh),
      onFavorites(refresh),
      onHistory(refresh),
      onCovers(refresh),
    ];
    return () => subs.forEach((off) => off());
  }, [refresh]);

  if (!loaded) {
    return (
      <div className="page">
        <div className="page-scroll"><div className="loading"><span className="spinner" /></div></div>
      </div>
    );
  }

  const isEmpty = total === 0;
  const artistOf = (s: Song) => s.artist || "Unknown artist";

  // A failed refresh with nothing on screen is an ERROR, not an empty
  // library — show it as such (live events retry automatically).
  if (loadError && isEmpty) {
    return (
      <div className="page">
        <div className="page-scroll">
          <ErrorState message="Could not load your library. The server may be restarting — this will retry automatically." />
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-scroll">
        <div
          className="hero"
          style={{
            background: "var(--hero-grad)",
            borderRadius: 12,
            padding: "28px 30px",
          }}
        >
          <div className="collection-type">Local · Offline · Private</div>
          <h1 className="collection-title" style={{ fontSize: "clamp(34px,5vw,52px)" }}>
            {isEmpty ? "Add your music" : greeting()}
          </h1>
          <p style={{ color: "var(--text-sub)", maxWidth: "60ch", fontSize: 15 }}>
            Opera Music is a local-first player. Everything stays on this machine — no
            accounts, no cloud.
          </p>
          {isEmpty ? (
            <div className="hero-actions">
              <button type="button" className="btn primary" onClick={() => setPage("settings")}>
                Add your music folder
              </button>
            </div>
          ) : (
            <div className="hero-actions">
              <button
                type="button"
                className="play-round"
                disabled={recent.length === 0}
                onClick={() => recent.length && playSong(recent[0], recent)}
                title="Play"
                aria-label="Play"
              >
                <PlayIcon size={26} />
              </button>
            </div>
          )}
        </div>

        {!isEmpty && (
          <>
            <CardRow
              label="Your folders"
              items={roots}
              renderCover={(f) =>
                f.coverPath ? (
                  <CoverArt src={folderCoverUrl(f.id)} video={!!f.coverVideo} size={160} />
                ) : (
                  <DefaultCover size={160} />
                )
              }
              title={(f) => f.name}
              desc={(f) => `Folder · ${f.totalSongCount} songs`}
              onOpen={(f) => openFolder(f.id)}
            />

            <CardRow
              label="Liked Songs"
              items={liked}
              renderCover={(s) => (
                <CoverArt src={coverUrl(s.id)} video={!!s.coverVideo} size={160} />
              )}
              title={(s) => s.displayTitle}
              desc={artistOf}
              onOpen={(s) => playSong(s, liked)}
              onContextMenu={(s, e) => setMenu({ song: s, list: liked, x: e.clientX, y: e.clientY })}
            />

            <CardRow
              label="Recently added"
              items={recent}
              renderCover={(s) => <CoverArt src={coverUrl(s.id)} video={!!s.coverVideo} size={160} />}
              title={(s) => s.displayTitle}
              desc={artistOf}
              onOpen={(s) => playSong(s, recent)}
              onContextMenu={(s, e) => setMenu({ song: s, list: recent, x: e.clientX, y: e.clientY })}
            />

            <CardRow
              label="Recently played"
              items={played}
              renderCover={(s) => <CoverArt src={coverUrl(s.id)} video={!!s.coverVideo} size={160} />}
              title={(s) => s.displayTitle}
              desc={artistOf}
              onOpen={(s) => playSong(s, played)}
              onContextMenu={(s, e) => setMenu({ song: s, list: played, x: e.clientX, y: e.clientY })}
            />

            <CardRow
              label="Top played"
              items={topPlayed}
              renderCover={(s) => <CoverArt src={coverUrl(s.id)} video={!!s.coverVideo} size={160} />}
              title={(s) => s.displayTitle}
              desc={(s) => `${artistOf(s)} · ${s.playCount} play${s.playCount === 1 ? "" : "s"}`}
              onOpen={(s) => playSong(s, topPlayed)}
              onContextMenu={(s, e) => setMenu({ song: s, list: topPlayed, x: e.clientX, y: e.clientY })}
            />
          </>
        )}
      </div>
      {menu && (
        <ContextMenu
          // Remount per target so a second right-click while a menu is open
          // gets a fresh instance (the old one was mid-exit-animation).
          key={`${menu.song.id}-${menu.x}-${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.song, menu.list)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
