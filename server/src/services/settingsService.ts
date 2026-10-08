import { getDb } from "../db.js";
import type { Settings } from "../types.js";

/**
 * Settings are stored as JSON-encoded strings keyed by name in the settings
 * table. Defaults keep the app usable before the user configures anything.
 */
const DEFAULTS: Settings = {
  volume: 0.8,
  repeatMode: "off",
  shuffle: 0,
  scanDir: "",
  shortcuts: {},
};

const getStmt = () => getDb().prepare("SELECT value FROM settings WHERE key = ?");
const setStmt = () =>
  getDb().prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );

export function getSettings(): Settings {
  const row = getStmt().get("app") as { value: string } | undefined;
  if (!row) return { ...DEFAULTS };
  try {
    return { ...DEFAULTS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next = { ...getSettings(), ...patch };
  setStmt().run("app", JSON.stringify(next));
  return next;
}
