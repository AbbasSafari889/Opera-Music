import { useApp } from "../state/AppContext";
import type { Page } from "../types";
import { DownloadIcon, FolderIcon, GearIcon, HeartFilledIcon, HomeIcon, SearchIcon } from "./icons";

interface Tab {
  id: Page;
  label: string;
  icon: JSX.Element;
}

const TABS: Tab[] = [
  { id: "home", label: "Home", icon: <HomeIcon /> },
  { id: "library", label: "Search", icon: <SearchIcon /> },
  { id: "folders", label: "Folders", icon: <FolderIcon /> },
  { id: "favorites", label: "Liked", icon: <HeartFilledIcon /> },
  { id: "downloads", label: "Download", icon: <DownloadIcon /> },
  { id: "settings", label: "Settings", icon: <GearIcon /> },
];

/** Bottom tab navigation shown on mobile; hidden on desktop via CSS. */
export function MobileNav() {
  const { page, setPage } = useApp();
  return (
    <nav className="mobile-nav" aria-label="Primary">
      {TABS.map((tab) => (
        <button
          key={tab.id}
          type="button"
          className={`mobile-tab ${page === tab.id ? "active" : ""}`}
          aria-current={page === tab.id ? "page" : undefined}
          onClick={() => setPage(tab.id)}
        >
          {tab.icon}
          <span>{tab.label}</span>
        </button>
      ))}
    </nav>
  );
}
