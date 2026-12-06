import os from "node:os";
import { getDb } from "../db.js";
import { setEngineIdleShutdown, stopEngineIfIdle } from "./unstreamService.js";
import type { Settings } from "../types.js";

/**
 * Settings are stored as JSON-encoded strings keyed by name in the settings
 * table. Defaults keep the app usable before the user configures anything.
 */
const DEFAULTS: Settings = {
  volume: 0.8,
  repeatMode: "off",
  shuffle: 0,
  gamingMode: 0,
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

/**
 * Tune SQLite page cache and process scheduling priority for Gaming Mode.
 * Downloads and audio streaming stay completely enabled; only memory footprint
 * and background CPU contention are minimized.
 */
export function applyServerPerformanceProfile(gamingMode: boolean): void {
  try {
    const db = getDb();
    if (gamingMode) {
      db.exec("PRAGMA cache_size = -512;");
      db.exec("PRAGMA mmap_size = 0;");
      db.exec("PRAGMA shrink_memory;");
    } else {
      db.exec("PRAGMA cache_size = -4000;");
    }
  } catch {
    /* DB may not be open yet in unit tests */
  }
  if (gamingMode && typeof globalThis.gc === "function") {
    try {
      globalThis.gc();
    } catch {
      /* ignore */
    }
  }
  setEngineIdleShutdown(gamingMode);
  if (gamingMode) {
    void stopEngineIfIdle(0);
  }
  try {
    os.setPriority(
      process.pid,
      gamingMode
        ? os.constants.priority.PRIORITY_BELOW_NORMAL
        : os.constants.priority.PRIORITY_NORMAL,
    );
  } catch {
    /* Restricted environments may forbid changing priority */
  }
}

export async function trimServerMemory(): Promise<void> {
  try {
    getDb().exec("PRAGMA shrink_memory;");
  } catch {
    /* ignore */
  }
  if (typeof globalThis.gc === "function") {
    try {
      globalThis.gc();
    } catch {
      /* ignore */
    }
  }
  await stopEngineIfIdle(30_000);
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next = { ...getSettings(), ...patch };
  setStmt().run("app", JSON.stringify(next));
  if ("gamingMode" in patch) {
    applyServerPerformanceProfile(next.gamingMode === 1);
  }
  return next;
}
