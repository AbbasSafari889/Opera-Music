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

/**
 * Read the settings blob, merged over the defaults. Stored keys are filtered
 * to the known set: a tampered backup (or a pre-filter-era write) used to be
 * re-serialized on every updateSettings() forever, with no way to remove the
 * junk through the API. A non-object JSON value degrades to defaults.
 */
export function getSettings(): Settings {
  const row = getStmt().get("app") as { value: string } | undefined;
  if (!row) return { ...DEFAULTS };
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULTS };
    }
    const stored = parsed as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      if (key in stored) merged[key] = stored[key];
    }
    return merged as unknown as Settings;
  } catch {
    return { ...DEFAULTS };
  }
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next = { ...getSettings(), ...patch };
  setStmt().run("app", JSON.stringify(next));
  return next;
}
