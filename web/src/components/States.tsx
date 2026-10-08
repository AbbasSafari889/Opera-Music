import type { ReactNode } from "react";
import { AlertCircleIcon, MusicNoteIcon } from "./icons";

/**
 * Loading / empty / error compositions.
 *
 * These three used to be a bare spinner or a line of plain text — content
 * popped in with a layout jump, and errors were indistinguishable from an
 * empty list. Each state now has its own glyph and shape so a glance tells
 * them apart, and the skeleton reserves the exact space the rows will take.
 */

interface StateBlockProps {
  message: string;
  /** Optional single action, e.g. a "Try again" or "Add folder" button. */
  action?: ReactNode;
}

/** Nothing here yet — glyph + message (+ optional action). Never blank space. */
export function EmptyState({ message, action }: StateBlockProps) {
  return (
    <div className="state-block state-empty">
      <MusicNoteIcon size={30} className="state-glyph" />
      <p className="state-text">{message}</p>
      {action}
    </div>
  );
}

/** Something went wrong — distinct glyph so it never reads as "no results". */
export function ErrorState({ message, action }: StateBlockProps) {
  return (
    <div className="state-block state-error" role="alert">
      <AlertCircleIcon size={24} className="state-glyph" />
      <p className="state-text">{message}</p>
      {action}
    </div>
  );
}

interface SkeletonProps {
  rows?: number;
  /** Show a cover square per row (song tables) — off for compact lists. */
  thumb?: boolean;
}

/**
 * Row skeleton in grays. Sized to match `.table-row` (56px) so nothing shifts
 * when the real rows arrive.
 */
export function SkeletonRows({ rows = 6, thumb = true }: SkeletonProps) {
  return (
    <div className="skeleton-list" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div className="skeleton-row" key={i}>
          <span className="skeleton sk-num" />
          <div className="skeleton-col">
            {thumb && <span className="skeleton sk-thumb" />}
            <span className="skeleton-stack">
              <span className="skeleton sk-line sk-line-lg" />
              <span className="skeleton sk-line sk-line-sm" />
            </span>
          </div>
          <span className="skeleton sk-dur" />
        </div>
      ))}
    </div>
  );
}
