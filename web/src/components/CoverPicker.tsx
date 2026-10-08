import { useRef, useState } from "react";
import { ImageIcon } from "./icons";

const ALLOWED = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4"];
const MAX = 25 * 1024 * 1024; // 25 MB

interface CoverPickerProps {
  /** Called with the selected file. */
  onPick: (file: File) => void;
  /** Optional prompt button content (defaults to a small "Change cover" chip). */
  children?: React.ReactNode;
  className?: string;
}

/**
 * Button that opens a file picker for a cover image OR an animated MP4 video.
 * The caller is responsible for uploading via api.uploadCover / uploadFolderCover.
 */
export function CoverPicker({ onPick, children, className = "" }: CoverPickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const handleFile = (file: File | undefined) => {
    setError(null);
    if (!file) return;
    if (!ALLOWED.includes(file.type)) {
      setError("Choose a JPG, PNG, WebP, GIF, or MP4 file.");
      return;
    }
    if (file.size > MAX) {
      setError("File too large (max 25 MB).");
      return;
    }
    onPick(file);
  };

  return (
    <>
      <button
        type="button"
        className={`cover-picker ${className}`}
        onClick={() => inputRef.current?.click()}
        title="Set cover art (image or animated MP4)"
      >
        {children ?? (
          <span className="cover-picker-chip">
            <ImageIcon size={15} />
            Change cover
          </span>
        )}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif,video/mp4"
        className="hidden-file"
        onChange={(e) => {
          handleFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {error && <p className="pick-error">{error}</p>}
    </>
  );
}
