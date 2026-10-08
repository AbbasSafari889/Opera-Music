import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { VolumeHighIcon, VolumeLowIcon, VolumeMuteIcon } from "./icons";

interface VolumeControlProps {
  volume: number;
  onVolume: (v: number) => void;
}

export function VolumeControl({ volume, onVolume }: VolumeControlProps) {
  const [muted, setMuted] = useState(false);
  const lastVol = useRef(volume);

  useEffect(() => {
    if (volume > 0) lastVol.current = volume;
    // Volume 0 (from settings, or restored while muted) reads as "off" too, so
    // the icon must follow it — otherwise the control shows a high-volume glyph
    // at zero.
    setMuted(volume === 0);
  }, [volume]);

  const toggleMute = () => {
    // The old guard was `if (muted)`, but at volume 0 `muted` starts false, so
    // clicking the icon just wrote 0 again and the control could never be
    // unmuted without dragging the slider.
    if (muted || volume === 0) {
      onVolume(lastVol.current > 0 ? lastVol.current : 0.6);
      setMuted(false);
    } else {
      onVolume(0);
      setMuted(true);
    }
  };

  const effective = muted ? 0 : volume;
  const level = effective === 0 ? "off" : effective < 0.5 ? "low" : "high";

  return (
    <div className="volume" title="Volume">
      <button
        type="button"
        className="icon-btn"
        aria-label={level === "off" ? "Unmute" : "Mute"}
        onClick={toggleMute}
      >
        {level === "off" ? (
          <VolumeMuteIcon size={20} />
        ) : level === "low" ? (
          <VolumeLowIcon size={20} />
        ) : (
          <VolumeHighIcon size={20} />
        )}
      </button>
      <input
        type="range"
        className="volume-slider"
        min={0}
        max={1}
        step={0.01}
        value={effective}
        aria-label="Volume"
        // The shared range style fills with var(--fill); only ProgressBar set it,
        // so both volume sliders always rendered fully grey with no fill at all.
        style={{ "--fill": `${effective * 100}%` } as CSSProperties}
        onChange={(e) => {
          const v = Number(e.target.value);
          setMuted(v === 0);
          onVolume(v);
        }}
      />
    </div>
  );
}
