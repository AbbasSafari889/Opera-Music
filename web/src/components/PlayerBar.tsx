import { useState } from "react";
import { useApp } from "../state/AppContext";
import { api } from "../api";
import { coverUrl } from "../types";
import { CoverArt } from "./CoverArt";
import { ProgressBar } from "./ProgressBar";
import { VolumeControl } from "./VolumeControl";
import { QueuePanel } from "./QueuePanel";
import {
  HeartFilledIcon,
  HeartIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  QueueIcon,
  RepeatIcon,
  ShuffleIcon,
} from "./icons";
import { toast } from "../toast";

export function PlayerBar() {
  const {
    currentSong,
    playing,
    togglePlay,
    next,
    prev,
    currentTime,
    duration,
    seek,
    seekBy,
    volume,
    setVolume,
    repeat,
    cycleRepeat,
    shuffle,
    toggleShuffle,
    queue,
    setQueue,
    gamingMode,
    npOpen,
    setNpOpen,
  } = useApp();
  const [queueOpen, setQueueOpen] = useState(false);

  const toggleLike = async () => {
    if (!currentSong) return;
    try {
      const { song: updated } = await api.toggleFavorite(currentSong.id);
      setQueue((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      toast(`Could not toggle favorite: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const hasTrack = !!currentSong;
  const liked = currentSong?.favorite === 1;

  return (
    <footer className="player-bar">
      {/* Thin progress bar spanning the top (Spotify-style). */}
      <div className="pb-progress-row">
        {hasTrack ? (
          <ProgressBar currentTime={currentTime} duration={duration} onSeek={seek} />
        ) : (
          <span className="pb-placeholder-text">Your music stays on this device.</span>
        )}
      </div>

      <div className="pb-main">
        {/* Left: track info + like + queue */}
        <div className="pb-left">
          {hasTrack ? (
            <button
              type="button"
              className="pb-track-btn"
              title={npOpen ? "Hide now playing view" : "Show now playing view"}
              aria-label={npOpen ? "Hide now playing view" : "Show now playing view"}
              onClick={() => setNpOpen(!npOpen)}
            >
              <CoverArt
                src={coverUrl(currentSong!.id)}
                video={!!currentSong!.coverVideo}
                size={56}
                alt={`Cover art for ${currentSong!.displayTitle}`}
              />
              <div
                key={gamingMode ? "static" : currentSong!.id}
                className={gamingMode ? "pb-info" : "pb-info pb-info-swap"}
              >
                <span className="pb-title">{currentSong!.displayTitle}</span>
                <span className="pb-artist">{currentSong!.artist || "Unknown artist"}</span>
              </div>
            </button>
          ) : (
            <div className="pb-track-static">
              <span className="placeholder-cover" />
              <div className="pb-info">
                <span className="pb-title">Nothing playing</span>
                <span className="pb-artist">Pick a song to start listening</span>
              </div>
            </div>
          )}
          <button
            type="button"
            className={`pb-ctl pb-like ${liked ? "active" : ""}`}
            title={liked ? "Remove from favorites" : "Save to favorites"}
            aria-label="Toggle favorite"
            onClick={toggleLike}
            disabled={!hasTrack}
          >
            {liked ? <HeartFilledIcon size={20} /> : <HeartIcon size={20} />}
          </button>
          <button
            type="button"
            className={`pb-ctl ${queue.length > 1 ? "has-badge" : ""}`}
            title="Queue"
            aria-label="Open queue"
            onClick={() => setQueueOpen(true)}
          >
            <QueueIcon size={22} />
            {queue.length > 1 && <span className="badge">{queue.length}</span>}
          </button>
        </div>

        {/* Center: transport + shuffle/repeat */}
        <div className="pb-controls">
          <button type="button" className={`pb-ctl ${shuffle ? "active active-dot" : ""}`} title="Shuffle" aria-label="Shuffle" onClick={toggleShuffle}>
            <ShuffleIcon size={20} />
          </button>
          <button type="button" className="pb-ctl" title="Previous" aria-label="Previous" onClick={prev}>
            <PrevIcon size={22} />
          </button>
          <button type="button" className={`pb-play ${playing ? "is-playing" : ""}`} title="Play/Pause" aria-label="Play/Pause" onClick={togglePlay}>
            {playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
          </button>
          <button type="button" className="pb-ctl" title="Next" aria-label="Next" onClick={next}>
            <NextIcon size={22} />
          </button>
          <button type="button" className={`pb-ctl ${repeat !== "off" ? "active active-dot" : ""}`} title="Repeat" aria-label="Repeat" onClick={cycleRepeat}>
            <RepeatIcon size={20} one={repeat === "one"} />
          </button>
        </div>

        {/* Right: seek pills + volume (desktop) */}
        <div className="pb-right">
          <button type="button" className="time-pill" title="Seek back 10s" onClick={() => seekBy(-10)}>
            ⟲10
          </button>
          <VolumeControl volume={volume} onVolume={setVolume} />
        </div>
      </div>

      {queueOpen && <QueuePanel onClose={() => setQueueOpen(false)} />}
    </footer>
  );
}
