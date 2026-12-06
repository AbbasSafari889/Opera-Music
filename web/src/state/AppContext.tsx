import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { player } from "../audio/player";
import { onFavorites, onSongs } from "../live";
import { audioUrl, coverUrl } from "../types";
import type { Page, RepeatMode, Settings, Song } from "../types";
import { api } from "../api";

export interface PlaybackState {
  queue: Song[];
  currentIndex: number;
  currentSong: Song | null;
  playing: boolean;
  currentTime: number;
  duration: number;
}

interface AppContextValue extends PlaybackState {
  page: Page;
  setPage: (p: Page) => void;
  /** Global search text — header input writes, Library filters by it. */
  search: string;
  setSearch: (v: string) => void;
  /** Right-hand Now Playing panel (cover/artist/folder detail). */
  npOpen: boolean;
  setNpOpen: (open: boolean) => void;
  volume: number;
  setVolume: (v: number) => void;
  repeat: RepeatMode;
  cycleRepeat: () => void;
  shuffle: boolean;
  toggleShuffle: () => void;
  gamingMode: boolean;
  toggleGamingMode: () => void;
  playSong: (song: Song, queue?: Song[]) => void;
  playQueue: (queue: Song[], index: number) => void;
  /** Insert a song right after the current track (context menu "Play next"). */
  playNext: (song: Song) => void;
  /** Append a song to the end of the queue (context menu "Add to queue"). */
  addToQueue: (song: Song) => void;
  togglePlay: () => void;
  next: () => void;
  prev: () => void;
  seek: (t: number) => void;
  seekBy: (s: number) => void;
  reorderQueue: (from: number, to: number) => void;
  setQueue: Dispatch<SetStateAction<Song[]>>;
  /** Remove a song from the queue; if it's the current track, stop it cleanly. */
  removeFromQueue: (songId: number) => void;
  /** Pending folder to open when navigating to the Folders page. */
  folderFocus: number | null;
  setFolderFocus: (id: number | null) => void;
  openFolder: (id: number) => void;
  settings: Settings;
  setSettings: (patch: Partial<Settings>) => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

const initialSettings: Settings = {
  volume: 0.8,
  repeatMode: "off",
  shuffle: 0,
  gamingMode: 0,
  scanDir: "",
  shortcuts: {},
};

/**
 * Playback session: queue ids + current track + position, so closing the app
 * and reopening it lands you exactly where you left off.
 */
const SESSION_KEY = "opera-session";

interface SavedSession {
  ids: number[];
  currentId: number | null;
  position: number;
  at: number;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState<Page>("home");
  const [search, setSearch] = useState("");
  const [npOpen, setNpOpenState] = useState(false);

  // Playback — the "now playing" track is tracked by its id, so reordering or
  // removing songs from the queue never makes the player point at the wrong track.
  const [queue, setQueue] = useState<Song[]>([]);
  const [currentId, setCurrentId] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [repeat, setRepeat] = useState<RepeatMode>("off");
  const [shuffle, setShuffle] = useState(false);
  const [gamingMode, setGamingMode] = useState(false);

  // Folder navigation focus (lets the sidebar open a specific folder on Folders page).
  const [folderFocus, setFolderFocus] = useState<number | null>(null);

  // Settings
  const [settings, setSettingsState] = useState<Settings>(initialSettings);

  // Refs to avoid stale closures in event handlers / callbacks. Handlers keep
  // these current themselves; the effect below reconciles anything that only
  // went through setState. (This used to run *during render*, which mutates
  // refs as a render side effect — illegal under Concurrent/StrictMode.)
  const queueRef = useRef<Song[]>([]);
  const currentIdRef = useRef<number | null>(null);
  const repeatRef = useRef<RepeatMode>("off");
  const shuffleRef = useRef(false);
  const gamingModeRef = useRef(false);
  const lastTimeUiUpdate = useRef(0);
  const shuffleHistory = useRef<number[]>([]);
  const skipNextVolumePersist = useRef(true);

  // Consecutive playback errors. Lets us skip a broken file without looping
  // forever on repeat-all when every file in the queue is broken.
  const errorStreak = useRef(0);
  // Pending auto-skip after a playback error — cancelled whenever the user
  // picks a track themselves, so a manual Next never double-advances.
  const errorSkipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    queueRef.current = queue;
    currentIdRef.current = currentId;
    repeatRef.current = repeat;
    shuffleRef.current = shuffle;
  }, [queue, currentId, repeat, shuffle]);

  // Derive the index and now-playing song from the current id, so any queue
  // mutation re-derives them instead of drifting from a stale numeric index.
  const currentIndex = currentId === null ? -1 : queue.findIndex((s) => s.id === currentId);
  const currentSong = currentIndex >= 0 ? queue[currentIndex] : null;

  const applySettings = useCallback((s: Settings) => {
    // Arm the skip ONLY when the element's volume actually changes: an
    // already-equal value fires no volumechange, and an armed-but-never-
    // consumed flag used to swallow the next REAL user adjustment.
    skipNextVolumePersist.current = Math.abs(s.volume - player.volume) > 1e-4;
    player.setVolume(s.volume);
    repeatRef.current = s.repeatMode;
    shuffleRef.current = s.shuffle === 1;
    gamingModeRef.current = s.gamingMode === 1;
    setRepeat(s.repeatMode);
    setShuffle(s.shuffle === 1);
    setGamingMode(s.gamingMode === 1);
  }, []);

  // Load settings on mount.
  useEffect(() => {
    api
      .getSettings()
      .then(({ settings: s }) => {
        setSettingsState(s);
        applySettings(s);
      })
      .catch(() => {
        // Still push the defaults onto the element: otherwise the UI shows 80%
        // while <audio> keeps its own 100% default and they never agree.
        applySettings(initialSettings);
      });
  }, [applySettings]);

  // Debounced persist helper for high-frequency state (volume) — avoids
  // hammering the API on every drag tick of the volume slider.
  const volumeSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Last value still waiting on its debounce — flushed with keepalive when the
  // page goes away, so a close within the 400 ms window loses nothing.
  const pendingVolume = useRef<number | null>(null);
  const persistVolume = useCallback((v: number) => {
    setSettingsState((s) => ({ ...s, volume: v }));
    pendingVolume.current = v;
    if (volumeSaveTimer.current) clearTimeout(volumeSaveTimer.current);
    volumeSaveTimer.current = setTimeout(() => {
      volumeSaveTimer.current = null;
      api.updateSettings({ volume: v }).then(
        () => {
          if (pendingVolume.current === v) pendingVolume.current = null;
        },
        () => undefined,
      );
    }, 400);
  }, []);

  // Persist shuffle / repeat changes immediately (low-frequency toggles).
  const persistShuffle = useCallback((on: boolean) => {
    setSettingsState((s) => ({ ...s, shuffle: on ? 1 : 0 }));
    api.updateSettings({ shuffle: on ? 1 : 0 }).catch(() => undefined);
  }, []);
  const persistRepeat = useCallback((mode: RepeatMode) => {
    setSettingsState((s) => ({ ...s, repeatMode: mode }));
    api.updateSettings({ repeatMode: mode }).catch(() => undefined);
  }, []);
  const persistGamingMode = useCallback((on: boolean) => {
    setSettingsState((s) => ({ ...s, gamingMode: on ? 1 : 0 }));
    api.updateSettings({ gamingMode: on ? 1 : 0 }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (gamingMode) {
      document.documentElement.dataset.gaming = "1";
    } else {
      delete document.documentElement.dataset.gaming;
    }
    window.desktopBridge?.setGamingMode?.(gamingMode);
  }, [gamingMode]);

  // Session persistence (queue + track + position across restarts) ----
  const sessionSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPosSave = useRef(0);
  /** True once the mount-time restore has fully settled (or found nothing). */
  const sessionRestoreDone = useRef(false);

  const persistSession = useCallback((immediate = false) => {
    const write = () => {
      sessionSaveTimer.current = null;
      try {
        const ids = queueRef.current.map((s) => s.id);
        if (ids.length === 0) {
          if (window.desktopBridge) window.desktopBridge.setPreference(SESSION_KEY, null);
          else localStorage.removeItem(SESSION_KEY);
          return;
        }
        const payload: SavedSession = {
          ids,
          currentId: currentIdRef.current,
          position: player.currentTime,
          at: Date.now(),
        };
        const saved = JSON.stringify(payload);
        if (window.desktopBridge) window.desktopBridge.setPreference(SESSION_KEY, saved);
        else localStorage.setItem(SESSION_KEY, saved);
      } catch {
        /* storage unavailable/full — session restore is best-effort */
      }
    };
    if (sessionSaveTimer.current) clearTimeout(sessionSaveTimer.current);
    if (immediate) write();
    else sessionSaveTimer.current = setTimeout(write, 400);
  }, []);

  // Queue/current-track changes → save (debounced).
  //
  // The very first run happens on mount, while the queue is still empty and the
  // restore below hasn't fetched yet. Writing then would `removeItem` the saved
  // session, so a slow or failing /songs/by-ids wiped it permanently. Skip it.
  // Under StrictMode the effect ALSO re-runs on the simulated remount (so the
  // firstPersist guard alone is not enough) — hold off until the restore has
  // fully settled.
  const firstPersist = useRef(true);
  useEffect(() => {
    if (firstPersist.current) {
      firstPersist.current = false;
      return;
    }
    if (!sessionRestoreDone.current) return;
    persistSession();
  }, [queue, currentId, persistSession]);

  // Flush the exact position — and any still-debounced volume — when the page
  // goes away (close/quit/reload). The volume PATCH uses `keepalive` so the
  // request survives the document dying; the normal debounced call would be
  // cut off and the last slider tick would be silently lost.
  useEffect(() => {
    const flush = () => {
      if (sessionRestoreDone.current || queueRef.current.length > 0) persistSession(true);
      const v = pendingVolume.current;
      if (v !== null) {
        pendingVolume.current = null;
        fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ volume: v }),
          keepalive: true,
        }).catch(() => undefined);
      }
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, [persistSession]);

  // Restore the previous session once on mount: queue, track, position.
  // Restored *paused* — reopening an app should never blast audio unexpectedly.
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    void (async () => {
      let raw: string | null = null;
      try {
        raw = window.desktopBridge?.getPreference(SESSION_KEY) ?? localStorage.getItem(SESSION_KEY);
      } catch {
        return;
      }
      if (!raw) return;
      let saved: SavedSession;
      try {
        saved = JSON.parse(raw) as SavedSession;
      } catch {
        return;
      }
      if (!saved || !Array.isArray(saved.ids) || saved.ids.length === 0) return;
      // Defensive: an old session could hold duplicates, which break the
      // id → index derivation (see addToQueue).
      const ids = [...new Set(saved.ids.filter((v) => Number.isInteger(v)))];
      if (ids.length === 0) return;
      let songs: Song[] = [];
      try {
        songs = (await api.getSongsByIds(ids)).songs;
      } catch {
        return;
      }
      // Never clobber a queue the user already built this session.
      if (queueRef.current.length > 0 || songs.length === 0) return;
      queueRef.current = songs;
      setQueue(songs);
      const cur = saved.currentId != null ? songs.find((s) => s.id === saved.currentId) : undefined;
      if (cur) {
        currentIdRef.current = cur.id;
        setCurrentId(cur.id);
        setDuration(cur.duration ?? 0);
        const pos = Number.isFinite(saved.position) && saved.position > 0 ? saved.position : 0;
        // A position past the track's real duration (file replaced since the
        // session was saved) would seek past the end and fire `ended` — with
        // repeat-all that starts PLAYBACK on reopen. Clamp it.
        const maxPos = cur.duration && cur.duration > 0 ? Math.max(0, cur.duration - 1) : 0;
        const clamped = maxPos > 0 ? Math.min(pos, maxPos) : pos;
        if (clamped > 0) setCurrentTime(clamped);
        player.load(audioUrl(cur.id), false, clamped);
      }
    })().finally(() => {
      sessionRestoreDone.current = true;
    });
  }, []);

  // Subscribe to player events.
  //
  // handleEnded / handleError / next are all useCallback([commitPlay]) with a
  // stable commitPlay, so the first-render bindings the [] effect captures are
  // the same functions for the lifetime of the app.
  useEffect(() => {
    const unsub = player.subscribe((e) => {
      switch (e.type) {
        case "timeupdate": {
          // While hidden (in-game / minimized / tray), skip React UI state updates
          // so the renderer uses near-zero CPU; sync exact time on visibilitychange.
          const now = Date.now();
          if (!document.hidden && (!gamingModeRef.current || now - lastTimeUiUpdate.current >= 1000)) {
            lastTimeUiUpdate.current = now;
            setCurrentTime(e.currentTime);
            if (Number.isFinite(e.duration)) setDuration(e.duration);
          }
          // Throttled position checkpoint (15s in Gaming Mode, 5s normally).
          const posInterval = gamingModeRef.current ? 15000 : 5000;
          if (now - lastPosSave.current > posInterval) {
            lastPosSave.current = now;
            persistSession(true);
          }
          break;
        }
        case "durationchange":
          // el.duration is NaN before metadata and Infinity for live streams.
          // timeupdate already guards this; this branch did not, and a NaN here
          // made the progress slider's max/value NaN.
          if (Number.isFinite(e.duration) && e.duration > 0) setDuration(e.duration);
          break;
        case "play":
          setPlaying(true);
          // A track that actually starts clears the broken-file streak.
          errorStreak.current = 0;
          break;
        case "pause":
          setPlaying(false);
          break;
        case "volumechange":
          if (skipNextVolumePersist.current) {
            skipNextVolumePersist.current = false;
            break;
          }
          // Persist the new volume (debounced) so it survives reloads, no
          // matter whether the change came from the PlayerBar, keyboard, etc.
          persistVolume(e.volume);
          break;
        case "ended":
          handleEnded();
          break;
        case "error":
          // Decode/network failure — nothing emits a pause for us, so clear the
          // "playing" flag here or the UI stays stuck on the pause glyph.
          setPlaying(false);
          handleError();
          break;
      }
    });
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden) setCurrentTime(player.currentTime);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  /** Play a specific song in the queue (by id) and update the index ref. */
  const commitPlay = useCallback((q: Song[], id: number) => {
    // A deliberate pick supersedes any pending error auto-skip.
    if (errorSkipTimer.current !== null) {
      clearTimeout(errorSkipTimer.current);
      errorSkipTimer.current = null;
    }
    const sameTrack = currentIdRef.current === id;
    queueRef.current = q;
    setQueue(q);
    setCurrentId(id);
    currentIdRef.current = id;
    // A track change must not inherit the previous track's duration/position:
    // if the new file never loads, the progress bar used to keep showing the
    // dead track's time indefinitely.
    if (!sameTrack) {
      const target = q.find((s) => s.id === id);
      setCurrentTime(0);
      setDuration(target?.duration ?? 0);
    }
    // Clicking the current track should restart it (the queue patch below and
    // the explicit seek both assume a fresh start).
    if (sameTrack) player.seek(0);
    player.load(audioUrl(id), true);
    // Play history (server de-dupes rapid re-plays); errors are non-fatal.
    api
      .recordPlay(id)
      .then((r) => {
        if (r && typeof r.playCount === "number") {
          setQueue((prev) =>
            prev.map((s) =>
              s.id === id ? { ...s, playCount: r.playCount, lastPlayedAt: r.lastPlayedAt } : s,
            ),
          );
        }
      })
      .catch(() => undefined);
  }, []);

  const playSong = useCallback((song: Song, newQueue?: Song[]) => {
    const q = newQueue && newQueue.length ? newQueue : [song];
    const idx = q.findIndex((s) => s.id === song.id);
    const start = idx >= 0 ? idx : 0;
    setDuration(song.duration ?? 0);
    // An explicit pick brings the detail panel back even if closed earlier.
    // Auto-advance deliberately never touches npOpen, so a dismissed panel
    // stays dismissed across track changes.
    setNpOpenState(true);
    commitPlay(q, q[start].id);
  }, [commitPlay]);

  const playQueue = useCallback((q: Song[], index: number) => {
    if (q.length === 0) return;
    const start = index >= 0 && index < q.length ? index : 0;
    setNpOpenState(true);
    commitPlay(q, q[start].id);
  }, [commitPlay]);

  // Manual open/close from the header button or the panel's X.
  const setNpOpen = useCallback((open: boolean) => {
    setNpOpenState(open);
  }, []);

  const playNext = useCallback((song: Song) => {
    const q = queueRef.current;
    const cur = currentIdRef.current;
    if (cur === song.id) return; // Already playing this track; don't displace it
    // Nothing playing yet → "play next" degenerates to just playing it. When
    // the queue still holds songs but the now-playing row was removed
    // (currentId === null), keep them and insert the new song at the front.
    if (q.length === 0) {
      commitPlay([song], song.id);
      return;
    }
    if (cur === null) {
      const without = q.filter((s) => s.id !== song.id);
      commitPlay([song, ...without], song.id);
      return;
    }
    // De-dupe: drop any existing copy so the song moves rather than doubles.
    const without = q.filter((s) => s.id !== song.id);
    const idx = without.findIndex((s) => s.id === cur);
    const at = idx + 1;
    const next = [...without.slice(0, at), song, ...without.slice(at)];
    queueRef.current = next;
    setQueue(next);
  }, [commitPlay]);

  const addToQueue = useCallback((song: Song) => {
    const q = queueRef.current;
    if (currentIdRef.current === song.id) return; // Already playing; don't displace to back
    // Empty queue → nothing to append to; start a fresh paused-at-track queue
    // so the player bar shows the song and Play works immediately.
    if (q.length === 0) {
      queueRef.current = [song];
      setQueue([song]);
      currentIdRef.current = song.id;
      setCurrentId(song.id);
      setDuration(song.duration ?? 0);
      player.load(audioUrl(song.id), false);
      return;
    }
    // A non-empty queue whose now-playing row was removed (currentId === null)
    // must NOT be replaced by the appended song — de-dupe and append instead.
    if (currentIdRef.current === null) {
      const next = [...q.filter((s) => s.id !== song.id), song];
      queueRef.current = next;
      setQueue(next);
      return;
    }
    // De-dupe: currentId is a single id, so two copies of the same song make
    // findIndex() always land on the first one and the queue highlights/tracks
    // the wrong row. Move the existing entry to the back instead.
    const next = [...q.filter((s) => s.id !== song.id), song];
    queueRef.current = next;
    setQueue(next);
  }, []);

  const togglePlay = useCallback(() => player.toggle(), []);

  const next = useCallback(() => {
    // Manual advance (or a natural end) supersedes a pending error auto-skip.
    if (errorSkipTimer.current !== null) {
      clearTimeout(errorSkipTimer.current);
      errorSkipTimer.current = null;
    }
    const q = queueRef.current;
    const current = currentIdRef.current;
    if (q.length === 0 || current === null) return;
    let idx = q.findIndex((s) => s.id === current);
    if (shuffleRef.current && q.length > 1) {
      shuffleHistory.current.push(current);
      if (shuffleHistory.current.length > 100) shuffleHistory.current.shift();
      let nextIdx = idx;
      while (nextIdx === idx) nextIdx = Math.floor(Math.random() * q.length);
      commitPlay(q, q[nextIdx].id);
      return;
    }
    idx++;
    if (idx < q.length) {
      commitPlay(q, q[idx].id);
    } else if (repeatRef.current === "all" && q.length > 0) {
      commitPlay(q, q[0].id);
    } else {
      player.pause();
      player.seek(0);
    }
  }, [commitPlay]);

  /**
   * Natural end of a track.
   *
   * Everything except repeat-one is delegated to next() so the two paths cannot
   * drift. The old copy-pasted version only flipped React state at the end of
   * the queue instead of also seeking the element back to 0, which left
   * <audio> parked at `duration` — pressing Play then re-fired `ended`
   * immediately and the button looked dead.
   */
  const handleEnded = useCallback(() => {
    if (repeatRef.current === "one") {
      player.seek(0);
      player.play();
      // A finished listen counts as a play (server's 30s window keeps
      // sub-minute loops honest).
      if (currentIdRef.current !== null) {
        api.recordPlay(currentIdRef.current).catch(() => undefined);
      }
      return;
    }
    next();
  }, [next]);

  /**
   * A file that will not decode or cannot be fetched: skip it instead of
   * parking the queue. The streak caps consecutive skips, so repeat-all over a
   * queue of broken files stops rather than spinning forever.
   */
  const handleError = useCallback(() => {
    const q = queueRef.current;
    errorStreak.current += 1;
    if (q.length <= 1 || errorStreak.current > q.length) return;
    if (errorSkipTimer.current !== null) clearTimeout(errorSkipTimer.current);
    errorSkipTimer.current = setTimeout(() => {
      errorSkipTimer.current = null;
      next();
    }, 250);
  }, [next]);

  const prev = useCallback(() => {
    const q = queueRef.current;
    const current = currentIdRef.current;
    if (q.length === 0 || current === null) return;
    // Restart the current track if we're more than ~3s in, else go to previous.
    if (player.currentTime > 3) {
      player.seek(0);
      return;
    }
    if (shuffleRef.current && shuffleHistory.current.length > 0) {
      // Consume history entries until one still exists in the queue: a
      // popped-but-removed id used to be silently destroyed (one Back press
      // ate two history slots) and stale entries from a previous shuffle run
      // could jump to an unexpected track.
      while (shuffleHistory.current.length > 0) {
        const prevId = shuffleHistory.current.pop()!;
        if (q.some((s) => s.id === prevId)) {
          commitPlay(q, prevId);
          return;
        }
      }
    }
    let idx = q.findIndex((s) => s.id === current);
    idx--;
    if (idx >= 0) {
      commitPlay(q, q[idx].id);
    } else {
      player.seek(0);
    }
  }, [commitPlay]);

  const seek = useCallback((t: number) => player.seek(t), []);
  const seekBy = useCallback((s: number) => player.seekBy(s), []);

  const reorderQueue = useCallback((from: number, to: number) => {
    // Compute outside the state updater: updaters must be pure (React may run
    // them twice), so no ref writes or player calls inside them.
    const arr = [...queueRef.current];
    if (from < 0 || from >= arr.length || to < 0 || to >= arr.length || from === to) return;
    const [moved] = arr.splice(from, 1);
    arr.splice(to, 0, moved);
    queueRef.current = arr;
    setQueue(arr);
  }, []);

  const removeFromQueue = useCallback((songId: number) => {
    const next = queueRef.current.filter((s) => s.id !== songId);
    queueRef.current = next;
    setQueue(next);
    // If we just removed the now-playing track, stop playback and clear it.
    if (currentIdRef.current === songId) {
      player.unload();
      setCurrentId(null);
      currentIdRef.current = null;
      setCurrentTime(0);
      setDuration(0);
    }
  }, []);

  const openFolder = useCallback((id: number) => {
    setFolderFocus(id);
    setPage("folders");
  }, []);
  const setVolume = useCallback((v: number) => {
    player.setVolume(v);
  }, []);

  const toggleShuffle = useCallback(() => {
    // Computed OUTSIDE the updater (updaters must be pure — React may run
    // them twice, and side effects inside them double-fired the PATCH).
    const next = !shuffleRef.current;
    shuffleRef.current = next;
    setShuffle(next);
    // A fresh shuffle run must not inherit the old history: Prev used to pop
    // stale ids and jump to a track the user never heard in this run.
    shuffleHistory.current = [];
    persistShuffle(next);
  }, [persistShuffle]);

  const cycleRepeat = useCallback(() => {
    const order: RepeatMode[] = ["off", "all", "one"];
    const next = order[(order.indexOf(repeatRef.current) + 1) % order.length];
    repeatRef.current = next;
    setRepeat(next);
    persistRepeat(next);
  }, [persistRepeat]);

  const toggleGamingMode = useCallback(() => {
    const next = !gamingModeRef.current;
    gamingModeRef.current = next;
    setGamingMode(next);
    persistGamingMode(next);
  }, [persistGamingMode]);

  const setSettings = useCallback(async (patch: Partial<Settings>) => {
    const next = { ...(await api.updateSettings(patch)).settings };
    // The PATCH response is the server's FULL settings blob. A volume still
    // inside its 400 ms debounce hasn't been sent yet, so applying the whole
    // response would revert it (and the resulting volumechange would re-persist
    // the old value). Overlay the pending volume when one exists.
    if (pendingVolume.current !== null) next.volume = pendingVolume.current;
    // Same for a shuffle/repeat toggle whose own PATCH is still in flight —
    // an older blob response used to flip the UI back for a moment.
    if (patch.shuffle === undefined) next.shuffle = shuffleRef.current ? 1 : 0;
    else if ((next.shuffle === 1) !== shuffleRef.current) shuffleHistory.current = [];
    if (patch.repeatMode === undefined) next.repeatMode = repeatRef.current;
    if (patch.gamingMode === undefined) next.gamingMode = gamingModeRef.current ? 1 : 0;
    setSettingsState(next);
    applySettings(next);
  }, [applySettings]);

  // Favorite toggles happen in four places (now-playing panel, player bar,
  // song-row hearts, Home's context menu) and only the first two used to
  // patch the queue — liking from a list left the panel showing a stale
  // heart. Patching here, at the single notify choke point, keeps every
  // now-playing surface in step no matter which one fired; list views
  // already refetch through their own onFavorites subscriptions.
  useEffect(
    () =>
      onFavorites((detail) => {
        const updated = detail?.song;
        if (!updated) return;
        setQueue((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      }),
    [],
  );

  // Sync queue when songs are deleted, edited or moved across the library
  useEffect(() => {
    let revision = 0;
    return onSongs(() => {
      const request = ++revision;
      const requestedIds = new Set(queueRef.current.map((s) => s.id));
      if (requestedIds.size === 0) return;
      api
        .getSongsByIds([...requestedIds])
        .then(({ songs: fresh }) => {
          if (request !== revision) return;
          const freshMap = new Map(fresh.map((s) => [s.id, s]));
          const next = queueRef.current
            .filter((s) => !requestedIds.has(s.id) || freshMap.has(s.id))
            .map((s) => freshMap.get(s.id) ?? s);
          // A deletion shrinks the list; a title/artist edit keeps its length
          // equal but must STILL reach the queue — Now Playing, the player bar
          // and MediaSession used to show the stale title until restart.
          const sameSong = (a: Song, b: Song) =>
            a.id === b.id &&
            a.displayTitle === b.displayTitle &&
            a.artist === b.artist &&
            a.album === b.album &&
            a.favorite === b.favorite &&
            a.appFolderId === b.appFolderId &&
            a.coverPath === b.coverPath &&
            a.coverVideo === b.coverVideo &&
            a.duration === b.duration &&
            a.filePath === b.filePath &&
            a.updatedAt === b.updatedAt;
          const changed =
            next.length !== queueRef.current.length ||
            next.some((s, i) => !sameSong(s, queueRef.current[i]));
          if (!changed) return;
          if (currentIdRef.current !== null && requestedIds.has(currentIdRef.current) && !freshMap.has(currentIdRef.current)) {
            player.unload();
            setCurrentId(null);
            currentIdRef.current = null;
            setCurrentTime(0);
            setDuration(0);
          }
          queueRef.current = next;
          setQueue(next);
        })
        .catch(() => undefined);
    });
  }, []);

  // Tray bridge (desktop only): keep the tray now-playing line in sync with
  // playback, and route tray commands into the same actions as the UI buttons.
  //
  // Cross-source dedupe: a hardware media key can arrive BOTH as a global
  // shortcut (tray channel) and as a Media Session action. The first wins;
  // an identical command from the *other* source within 400ms is dropped so
  // Next never skips two tracks. Same-source rapid presses still pass.
  const lastTransport = useRef<{ type: string; source: string; at: number } | null>(null);
  const guardTransport = useCallback((type: string, source: string): boolean => {
    const now = Date.now();
    const last = lastTransport.current;
    if (last && last.type === type && last.source !== source && now - last.at < 400) {
      return false;
    }
    lastTransport.current = { type, source, at: now };
    return true;
  }, []);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== window) return;
      const data = ev.data as { type?: string; command?: string } | null;
      if (!data || data.type !== "opera-tray-command") return;
      switch (data.command) {
        case "toggle-play":
          if (guardTransport("transport", "tray")) togglePlay();
          break;
        case "next":
          if (guardTransport("next", "tray")) next();
          break;
        case "prev":
          if (guardTransport("prev", "tray")) prev();
          break;
        case "toggle-gaming-mode":
          toggleGamingMode();
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [togglePlay, next, prev, toggleGamingMode, guardTransport]);

  useEffect(() => {
    if (!window.desktopBridge) return;
    const title = currentSong?.displayTitle ?? "";
    window.desktopBridge.setNowPlaying(title, playing);
  }, [currentSong, playing]);

  // ---- OS media integration (Windows Now Playing / media keys / taskbar) ----
  // Chromium exposes navigator.mediaSession: metadata + transport handlers the
  // OS routes hardware media keys and the volume-flyout controls through.
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    if (currentSong) {
      try {
        ms.metadata = new MediaMetadata({
          title: currentSong.displayTitle,
          artist: currentSong.artist || "Unknown artist",
          album: currentSong.album || "",
          artwork: [
            {
              src: new URL(coverUrl(currentSong.id), window.location.href).href,
              sizes: "512x512",
              type: "image/png",
            },
          ],
        });
      } catch {
        /* metadata unsupported — ignore */
      }
    } else {
      ms.metadata = null;
    }
    ms.playbackState = playing ? "playing" : "paused";
  }, [currentSong, playing]);

  // Transport handlers — registered once; deduped against the global-shortcut
  // path so one hardware keypress never triggers both routes (see guard above).
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const set = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* action not supported on this platform */
      }
    };
    set("play", () => {
      if (guardTransport("transport", "media")) player.play();
    });
    set("pause", () => {
      if (guardTransport("transport", "media")) player.pause();
    });
    set("previoustrack", () => {
      if (guardTransport("prev", "media")) prev();
    });
    set("nexttrack", () => {
      if (guardTransport("next", "media")) next();
    });
    set("seekbackward", (d) => player.seekBy(-(d?.seekOffset ?? 10)));
    set("seekforward", (d) => player.seekBy(d?.seekOffset ?? 10));
    set("seekto", (d) => {
      if (d && typeof d.seekTime === "number") player.seek(d.seekTime);
    });
    return () => {
      (["play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward", "seekto"] as const).forEach(
        (a) => set(a, null),
      );
    };
  }, [prev, next, guardTransport]);

  // OS progress bar (Now Playing flyout position) — throttled by timeupdate rate.
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms || !ms.setPositionState) return;
    if (!duration || !Number.isFinite(duration) || duration <= 0) return;
    try {
      ms.setPositionState({
        duration,
        position: Math.min(currentTime, duration),
        playbackRate: 1,
      });
    } catch {
      /* position out of range (seeking) — ignore */
    }
  }, [currentTime, duration]);

  const value = useMemo<AppContextValue>(
    () => ({
      page,
      setPage,
      search,
      setSearch,
      npOpen,
      setNpOpen,
      queue,
      currentIndex,
      currentSong,
      playing,
      currentTime,
      duration,
      volume: settings.volume,
      setVolume,
      repeat,
      cycleRepeat,
      shuffle,
      toggleShuffle,
      gamingMode,
      toggleGamingMode,
      playSong,
      playQueue,
      playNext,
      addToQueue,
      togglePlay,
      next,
      prev,
      seek,
      seekBy,
      reorderQueue,
      setQueue,
      removeFromQueue,
      folderFocus,
      setFolderFocus,
      openFolder,
      settings,
      setSettings,
    }),
    [
      page,
      search,
      npOpen,
      setNpOpen,
      queue,
      currentIndex,
      currentSong,
      playing,
      currentTime,
      duration,
      settings,
      setVolume,
      repeat,
      cycleRepeat,
      shuffle,
      toggleShuffle,
      gamingMode,
      toggleGamingMode,
      playSong,
      playQueue,
      playNext,
      addToQueue,
      togglePlay,
      next,
      prev,
      seek,
      seekBy,
      reorderQueue,
      setQueue,
      removeFromQueue,
      folderFocus,
      setFolderFocus,
      openFolder,
      setSettings,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}
