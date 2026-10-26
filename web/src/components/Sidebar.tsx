import { useEffect, useState } from "react";
import { useApp } from "../state/AppContext";
import { api } from "../api";
import { onCovers, onFolders } from "../live";
import { folderCoverUrl } from "../types";
import type { FolderNode } from "../types";
import { isSongDrag, readSongId } from "../drag";
import { toast } from "../toast";
import { CoverArt } from "./CoverArt";
import { ChevronDownIcon, FolderIcon, HeartFilledIcon, LibraryIcon, PlusIcon } from "./icons";

/**
 * Drop-a-song-onto-this-folder handlers, shared by every sidebar row.
 *
 * The guard reads `dataTransfer.types` (available during dragover's protected
 * mode); getData() would be empty there and the target would never call
 * preventDefault, silently refusing the drop. Dropping a row here is how a
 * song gets filed from ANY page — the folder grid only offers drop targets
 * while you are already inside the Folders page.
 */
function useFolderDrop(folderId: number, folderName: string) {
  const [over, setOver] = useState(false);
  const onDragOver = (e: React.DragEvent) => {
    if (!isSongDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setOver(true);
  };
  const onDragLeave = () => setOver(false);
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setOver(false);
    const songId = readSongId(e);
    if (songId === null) return;
    // api.moveSong notifies songs+folders, so the tree and lists refresh.
    void api.moveSong(songId, folderId).then(
      () => toast(`Moved to “${folderName}”`),
      (err) => toast(`Couldn’t move the song: ${err instanceof Error ? err.message : String(err)}`, "error"),
    );
  };
  return { over, onDragOver, onDragLeave, onDrop };
}

export function Sidebar() {
  const { page, setPage, openFolder } = useApp();
  const [tree, setTree] = useState<FolderNode[]>([]);
  const [tab, setTab] = useState<"folders" | "all">("folders");

  const refreshTree = () =>
    api.getFolderTree().then(({ tree }) => setTree(tree)).catch(() => undefined);

  useEffect(() => {
    refreshTree();
  }, [page]);

  // Live: folder create/rename/delete/move AND cover changes update the tree
  // at once — a new folder cover used to appear only after a page switch,
  // because this list never listened to `covers`.
  useEffect(() => {
    const offFolders = onFolders(refreshTree);
    const offCovers = onCovers(refreshTree);
    return () => {
      offFolders();
      offCovers();
    };
  }, []);

  return (
    <aside className="sidebar">
      {/* Brand panel — Home/Search/Settings live in the global header now. */}
      <div className="sidebar-panel sidebar-nav">
        <div className="brand">
          <svg viewBox="0 0 512 512" className="brand-icon">
            <circle cx="208" cy="320" r="72" fill="#fff" fillOpacity=".9" />
            <path d="M280 320V150l128-32v170" fill="none" stroke="#fff" strokeWidth="34" strokeLinejoin="round" />
            <circle cx="208" cy="320" r="72" fill="none" stroke="#fff" strokeWidth="22" />
          </svg>
          <span className="brand-name">Opera Music</span>
        </div>
      </div>

      {/* Your Library panel */}
      <div className="sidebar-panel sidebar-library">
        <div className="lib-header">
          <span className="lib-title">
            <LibraryIcon size={22} />
            <span>Your Library</span>
          </span>
          <button
            type="button"
            tabIndex={-1}
            className="lib-add"
            title="New folder"
            onClick={() => setPage("folders")}
          >
            <PlusIcon size={20} />
          </button>
        </div>

        <div className="lib-tabs">
          <button
            type="button"
            tabIndex={-1}
            className={`lib-tab ${tab === "folders" ? "active" : ""}`}
            onClick={() => setTab("folders")}
          >
            Folders
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`lib-tab ${tab === "all" ? "active" : ""}`}
            onClick={() => setTab("all")}
          >
            All
          </button>
        </div>

        <div className="lib-list">
          <button
            type="button"
            tabIndex={-1}
            className={`lib-row ${page === "library" ? "active" : ""}`}
            aria-current={page === "library" ? "page" : undefined}
            onClick={() => setPage("library")}
          >
            <span className="lib-thumb"><LibraryIcon size={22} /></span>
            <span className="lib-meta">
              <span className="lib-row-name">Library</span>
              <span className="lib-row-type">All songs</span>
            </span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`lib-row ${page === "favorites" ? "active" : ""}`}
            aria-current={page === "favorites" ? "page" : undefined}
            onClick={() => setPage("favorites")}
          >
            <span className="lib-thumb" style={{ background: "var(--liked-grad)" }}><HeartFilledIcon size={20} /></span>
            <span className="lib-meta">
              <span className="lib-row-name">Liked Songs</span>
              <span className="lib-row-type">Playlist</span>
            </span>
          </button>
          {tab === "folders" &&
            tree.map((node) => <FolderRow key={node.id} node={node} depth={0} onOpen={openFolder} />)}
          {tab === "all" &&
            flatten(tree).map((n) => <FlatFolderRow key={n.id} node={n} onOpen={openFolder} />)}

        </div>

        <div className="lib-footer">
          <span className="dot" /> Local-first · runs on this machine
        </div>
      </div>
    </aside>
  );
}

function FolderRow({
  node,
  depth,
  onOpen,
}: {
  node: FolderNode;
  depth: number;
  onOpen: (id: number) => void;
}) {
  const [open, setOpen] = useState(true);
  const drop = useFolderDrop(node.id, node.name);
  const hasChildren = node.children.length > 0;
  return (
    <>
      {/* The expand control is a SIBLING of the row button, not a span nested
          inside it — a nested interactive element is invalid HTML and was
          unreachable by keyboard. */}
      <div className="lib-row-group" style={{ paddingLeft: 8 + depth * 14 }}>
        <button
          type="button"
          tabIndex={-1}
          className={`lib-row ${drop.over ? "drop-over" : ""}`}
          onClick={() => onOpen(node.id)}
          onDragOver={drop.onDragOver}
          onDragLeave={drop.onDragLeave}
          onDrop={drop.onDrop}
        >
          <span className="lib-thumb" style={{ width: 32, height: 32 }}>
            {node.coverPath ? (
              <CoverArt src={folderCoverUrl(node.id)} video={!!node.coverVideo} size={32} />
            ) : (
              <FolderIcon size={16} />
            )}
          </span>
          <span className="lib-meta">
            <span className="lib-row-name">{node.name}</span>
            <span className="lib-row-type">Folder</span>
          </span>
        </button>
        {hasChildren && (
          <button
            type="button"
            tabIndex={-1}
            className={`lib-toggle ${open ? "" : "closed"}`}
            aria-label={open ? `Collapse ${node.name}` : `Expand ${node.name}`}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronDownIcon size={14} />
          </button>
        )}
      </div>
      {/* Always mounted: collapsing sets grid-template-rows 1fr→0fr (animated)
          plus visibility:hidden, which is what keeps the transition smooth AND
          stops keyboard focus reaching collapsed descendants. Unmounting the
          children gave an instant, jarring snap. */}
      {hasChildren && (
        <div className={`lib-nested ${open ? "" : "closed"}`}>
          <div className="lib-nested-body">
            {node.children.map((child) => (
              <FolderRow key={child.id} node={child} depth={depth + 1} onOpen={onOpen} />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** One flat (non-nested) folder row in the "All" tab — same drop behaviour. */
function FlatFolderRow({ node, onOpen }: { node: FolderNode; onOpen: (id: number) => void }) {
  const drop = useFolderDrop(node.id, node.name);
  return (
    <button
      type="button"
      tabIndex={-1}
      className={`lib-row ${drop.over ? "drop-over" : ""}`}
      onClick={() => onOpen(node.id)}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
    >
      <span className="lib-thumb">
        {node.coverPath ? (
          <CoverArt src={folderCoverUrl(node.id)} video={!!node.coverVideo} size={48} />
        ) : (
          <FolderIcon size={20} />
        )}
      </span>
      <span className="lib-meta">
        <span className="lib-row-name">{node.name}</span>
        <span className="lib-row-type">Folder · {node.totalSongCount} songs</span>
      </span>
    </button>
  );
}

function flatten(nodes: FolderNode[]): FolderNode[] {
  const out: FolderNode[] = [];
  for (const n of nodes) {
    out.push(n);
    out.push(...flatten(n.children));
  }
  return out;
}
