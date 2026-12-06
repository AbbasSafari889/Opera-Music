"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PREFS_KEYS = new Set(["opera-session", "opera-theme", "opera-gaming-mode"]);

/**
 * Atomic JSON preference store for Electron (session, theme, gaming mode).
 * Persists to DATA_DIR/desktop-preferences.json so port-0 origins never lose state.
 */
function createPreferencesStore(prefsFile) {
  let cache = null;

  function readInitialGamingMode() {
    try {
      const saved = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      return saved?.["opera-gaming-mode"] === "1";
    } catch {
      return false;
    }
  }

  function load() {
    if (!cache) {
      try {
        const saved = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
        cache = Object.fromEntries(
          [...PREFS_KEYS]
            .filter((key) => typeof saved?.[key] === "string")
            .map((key) => [key, saved[key]]),
        );
      } catch {
        cache = {};
      }
    }
    return cache;
  }

  function save(next) {
    const tmp = `${prefsFile}.tmp`;
    try {
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, prefsFile);
    } catch (err) {
      console.warn("[desktop] could not save preferences:", err.message);
    }
  }

  function setKey(key, value) {
    if (!PREFS_KEYS.has(key)) return;
    const map = load();
    if (value === null) delete map[key];
    else map[key] = value;
    save(map);
  }

  return {
    PREFS_KEYS,
    readInitialGamingMode,
    load,
    save,
    getAll: load,
    setKey,
  };
}

module.exports = { PREFS_KEYS, createPreferencesStore };
