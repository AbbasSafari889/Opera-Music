import { useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { useApp } from "../state/AppContext";
import { formatTime } from "./format";

interface ProgressBarProps {
  currentTime: number;
  duration: number;
  onSeek: (t: number) => void;
}

export function ProgressBar({ currentTime, duration, onSeek }: ProgressBarProps) {
  const { gamingMode } = useApp();
  const [hover, setHover] = useState<{ pct: number; time: number } | null>(null);
  // Guard the whole model: an unmeasurable track reports duration NaN (and a
  // live stream Infinity). Those flowed into max/value and produced the literal
  // strings "NaN"/"Infinity", leaving the slider unusable.
  const known = Number.isFinite(duration) && duration > 0;
  const time = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  const pct = known ? Math.min(100, (Math.min(time, duration) / duration) * 100) : 0;

  const canHoverPreview = !gamingMode && known;
  const handlePointerMove = canHoverPreview
    ? (e: PointerEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        setHover({
          pct: Math.max(4, Math.min(96, ratio * 100)),
          time: ratio * duration,
        });
      }
    : undefined;
  const handlePointerLeave = canHoverPreview ? () => setHover(null) : undefined;

  return (
    <div className="progress-bar">
      <span className="time current">{formatTime(known ? time : null)}</span>
      <div
        className="progress-track-wrap"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      >
        {canHoverPreview && hover && (
          <span className="progress-tooltip" style={{ left: `${hover.pct}%` }}>
            {formatTime(hover.time)}
          </span>
        )}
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
      </div>
      <span className="time total">{formatTime(known ? duration : null)}</span>
    </div>
  );
}
