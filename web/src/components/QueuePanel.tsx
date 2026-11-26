import { useRef, useState } from "react";
import { useApp } from "../state/AppContext";
import { coverUrl } from "../types";
import type { Song } from "../types";
import { CoverArt } from "./CoverArt";
import { Modal } from "./Modal";
import { ContextMenu, copyPath } from "./ContextMenu";
import type { MenuItem } from "./ContextMenu";
import { formatTime } from "./format";
import { startSongDrag } from "../drag";
import { MinusIcon, MusicNoteIcon } from "./icons";
import { EmptyState } from "./States";

export function QueuePanel({ onClose }: { onClose: () => void }) {
  const { queue, currentIndex, playing, playQueue, reorderQueue, removeFromQueue, playNext } =
    useApp();
  const dragIdRef = useRef<number | null>(null);
  const [menu, setMenu] = useState<{ song: Song; index: number; x: number; y: number } | null>(
    null,
  );

  const upcoming = queue.slice(currentIndex + 1);

  const onRowDragStart = (e: React.DragEvent, song: Song) => {
    dragIdRef.current = song.id;
    startSongDrag(e, song);
  };
  const onRowDragOver = (e: React.DragEvent, index: number) => {
    const fromId = dragIdRef.current;
    if (fromId === null) return;
    const from = queue.findIndex((s) => s.id === fromId);
    if (from < 0) return;
    // ALWAYS accept the drop, even settled on the origin row: the last
    // dragover before mouseup decides droppability (same trap SongList
    // documents), so an early return left the drop never firing.
    e.preventDefault();
    if (from === index) return;
    reorderQueue(from, index);
  };
  const onRowDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragIdRef.current = null;
  };

  const removeSong = (id: number) => {
    removeFromQueue(id);
  };

  // Right-click on a queue row: jump, reorder-as-next, or file ops.
  const buildMenuItems = (song: Song, index: number): MenuItem[] => {
    const items: MenuItem[] = [
      {
        label: "Play now",
        // Look the index up LIVE: the queue can shift while the menu is open
        // (auto-advance, another drag), and the captured index used to play
        // whatever row then occupied it.
        onClick: () => {
          const at = queue.findIndex((s) => s.id === song.id);
          playQueue(queue, at >= 0 ? at : index);
        },
      },
      { label: "Play next", onClick: () => playNext(song) },
      "sep",
      { label: "Copy file path", onClick: () => void copyPath(song.filePath) },
    ];
    if (window.desktopBridge?.revealPath) {
      items.push({
        label: "Show in Explorer",
        onClick: () => void window.desktopBridge!.revealPath!(song.filePath),
      });
    }
    items.push(
      "sep",
      { label: "Remove from queue", danger: true, onClick: () => removeSong(song.id) },
    );
    return items;
  };

  return (
    <Modal title="Queue" onClose={onClose} width={460}>
      <p className="queue-hint">Drag to reorder · click a track to play it.</p>
      {queue.length === 0 ? (
        <EmptyState message="Nothing in the queue yet. Play a song to start." />
      ) : (
        <div className="queue-list">
          {queue.map((song, i) => {
            const isCurrent = i === currentIndex;
            return (
              <div
                // The queue is de-duped (see addToQueue), so the id alone is a
                // stable key. Including the index remounted every row on each
                // dragover tick while reordering.
                key={song.id}
                className={`queue-row ${isCurrent ? "current" : ""}`}
                draggable
                onDragStart={(e) => onRowDragStart(e, song)}
                onDragOver={(e) => onRowDragOver(e, i)}
                onDrop={onRowDrop}
                onDragEnd={() => (dragIdRef.current = null)}
                onClick={() => playQueue(queue, i)}
                // Keyboard parity: rows are clickable, so they must also be
                // focusable and activatable. Space is stopped here so it does
                // not ALSO trigger the global play/pause on window.
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    playQueue(queue, i);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ song, index: i, x: e.clientX, y: e.clientY });
                }}
              >
                <span className="queue-index">
                  {isCurrent && playing ? <MusicNoteIcon size={15} /> : i + 1}
                </span>
                <CoverArt src={coverUrl(song.id)} video={!!song.coverVideo} size={40} />
                <div className="queue-meta">
                  <span className="title">
                    {song.displayTitle}
                    {isCurrent && <span className="now-tag">Now playing</span>}
                  </span>
                  <span className="artist">{song.artist || "Unknown artist"}</span>
                </div>
                <span className="queue-dur">{formatTime(song.duration)}</span>
                <button
                  type="button"
                  className="icon-btn danger"
                  aria-label="Remove from queue"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeSong(song.id);
                  }}
                >
                  <MinusIcon size={15} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {upcoming.length === 0 && queue.length > 0 && (
        <p className="queue-end">— end of queue —</p>
      )}
      {menu && (
        <ContextMenu
          // Remount per target: right-clicking a second row while a menu is
          // open used to reconcile the SAME instance, which kept its
          // `exiting` state (armed by the right-button mousedown) and closed
          // the fresh menu 150 ms later.
          key={`${menu.song.id}-${menu.x}-${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={buildMenuItems(menu.song, menu.index)}
          onClose={() => setMenu(null)}
        />
      )}
      <div className="form-actions">
        <button type="button" className="btn primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
