import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { SongsQuery } from "../api";
import { onFavorites, onSongs } from "../live";
import { useApp } from "../state/AppContext";
import type { Song } from "../types";

/**
 * Loads songs in pages (infinite scroll) for large libraries.
 * - `query`: filter parameters (search / folder / favorites).
 * - `resetKey`: changes whenever the query filters change, forcing a fresh reload.
 * - `pageSize`: how many songs to fetch per request (default 400).
 *
 * Tracks a total so the UI can show "of N" counts without loading everything.
 *
 * Race-safety: every load is tagged with a request sequence. If filters change
 * while a request is in flight, stale responses are ignored, so rapid user
 * triggers never overwrite the view with outdated data (no state glitches).
 */
export function usePaginatedSongs(query: SongsQuery, resetKey: string, pageSize = 400) {
  const { gamingMode } = useApp();
  const effectivePageSize = gamingMode ? Math.min(pageSize, 60) : pageSize;
  const [songs, setSongs] = useState<Song[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offsetRef = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  // Latest rows for loadAll(); a ref avoids re-creating it on every page load.
  const songsRef = useRef<Song[]>([]);
  songsRef.current = songs;

  // Monotonic sequence: bumped on every reset so stale responses are dropped.
  const seqRef = useRef(0);
  // A live-refresh that lands while a page load is in flight must not bump the
  // sequence (that dropped the in-flight response wholesale and reloaded only
  // the pre-flight depth — deep-scrolled rows vanished). Queue it instead.
  const inFlight = useRef(false);
  const refreshQueued = useRef(false);
  const refreshLoadedRef = useRef<() => void>(() => undefined);

  const load = useCallback(
    async (reset: boolean, resetLimit?: number) => {
      const seq = seqRef.current;
      inFlight.current = true;
      setLoading(true);
      try {
        const offset = reset ? 0 : offsetRef.current;
        const { songs: page, total: newTotal } = await api.listSongs({
          ...queryRef.current,
          offset,
          // A caller may ask for count-only (limit: 0) when it needs `total`
          // but renders no rows — avoids shipping a full page nobody reads.
          // A refresh of an already-deep list passes its loaded row count so
          // the reload doesn't collapse thousands of rows back to page one.
          limit: resetLimit ?? queryRef.current.limit ?? effectivePageSize,
          count: true,
        });
        // Ignore if a newer reset happened while this request was in flight.
        if (seq !== seqRef.current) return;
        setTotal(newTotal ?? 0);
        // A concurrent delete/insert can shift `offset` between pages and hand
        // us rows we already have; React would then see duplicate keys.
        setSongs((prev) => {
          const base = reset ? [] : prev;
          const seen = new Set(base.map((s) => s.id));
          const merged = [...base];
          for (const s of page) {
            if (seen.has(s.id)) continue;
            seen.add(s.id);
            merged.push(s);
          }
          return merged;
        });
        offsetRef.current = offset + page.length;
        setError(null);
      } catch (e) {
        if (seq !== seqRef.current) return;
        // Without this the rejection escaped unhandled and the UI silently
        // rendered an empty list as if the library were empty.
        setError(e instanceof Error ? e.message : "Could not load songs");
      } finally {
        // Only clear the spinner if we're still the latest request.
        if (seq === seqRef.current) {
          inFlight.current = false;
          setInitialLoaded(true);
          setLoading(false);
          if (refreshQueued.current) {
            refreshQueued.current = false;
            void refreshLoadedRef.current();
          }
        }
      }
    },
    [effectivePageSize],
  );

  // Reload when the filters (resetKey) change.
  useEffect(() => {
    seqRef.current += 1;
    setSongs([]);
    setTotal(0);
    setInitialLoaded(false);
    setError(null);
    offsetRef.current = 0;
    load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // Live: any cross-view songs mutation (scan, delete, folder move, rename)
  // re-syncs this list without navigating away and back. Refetch everything
  // already loaded (not just page 1) — collapsing a 3000-row scroll back to
  // 400 rows silently discarded the user's place while `total` still said 5000.
  const refreshLoaded = useCallback(() => {
    // An in-flight page load keeps its sequence: queue the refresh for the
    // moment the load settles (see load's finally) instead of invalidating it.
    if (inFlight.current) {
      refreshQueued.current = true;
      return;
    }
    seqRef.current += 1;
    const loadedRows = offsetRef.current;
    offsetRef.current = 0;
    load(true, loadedRows > effectivePageSize ? loadedRows : undefined);
  }, [load, effectivePageSize]);
  refreshLoadedRef.current = refreshLoaded;

  useEffect(() => onSongs(refreshLoaded), [refreshLoaded]);

  /**
   * Full reload from offset 0, exposed so a page can subscribe to events this
   * hook does not listen for. Favorites lists need it: liking a song from the
   * player bar or now-playing panel emits `favorites`, not `songs`, so an open
   * Liked Songs page used to keep showing a row the user had just unliked.
   * Keeps the loaded depth, same as the `songs` refresh above.
   */
  const reload = useCallback(() => {
    refreshLoaded();
  }, [refreshLoaded]);

  // A like/unlike must also refresh a favorites-filtered list. Subscribing
  // unconditionally would refetch 400 rows on every heart press elsewhere.
  const favoriteOnly = query.favoriteOnly === true;
  useEffect(() => {
    if (!favoriteOnly) return;
    return onFavorites(reload);
  }, [favoriteOnly, reload]);

  // Every OTHER list patches the affected row in place instead of reloading:
  // a heart pressed in the now-playing panel or the player bar must light up
  // the matching row here too (and vice versa) without refetching the page.
  useEffect(
    () =>
      onFavorites((detail) => {
        const updated = detail?.song;
        if (!updated) return;
        setSongs((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
      }),
    [],
  );

  const loadMore = useCallback(() => {
    // Avoid overlapping requests and don't fetch past the end.
    if (inFlight.current || loading || error || (offsetRef.current >= total && total > 0)) return;
    load(false);
  }, [loading, error, total, load]);

  /**
   * Every row matching the current filters.
   *
   * "Play" used to queue only the rows scrolled into existence (400 of a
   * 5,000-song library), so playback stopped partway through the list.
   * One request for the remaining rows keeps the button honest.
   */
  const loadAll = useCallback(async (): Promise<Song[]> => {
    const loaded = offsetRef.current;
    const wanted = Math.max(total, loaded);
    if (wanted <= loaded) return songsRef.current;
    const { songs: all } = await api.listSongs({
      ...queryRef.current,
      limit: wanted,
      count: false,
    });
    return all;
  }, [total]);

  return {
    songs,
    setSongs,
    total,
    setTotal,
    loading,
    initialLoaded,
    error,
    reload,
    loadMore,
    loadAll,
  };
}
