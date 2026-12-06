"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * Display-validated window geometry persistence (position, size, maximized).
 * Ensures monitor layout changes never reopen Opera Music off-screen.
 */
function createWindowStateStore({ stateFile, screen }) {
  let saveTimer = null;

  function load() {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (
        s &&
        [s.x, s.y, s.width, s.height].every(Number.isFinite) &&
        s.width >= 940 &&
        s.height >= 600
      ) {
        // At least ~80px of the title strip must land on some display.
        const visible = screen.getAllDisplays().some((d) => {
          const wa = d.workArea;
          return (
            s.x < wa.x + wa.width - 80 &&
            s.x + s.width > wa.x + 80 &&
            s.y < wa.y + wa.height - 40 &&
            s.y + s.height > wa.y + 40
          );
        });
        if (visible) return s;
      }
    } catch {
      /* no/corrupt state file — use defaults */
    }
    return null;
  }

  function save(win, immediate = false) {
    if (!win || win.isMinimized() || win.isDestroyed()) return;
    const write = () => {
      saveTimer = null;
      try {
        const b = win.getNormalBounds();
        const st = { ...b, maximized: win.isMaximized() };
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify(st));
      } catch (err) {
        console.warn("[desktop] could not save window state:", err.message);
      }
    };
    if (saveTimer) clearTimeout(saveTimer);
    if (immediate) write();
    else saveTimer = setTimeout(write, 400);
  }

  function cancel() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  return { load, save, cancel };
}

module.exports = { createWindowStateStore };
