/**
 * Keyboard shortcuts: combo strings like "Space", "ArrowLeft", "Ctrl+ArrowRight".
 * Defaults live here; user overrides arrive from server settings.shortcuts and
 * are merged over these by the consumers.
 */

export type ShortcutAction = "togglePlay" | "next" | "prev" | "seekBack" | "seekFwd" | "search";

export interface ShortcutMeta {
  label: string;
  hint: string;
  combo: string;
}

/** UI order, human labels and default combos. */
export const SHORTCUTS: Record<ShortcutAction, ShortcutMeta> = {
  togglePlay: { label: "Play / Pause", hint: "Start or pause the current track.", combo: "Space" },
  prev: { label: "Previous track", hint: "Go back a track (restarts if past 3 seconds).", combo: "Ctrl+ArrowLeft" },
  next: { label: "Next track", hint: "Skip to the next track in the queue.", combo: "Ctrl+ArrowRight" },
  seekBack: { label: "Seek backward", hint: "Jump back 10 seconds.", combo: "ArrowLeft" },
  seekFwd: { label: "Seek forward", hint: "Jump forward 10 seconds.", combo: "ArrowRight" },
  search: { label: "Focus search", hint: "Open Library and focus the search box.", combo: "Ctrl+F" },
};

export const SHORTCUT_ACTIONS = Object.keys(SHORTCUTS) as ShortcutAction[];

export type ShortcutMap = Record<ShortcutAction, string>;

export function defaultShortcuts(): ShortcutMap {
  const out = {} as ShortcutMap;
  for (const a of SHORTCUT_ACTIONS) out[a] = SHORTCUTS[a].combo;
  return out;
}

/** Merge server overrides over the defaults (missing entries fall back). */
export function mergeShortcuts(overrides?: Partial<Record<ShortcutAction, string>>): ShortcutMap {
  return { ...defaultShortcuts(), ...(overrides ?? {}) };
}

/** Normalize a KeyboardEvent into a combo string ("Ctrl+Shift+K", "Space"...). */
export function comboFromEvent(e: KeyboardEvent): string {
  const parts: string[] = [];
  // Meta (Cmd) is folded into Ctrl so one binding covers both platforms.
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

  let key = e.key;
  if (key === " ") {
    key = "Space";
  } else if ((e.ctrlKey || e.metaKey || e.altKey) && e.code && e.code.startsWith("Key")) {
    // Layout-independent letter: on non-Latin layouts e.code resolves the physical key
    key = e.code.slice(3).toUpperCase();
  } else if (key.length === 1) {
    key = key.toUpperCase();
  }
  // A modifier pressed on its own is not a binding.
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") return "";
  parts.push(key);
  return parts.join("+");
}

/** True if the combo names a real, bindable key (not just modifiers). */
export function isBindableCombo(combo: string): boolean {
  if (!combo) return false;
  const key = combo.split("+").pop() ?? "";
  // Tab/Enter are navigation/activation keys: binding them would hijack focus
  // movement (and the button activation) app-wide from the shortcut handler.
  if (key === "Tab" || key === "Enter" || key === "Escape") return false;
  return key.length > 0 && key !== "Ctrl" && key !== "Alt" && key !== "Shift";
}
