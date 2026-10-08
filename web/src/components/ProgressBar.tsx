import type { CSSProperties } from "react";
import { formatTime } from "./format";

interface ProgressBarProps {
  currentTime: number;
  duration: number;
  onSeek: (t: number) => void;
}

export function ProgressBar({ currentTime, duration, onSeek }: ProgressBarProps) {
  // Guard the whole model: an unmeasurable track reports duration NaN (and a
  // live stream Infinity). Those flowed into max/value and produced the literal
  // strings "NaN"/"Infinity", leaving the slider unusable.
  const known = Number.isFinite(duration) && duration > 0;
  const time = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  const pct = known ? Math.min(100, (Math.min(time, duration) / duration) * 100) : 0;
  return (
    <div className="progress-bar">
      <span className="time current">{formatTime(known ? time : null)}</span>
      <input
        type="range"
        className="progress-slider"
        min={0}
        max={known ? duration : 0.001}
        step={0.1}
        value={known ? Math.min(time, duration) : 0}
        aria-label="Seek"
        disabled={!known}
        style={{ "--fill": `${pct}%` } as CSSProperties}
        onChange={(e) => onSeek(Number(e.target.value))}
      />
      <span className="time total">{formatTime(known ? duration : null)}</span>
    </div>
  );
}
