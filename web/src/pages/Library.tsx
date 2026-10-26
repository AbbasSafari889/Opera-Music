import { useEffect, useMemo, useState } from "react";
import { useApp } from "../state/AppContext";
import { usePaginatedSongs } from "../hooks/usePaginatedSongs";
import { SongList } from "../components/SongList";
import { ErrorState, SkeletonRows } from "../components/States";
import { toast } from "../toast";

export function Library() {
  const { playQueue, search } = useApp();

  // Typing runs a LIKE scan over four columns plus a count; debounce it so a
  // ten-character query is one request, not twenty.
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Search lives in the global header — this page only renders the results.
  const searchMemo = useMemo(
    () => ({ search: debouncedSearch || undefined }),
    [debouncedSearch],
  );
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
  } = usePaginatedSongs(searchMemo, debouncedSearch);

  const playAll = async () => {
    try {
      const all = await loadAll();
      if (all.length) playQueue(all, 0);
    } catch (e) {
      toast(`Could not start playback: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  return (
    <div className="page">
      <div className="page-header">
        <div className="page-header-row">
          <h1>Library</h1>
          <button
            type="button"
            className="btn primary"
            disabled={total === 0}
            onClick={() => void playAll()}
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
