/**
 * Player — a thin, framework-agnostic wrapper around the browser's HTMLAudioElement.
 *
 * It owns the low-level playback concerns (source, time, volume, events) and emits
 * typed events that the React layer subscribes to. Playback of a real file works
 * through the browser's native codecs for mp3/flac/ogg/aac/wav; the local server
 * streams bytes over HTTP with Range support so seeking works too.
 */

export interface PlayerState {
  currentTime: number;
  duration: number;
  playing: boolean;
  volume: number;
}

export type PlayerEvent =
  | { type: "timeupdate"; currentTime: number; duration: number }
  | { type: "durationchange"; duration: number }
  | { type: "play" }
  | { type: "pause" }
  | { type: "ended" }
  | { type: "error"; message: string }
  | { type: "volumechange"; volume: number };

type Listener = (e: PlayerEvent) => void;

class Player {
  private el: HTMLAudioElement;
  private listeners = new Set<Listener>();
  /** Pending session-restore seek awaiting `loadedmetadata` — cleared on the
   *  next load() so it can never fire against a different track. */
  private pendingSeek: (() => void) | null = null;

  constructor() {
    this.el = new Audio();
    this.el.preload = "metadata";

    this.el.addEventListener("timeupdate", () =>
      this.emit({ type: "timeupdate", currentTime: this.el.currentTime, duration: this.el.duration }),
    );
    this.el.addEventListener("durationchange", () =>
      this.emit({ type: "durationchange", duration: this.el.duration }),
    );
    this.el.addEventListener("play", () => this.emit({ type: "play" }));
    this.el.addEventListener("pause", () => this.emit({ type: "pause" }));
    this.el.addEventListener("ended", () => this.emit({ type: "ended" }));
    this.el.addEventListener("volumechange", () =>
      this.emit({ type: "volumechange", volume: this.el.volume }),
    );
    this.el.addEventListener("error", () =>
      this.emit({ type: "error", message: this.el.error?.message ?? "Playback error" }),
    );
  }

  private emit(e: PlayerEvent): void {
    for (const l of this.listeners) l(e);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Point the element at a new song URL and begin playback. */
  load(url: string, autoplay = true, startAt?: number): void {
    // Drop any restore-seek still waiting on the PREVIOUS track's metadata —
    // otherwise it fires on the next loadedmetadata and jumps the wrong song
    // (or instantly ends a shorter one).
    if (this.pendingSeek) {
      this.el.removeEventListener("loadedmetadata", this.pendingSeek);
      this.pendingSeek = null;
    }
    // Compare against the ASSIGNED attribute: the `src` property returns the
    // fully-resolved absolute URL, which never equals a relative caller URL —
    // the intended "same source, don't reload" skip was dead code.
    if (
      this.el.getAttribute("src") !== url ||
      this.el.error !== null ||
      this.el.networkState === HTMLMediaElement.NETWORK_NO_SOURCE
    ) {
      this.el.src = url;
      this.el.load();
    }
    // Session restore: seek once metadata lands (setting currentTime before
    // HAVE_NOTHING is unreliable across engines).
    if (startAt !== undefined && Number.isFinite(startAt) && startAt > 0) {
      const seekNow = () => {
        this.el.removeEventListener("loadedmetadata", seekNow);
        this.pendingSeek = null;
        this.seek(startAt);
      };
      if (this.el.readyState >= 1) this.seek(startAt);
      else {
        this.pendingSeek = seekNow;
        this.el.addEventListener("loadedmetadata", seekNow);
      }
    }
    if (autoplay) {
      this.el.play().catch(() => {
        // Autoplay may be blocked until the user interacts; we surface it as a pause.
        this.emit({ type: "pause" });
      });
    }
  }

  /** Detach the current source cleanly (used when the queue is emptied). */
  unload(): void {
    if (this.pendingSeek) {
      this.el.removeEventListener("loadedmetadata", this.pendingSeek);
      this.pendingSeek = null;
    }
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
  }

  play(): void {
    this.el.play().catch(() => this.emit({ type: "pause" }));
  }

  pause(): void {
    this.el.pause();
  }

  toggle(): void {
    if (this.el.paused) this.play();
    else this.pause();
  }

  seek(time: number): void {
    if (Number.isFinite(time)) this.el.currentTime = Math.max(0, time);
  }

  seekBy(seconds: number): void {
    this.seek(this.el.currentTime + seconds);
  }

  setVolume(v: number): void {
    this.el.volume = Math.min(1, Math.max(0, v));
  }

  get volume(): number {
    return this.el.volume;
  }

  get playing(): boolean {
    return !this.el.paused;
  }

  get currentTime(): number {
    return this.el.currentTime;
  }

  get duration(): number {
    return this.el.duration;
  }
}

/** Process-wide singleton player. */
export const player = new Player();
