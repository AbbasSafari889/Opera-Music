import { downloadProgress, useDownloads } from "../downloadStore";
import { useApp } from "../state/AppContext";
import { DownloadIcon } from "./icons";

/**
 * The Download entry in the header — a glass bubble that turns into the
 * download's progress display: hollow and empty when idle, filled from the
 * bottom with a waving green liquid while songs are coming in, percent in
 * the middle, and a count tag glued to its top-right corner.
 *
 * Progress tracks only REAL downloads — a listen-first preview never shows
 * up here (see downloadStore.PreviewState).
 */
export function DownloadBubble() {
  const { active, restoring } = useDownloads();
  const { page, setPage } = useApp();
  const { total, percent, done } = downloadProgress(active);
  const on = !restoring && active !== null;
  const fill = on ? percent : 0;
  // The percent sits at the centre while the liquid rises from the bottom:
  // below ~55% it would print dark ink on empty glass (all but invisible), so
  // the icon stays visible until the liquid actually reaches the text.
  const filled = fill >= 55;
  const label = on
    ? `${done} of ${total} songs downloaded, ${percent}%`
    : "Download";

  return (
    <button
      type="button"
      className={`hd-bubble ${on ? "is-on" : ""} ${filled ? "is-filled" : ""} ${
        page === "downloads" ? "is-current" : ""
      }`}
      title="Download"
      aria-label={label}
      onClick={() => setPage("downloads")}
    >
      <span className="hd-bubble-glass" aria-hidden="true">
        <span className="hd-bubble-fill" style={{ height: `${fill}%` }}>
          {/* The wave only rolls while bytes are actually moving — a paused or
              already-fetched download shows a still liquid level instead of
              looking alive. */}
          {fill > 0 && active?.status === "fetching" && (
            <span className="hd-bubble-wave" />
          )}
        </span>
        <span className="hd-bubble-icon">
          <DownloadIcon size={17} />
        </span>
        {on && filled && <span className="hd-bubble-pct">{percent}%</span>}
      </span>
      {on && total > 0 && <span className="hd-bubble-tag">{total}</span>}
    </button>
  );
}
