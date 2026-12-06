import { useEffect, useRef } from "react";
import { useApp } from "../state/AppContext";
import { DownloadBubble } from "./DownloadBubble";
import { GamepadIcon, GearIcon, HomeIcon, ImageIcon, SearchIcon, XMarkIcon } from "./icons";

/**
 * Global header: Settings ○ → Home ○ → search, plus a Now-Playing panel toggle.
 * Search lives here (not inside Library) so it is reachable from every page;
 * typing jumps to Library where the results render.
 */
export function AppHeader() {
  const { page, setPage, search, setSearch, npOpen, setNpOpen, currentSong, gamingMode, toggleGamingMode } = useApp();
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl+F (global shortcut) focuses this input from any page.
  useEffect(() => {
    const onFocusSearch = () => inputRef.current?.focus();
    window.addEventListener("opera:focus-search", onFocusSearch);
    return () => window.removeEventListener("opera:focus-search", onFocusSearch);
  }, []);

  const onInput = (v: string) => {
    setSearch(v);
    // Typing anywhere = a search intent → land on the results page.
    if (v && page !== "library") setPage("library");
  };

  return (
    <header className="app-header">
      <button
        type="button"
        className={`hd-orb ${page === "settings" ? "active" : ""}`}
        title="Settings"
        aria-label="Settings"
        onClick={() => setPage("settings")}
      >
        <GearIcon size={19} />
      </button>
      <button
        type="button"
        className={`hd-orb ${page === "home" ? "active" : ""}`}
        title="Home"
        aria-label="Home"
        onClick={() => setPage("home")}
      >
        <HomeIcon size={19} />
      </button>
      <DownloadBubble />

      <div className="search-box hd-search">
        <SearchIcon size={18} />
        <input
          ref={inputRef}
          type="text"
          aria-label="Search"
          placeholder="What do you want to listen to?"
          value={search}
          onChange={(e) => onInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && search) {
              setSearch("");
            }
          }}
        />
        {search && (
          <button
            type="button"
            className="hd-clear"
            aria-label="Clear search"
            onClick={() => setSearch("")}
          >
            <XMarkIcon size={14} />
          </button>
        )}
      </div>

      <div className="hd-spacer" />

      <button
        type="button"
        className={`hd-orb hd-gaming ${gamingMode ? "active" : ""}`}
        title={gamingMode ? "Gaming Mode: ON (click to disable)" : "Gaming Mode: OFF (low RAM & CPU for games)"}
        aria-label="Toggle Gaming Mode"
        aria-pressed={gamingMode}
        onClick={toggleGamingMode}
      >
        <GamepadIcon size={19} />
      </button>

      <button
        type="button"
        className={`hd-orb hd-np ${npOpen ? "active" : ""}`}
        title={npOpen ? "Hide now playing view" : "Show now playing view"}
        aria-label="Toggle now playing view"
        aria-pressed={npOpen}
        disabled={!currentSong && !npOpen}
        onClick={() => setNpOpen(!npOpen)}
      >
        <ImageIcon size={19} />
      </button>
    </header>
  );
}
