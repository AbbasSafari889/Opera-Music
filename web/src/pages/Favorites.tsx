import { useMemo } from "react";
import { useApp } from "../state/AppContext";
import { usePaginatedSongs } from "../hooks/usePaginatedSongs";
import { SongList } from "../components/SongList";
import { ErrorState, SkeletonRows } from "../components/States";
import { toast } from "../toast";

export function Favorites() {
  const { playQueue } = useApp();
  const query = useMemo(() => ({ favoriteOnly: true }), []);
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
  } = usePaginatedSongs(query, "favorites");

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
          <h1>Liked Songs</h1>
          <button
            type="button"
            className="btn primary"
            disabled={total === 0}
            onClick={() => void playAll()}
          >
            Play
          </button>
        </div>
        <p>{total > 0 ? `${total.toLocaleString("en-US")} song${total === 1 ? "" : "s"}` : "Songs you've starred."}</p>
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
          removeOnUnfavorite
          emptyMessage="No favorites yet — tap the heart on any song to star it."
        />
      )}
    </div>
  );
}
