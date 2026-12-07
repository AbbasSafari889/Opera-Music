/**
 * Theme mode: system | light | dark — persisted locally (theme is a device
 * preference, not a server setting). Applies data-theme on <html> before/at
 * first paint and keeps the meta theme-color in sync.
 */

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const KEY = "opera-theme";

function systemTheme(): ResolvedTheme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function getMode(): ThemeMode {
  try {
    const v = window.desktopBridge?.getPreference(KEY) ?? localStorage.getItem(KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    /* storage unavailable — fall through to system */
  }
  return "system";
}

export function resolve(mode: ThemeMode): ResolvedTheme {
  return mode === "system" ? systemTheme() : mode;
}

function paint(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "light" ? "#ffffff" : "#0a0a0a");
}

// One timer for the whole module: two rapid mode switches each scheduled
// their own removal, and the first timeout stripped the class while the
// second crossfade was still mid-flight (snapping instead of fading).
let animatingTimer: number | null = null;

export function setMode(mode: ThemeMode): void {
  try {
    if (window.desktopBridge) window.desktopBridge.setPreference(KEY, mode);
    else localStorage.setItem(KEY, mode);
  } catch {
    /* ignore */
  }
  if (document.documentElement.dataset.gaming !== "1") {
    // Brief .theme-animating so surfaces crossfade instead of snapping.
    document.documentElement.classList.add("theme-animating");
    // Matches --dur-fast (150ms) + a small buffer; kept as short as possible
    // because the blanket transition sits on top of every other one meanwhile.
    if (animatingTimer !== null) window.clearTimeout(animatingTimer);
    animatingTimer = window.setTimeout(() => {
      animatingTimer = null;
      document.documentElement.classList.remove("theme-animating");
    }, 170);
  }
  paint(resolve(mode));
}

/** Called once at startup (the inline script in index.html already painted). */
export function initTheme(): void {
  paint(resolve(getMode()));
  // Follow the OS only while the user has not chosen an explicit mode.
  window
    .matchMedia("(prefers-color-scheme: light)")
    .addEventListener("change", () => {
      if (getMode() === "system") paint(systemTheme());
    });
}
