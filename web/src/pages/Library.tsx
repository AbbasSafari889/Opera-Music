import { useMemo } from "react";
import { useApp } from "../state/AppContext";
import { usePaginatedSongs } from "../hooks/usePaginatedSongs";
import { SongList } from "../components/SongList";
import { ErrorState, SkeletonRows } from "../components/States";

export function Library() {
  const { playQueue, search } = useApp();

  // Search lives in the global header — this page only renders the results.
  const searchMemo = useMemo(() => ({ search: search || undefined }), [search]);
  const { songs, setSongs, total, setTotal, loading, initialLoaded, error, loadMore } = usePaginatedSongs(
    searchMemo,
    search,
  );

  return (
    <div className="page">
      <div className="page-header">
        <div className="page-header-row">
          <h1>Library</h1>
          <button
            type="button"
            className="btn primary"
            disabled={songs.length === 0}
            onClick={() => songs.length && playQueue(songs, 0)}
          >
            Play
          </button>
        </div>
        <p>{total > 0 ? `${total.toLocaleString("en-US")} song${total === 1 ? "" : "s"}` : "Your music library"}</p>
      </div>

      {!initialLoaded ? (
        <SkeletonRows rows={7} />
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
          emptyMessage={
            search
              ? "No results for your search."
              : "Your library is empty. Add a music folder in Settings and scan it."
          }
        />
      )}
    </div>
  );
}
