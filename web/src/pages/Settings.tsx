import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../state/AppContext";
import { api } from "../api";
import { getMode, setMode } from "../theme";
import type { ThemeMode } from "../theme";
import {
  SHORTCUTS,
  SHORTCUT_ACTIONS,
  comboFromEvent,
  isBindableCombo,
  mergeShortcuts,
} from "../shortcuts";
import type { ShortcutAction } from "../shortcuts";
import { setShortcutCapture } from "../hooks/useKeyboard";
import { useDownloads } from "../downloadStore";
import { toast } from "../toast";
import { Modal } from "../components/Modal";
import { formatBytes } from "../components/format";
import type { AppFolder, BackupProgress } from "../types";

interface SourceFolder {
  id: number;
  name: string;
  path: string;
}

export function Settings() {
  const { settings, setSettings, volume, setVolume } = useApp();
  const [sourceFolders, setSourceFolders] = useState<SourceFolder[]>([]);
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(getMode());
  const [gamingInfo, setGamingInfo] = useState<{ active: boolean; ultraLowRamBoot: boolean } | null>(null);
  // Launch-at-login: null until known; stays null in plain web mode (no bridge).
  const [startupOn, setStartupOn] = useState<boolean | null>(null);
  // Shortcut recorder state.
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [recError, setRecError] = useState<string | null>(null);
  // Backup & restore state. A running download holds file handles the swap
  // must not race, so import is disabled while one is active.
  const [restoring, setRestoring] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const restoreFileRef = useRef<HTMLInputElement>(null);
  const { active: activeDownload } = useDownloads();
  const downloadBusy =
    activeDownload !== null &&
    (activeDownload.status === "fetching" || activeDownload.status === "finalizing");

  // ---- Backup: live progress (bar + ETA + finish toast) and folder scope ----
  const [backupProg, setBackupProg] = useState<BackupProgress | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [appFolders, setAppFolders] = useState<AppFolder[]>([]);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  /** True while THIS page is waiting on an export it started (→ toast on end). */
  const watchingExport = useRef(false);
  const backupTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Client-side start timestamp (independent of server clock) for elapsed/ETA.
  const localActiveStart = useRef<number | null>(null);
  const [backupClockTick, setBackupClockTick] = useState(0);

  // setSettings is async; these fire-and-forget handlers used to leak
  // unhandled rejections (and silently keep the old value) when the server
  // was unreachable.
  const saveSettings = useCallback(
    (patch: Parameters<typeof setSettings>[0]) => {
      void setSettings(patch).catch((e) =>
        toast(`Could not save setting: ${e instanceof Error ? e.message : String(e)}`, "error"),
      );
    },
    [setSettings],
  );

  const fmtDur = (ms: number): string => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  };

  const stopBackupPoll = () => {
    if (backupTimer.current) {
      clearInterval(backupTimer.current);
      backupTimer.current = null;
    }
  };

  const startBackupPoll = (prevFinishedAt: number) => {
    stopBackupPoll();
    // The <a download> click can fail to produce an export (blocked download,
    // 409 race): without a give-up the interval polled the status forever and
    // kept the card busy. 10 minutes covers any real export.
    const deadline = Date.now() + 10 * 60 * 1000;
    let seenActive = false;
    const tick = async () => {
      let s: BackupProgress;
      try {
        s = await api.backupStatus();
      } catch {
        if (Date.now() <= deadline) return;
        stopBackupPoll();
        watchingExport.current = false;
        localActiveStart.current = null;
        toast("Could not confirm the backup — if no file appeared, try again.", "error");
        return;
      }
      setBackupProg(s);
      if (s.active) {
        seenActive = true;
        if (localActiveStart.current === null) localActiveStart.current = Date.now();
        setBackupClockTick((t) => t + 1);
        if (Date.now() > deadline) {
          stopBackupPoll();
          watchingExport.current = false;
          localActiveStart.current = null;
          toast("Could not confirm the backup — if no file appeared, try again.", "error");
        }
        return;
      }
      // Compare server timestamps ONLY against server timestamps (never against
      // client Date.now(), which fails across LAN clock skew).
      const isThisRun =
        s.finishedAt !== null &&
        s.finishedAt !== prevFinishedAt &&
        (seenActive || s.finishedAt > prevFinishedAt);
      if (!isThisRun) {
        if (Date.now() <= deadline) return;
        stopBackupPoll();
        watchingExport.current = false;
        localActiveStart.current = null;
        toast("Could not confirm the backup — if no file appeared, try again.", "error");
        return;
      }
      stopBackupPoll();
      localActiveStart.current = null;
      if (!watchingExport.current) return;
      watchingExport.current = false;
      // The download itself is invisible to JS (a plain link streams straight
      // from the server to disk) — the server's finished-state IS the signal.
      if (s.error) {
        setBackupMsg(`Backup failed: ${s.error}`);
        toast(`Backup failed: ${s.error}`, "error");
      } else if (s.cancelled) {
        toast("Backup cancelled");
      } else {
        const took = s.finishedAt && s.startedAt ? (s.finishedAt - s.startedAt) / 1000 : null;
        const msg = `Backup finished — ${formatBytes(s.bytes)}${
          took ? ` in ${took.toFixed(1)}s` : ""
        }`;
        setBackupMsg(msg);
        toast(msg);
      }
    };
    void tick();
    backupTimer.current = setInterval(() => void tick(), 600);
  };

  // Pick up an export that is already running (another tab or a remount), and
  // make sure the poll timer dies with the page.
  useEffect(() => {
    api
      .backupStatus()
      .then((s) => {
        setBackupProg(s);
        if (s.active) startBackupPoll(0); // a foreign/earlier run: bar only, no toast
      })
      .catch(() => undefined);
    return stopBackupPoll;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openScope = () => {
    setPicked(new Set());
    setScopeOpen(true);
  };

  // Fresh folder list every time the picker opens (it may have changed).
  useEffect(() => {
    if (!scopeOpen) return;
    api
      .listAppFolders()
      .then(({ folders }) => setAppFolders(folders))
      .catch(() => undefined);
  }, [scopeOpen]);

  /** "Parent › Child" so two folders with the same name differ. */
  const folderLabel = (f: AppFolder): string => {
    const byId = new Map(appFolders.map((x) => [x.id, x]));
    const chain: string[] = [f.name];
    let cur = f;
    for (let i = 0; cur.parentId != null && i < 24; i++) {
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      chain.unshift(parent.name);
      cur = parent;
    }
    return chain.join(" › ");
  };

  const togglePick = (id: number) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Derived from the last polled snapshot — re-renders every tick while active.
  void backupClockTick;
  const backupElapsed =
    backupProg?.active && localActiveStart.current !== null
      ? Math.max(0, Date.now() - localActiveStart.current)
      : backupProg?.finishedAt && backupProg.startedAt
        ? Math.max(0, backupProg.finishedAt - backupProg.startedAt)
        : 0;
  const backupPct =
    backupProg && backupProg.total > 0
      ? Math.min(100, Math.floor((backupProg.bytes / backupProg.total) * 100))
      : 0;
  const backupEta =
    backupProg &&
    backupProg.phase === "streaming" &&
    backupProg.bytes > 0 &&
    backupProg.total > backupProg.bytes
      ? Math.round((backupElapsed * (backupProg.total - backupProg.bytes)) / backupProg.bytes)
      : null;
  const backupBusy = restoring || downloadBusy || backupProg?.active === true;

  /**
   * Kick off a streamed export (everything, or the given folders) and start
   * polling its status: the card draws the bar/ETA and a toast confirms the
   * moment the server finishes writing the zip. The bytes never enter JS —
   * the browser streams the response straight to disk.
   */
  const exportBackup = async (ids?: number[]) => {
    if (backupBusy) return;
    let prevFinishedAt = backupProg?.finishedAt ?? 0;
    try {
      const s = await api.backupStatus();
      if (s.active) {
        toast("A backup is already being created — wait for it to finish.");
        return;
      }
      prevFinishedAt = s.finishedAt ?? 0;
    } catch {
      /* advisory — the server still answers 409 if one raced us */
    }
    watchingExport.current = true;
    localActiveStart.current = Date.now();
    // Captured BEFORE the click: compare server finishedAt against server
    // prevFinishedAt so LAN clock skew never stalls the poll.
    startBackupPoll(prevFinishedAt);
    setBackupMsg(
      ids?.length
        ? `Backing up ${ids.length} folder${ids.length === 1 ? "" : "s"}…`
        : "Backup download started — check your browser's Downloads.",
    );
    const a = document.createElement("a");
    a.href = ids?.length ? api.exportBackupFoldersUrl(ids) : api.exportBackupUrl;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const restoreBackup = async (file: File) => {
    if (restoring || downloadBusy) return;
    if (
      !confirm(
        "Replace the current library with this backup?\n\n" +
          "Folders, likes, edits, play history, covers and downloaded songs all come " +
          "from the zip. A copy of your current library.db is kept automatically.",
      )
    ) {
      return;
    }
    setRestoring(true);
    setBackupMsg(null);
    try {
      const s = await api.restoreBackup(file);
      const summary =
        `Backup restored — ${s.songs} songs, ${s.folders} folders, ${s.covers} covers, ` +
        `${s.downloads} files${s.remapped ? `, ${s.remapped} paths remapped` : ""}` +
        `${s.external ? `, ${s.external} external folder${s.external === 1 ? "" : "s"} relocated` : ""}.`;
      toast(s.note ? `${summary} ${s.note}` : summary);
      // Settings/session live in React state and localStorage: a clean reload
      // is the only way everything (queue included) reflects the new library.
      // With a note the message must be READABLE first — reloading instantly
      // would wipe the only warning the user gets about missing files.
      if (s.note) {
        // Keep `restoring` (and the busy Import button) TRUE through the
        // readable-warning window: re-enabling it for 4 s allowed a second
        // restore to start against the just-swapped database.
        window.setTimeout(() => window.location.reload(), 4000);
      } else {
        window.location.reload();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setBackupMsg(`Restore failed: ${msg}`);
      toast(`Restore failed: ${msg}`, "error");
      setRestoring(false);
    }
  };

  const shortcuts = useMemo(() => mergeShortcuts(settings.shortcuts), [settings.shortcuts]);

  useEffect(() => {
    window.desktopBridge?.getStartup().then(setStartupOn).catch(() => setStartupOn(null));
  }, []);

  // Shortcut recorder: while active, capture the next key combo, validate it
  // (no modifier-only keys, no conflicts) and persist it.
  useEffect(() => {
    if (!recording) return;
    setShortcutCapture(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      if (e.key === "Escape") {
        setRecording(null);
        setRecError(null);
        return;
      }
      const combo = comboFromEvent(e);
      if (!isBindableCombo(combo)) {
        // Tell the user WHY nothing happened (Tab/Enter/modifier-only) instead
        // of silently swallowing the keypress.
        if (combo && combo !== " ") setRecError(`“${combo}” cannot be used as a shortcut.`);
        return;
      }
      const owner = SHORTCUT_ACTIONS.find((a) => a !== recording && shortcuts[a] === combo);
      if (owner) {
        setRecError(`“${combo}” is already assigned to “${SHORTCUTS[owner].label}”.`);
        return;
      }
      const next = { ...shortcuts, [recording]: combo };
      setRecording(null);
      setRecError(null);
      saveSettings({ shortcuts: next });
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      setShortcutCapture(false);
    };
  }, [recording, shortcuts, saveSettings]);

  const toggleStartup = async () => {
    if (!window.desktopBridge || startupOn === null) return;
    try {
      const next = await window.desktopBridge.setStartup(!startupOn);
      setStartupOn(next);
    } catch (e) {
      toast(`Could not change startup setting: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  useEffect(() => {
    window.desktopBridge?.getDataDir().then(setDataDir).catch(() => undefined);
  }, []);

  useEffect(() => {
    window.desktopBridge?.getGamingInfo?.().then(setGamingInfo).catch(() => undefined);
  }, [settings.gamingMode]);

  const [scanPath, setScanPath] = useState(settings.scanDir ?? "");
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  // Synchronous guard so rapid repeated triggers can't start overlapping scans.
  const scanBusyRef = useRef(false);

  const refreshSources = () =>
    api
      .getScanFolders()
      .then(({ folders }) => setSourceFolders(folders))
      .catch(() => undefined);

  useEffect(() => {
    refreshSources();
  }, []);

  useEffect(() => setScanPath(settings.scanDir ?? ""), [settings.scanDir]);

  const runScan = async () => {
    const p = scanPath.trim();
    if (!p) return;
    // Synchronous guard against repeated triggers stacking up (double-clicks, Enter).
    if (scanBusyRef.current || scanning) return;
    scanBusyRef.current = true;
    setScanning(true);
    setScanMsg(null);
    try {
      const res = await api.scan(p);
      const dupNote = res.duplicates > 0 ? ` · ${res.duplicates} duplicate(s) skipped` : "";
      setScanMsg(
        `Done in ${(res.elapsedMs / 1000).toFixed(1)}s — ${res.added} added, ${res.updated} updated, ${res.unchanged} unchanged${dupNote}, ${res.failed} failed. Total: ${res.totalSongs} songs.`,
      );
      refreshSources();
    } catch (e) {
      if (e instanceof Error && e.message.includes("already in progress")) {
        setScanMsg("A scan is already running — please wait for it to finish.");
      } else {
        setScanMsg(`Scan failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      scanBusyRef.current = false;
      setScanning(false);
    }
  };

  const removeSource = async (id: number) => {
    try {
      await api.removeScanFolder(id);
    } catch (e) {
      // Unhandled: this used to be a bare await inside an onClick.
      toast(`Could not remove folder: ${e instanceof Error ? e.message : String(e)}`, "error");
      return;
    }
    refreshSources();
  };

  return (
    <div className="page">
      <div className="settings-scroll">
        <div className="page-header">
          <h1 style={{ fontSize: 34, margin: "16px 0" }}>Settings</h1>
        </div>

        <div className="settings-grid">
          <section className="card">
            <h2>Appearance</h2>
            <div className="setting-row">
              <label>Theme</label>
              <div className="segmented" role="group" aria-label="Theme">
                {(["system", "light", "dark"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={themeMode === m}
                    className={themeMode === m ? "active" : ""}
                    onClick={() => {
                      setThemeMode(m);
                      setMode(m);
                    }}
                  >
                    {m.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <p className="hint">System follows your device's light/dark preference.</p>
          </section>

          <section className="card">
            <h2>Performance</h2>
            <div className="setting-row">
              <label htmlFor="gaming-mode-toggle">Gaming Mode</label>
              <button
                id="gaming-mode-toggle"
                type="button"
                role="switch"
                aria-checked={!!settings.gamingMode}
                className={`toggle ${settings.gamingMode ? "on" : ""}`}
                onClick={() => saveSettings({ gamingMode: settings.gamingMode ? 0 : 1 })}
              >
                <span className="knob" />
              </button>
            </div>
            <p className="hint">
              Optimizes Opera Music for low-RAM (4 GB) and gaming PCs: hibernates the UI &amp;
              purges caches when hidden, disables animations &amp; blur effects, stops idle
              background services, and lowers CPU priority. Downloads stay fully active.
            </p>
            {settings.gamingMode === 1 && gamingInfo?.ultraLowRamBoot && (
              <div className="form-actions" style={{ marginTop: 10 }}>
                <span className="hint" style={{ color: "var(--green)" }}>
                  Ultra-Low RAM active (GPU process disabled)
                </span>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={async () => {
                    window.desktopBridge?.clearRendererCache?.();
                    try {
                      await api.trimMemory();
                      toast("Memory & caches trimmed");
                    } catch {
                      toast("Could not trim server memory", "error");
                    }
                  }}
                >
                  Free RAM now
                </button>
              </div>
            )}
            {settings.gamingMode === 1 && gamingInfo && !gamingInfo.ultraLowRamBoot && window.desktopBridge?.relaunchApp && (
              <div className="form-actions" style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => window.desktopBridge?.relaunchApp?.()}
                >
                  Restart in Ultra-Low RAM Mode
                </button>
                <span className="hint">
                  Disables the Chromium GPU process to free an extra ~100+ MB RAM &amp; VRAM.
                </span>
              </div>
            )}
            {settings.gamingMode === 0 && gamingInfo?.ultraLowRamBoot && window.desktopBridge?.relaunchApp && (
              <div className="form-actions" style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => window.desktopBridge?.relaunchApp?.()}
                >
                  Restart to restore GPU
                </button>
                <span className="hint">
                  Re-enables hardware acceleration for normal visual performance.
                </span>
              </div>
            )}
          </section>

          {window.desktopBridge && (
            <section className="card">
              <h2>Startup</h2>
              <div className="setting-row">
                <label htmlFor="startup-toggle">Start with Windows</label>
                <button
                  id="startup-toggle"
                  type="button"
                  role="switch"
                  aria-checked={startupOn === true}
                  disabled={startupOn === null}
                  className={`toggle ${startupOn ? "on" : ""}`}
                  onClick={toggleStartup}
                >
                  <span className="knob" />
                </button>
              </div>
              <p className="hint">
                Launches Opera Music in the system tray when you sign in to Windows.
              </p>
            </section>
          )}

          <section className="card">
            <h2>Playback</h2>
            <div className="setting-row">
              <label>Default volume</label>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <input
                  type="range"
                  aria-label="Default volume"
                  min={0}
                  max={1}
                  step={0.01}
                  value={volume}
                  // Same --fill the player bar's progress slider uses; without it
                  // this slider always rendered as a solid grey track.
                  style={{ width: 140, ["--fill" as string]: `${Math.round(volume * 100)}%` }}
                  onChange={(e) => setVolume(Number(e.target.value))}
                />
                <span className="value">{Math.round(volume * 100)}%</span>
              </div>
            </div>
            <div className="setting-row">
              <label htmlFor="shuffle-toggle">Shuffle</label>
              <button
                id="shuffle-toggle"
                type="button"
                role="switch"
                aria-checked={!!settings.shuffle}
                className={`toggle ${settings.shuffle ? "on" : ""}`}
                onClick={() => saveSettings({ shuffle: settings.shuffle ? 0 : 1 })}
              >
                <span className="knob" />
              </button>
            </div>
            <div className="setting-row">
              <label id="repeat-label">Repeat mode</label>
              <div className="segmented" role="group" aria-labelledby="repeat-label">
                {(["off", "all", "one"] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={settings.repeatMode === r}
                    className={settings.repeatMode === r ? "active" : ""}
                    onClick={() => saveSettings({ repeatMode: r })}
                  >
                    {r.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="card span-2">
            <h2>Music folders</h2>
            <p className="hint">
              Enter an absolute path to a folder of audio files and scan it. Files are read
              locally; nothing is uploaded. Large libraries are scanned efficiently.
            </p>
            <div className="scan-row">
              <input
                type="text"
                placeholder="/path/to/your/music"
                value={scanPath}
                onChange={(e) => setScanPath(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && runScan()}
              />
              {/* Native folder picker — no path typing on desktop. */}
              {window.desktopBridge?.pickFolder && (
                <button
                  type="button"
                  className="btn ghost"
                  onClick={async () => {
                    try {
                      const dir = await window.desktopBridge!.pickFolder!();
                      if (dir) setScanPath(dir);
                    } catch {
                      /* dialog cancelled/failed */
                    }
                  }}
                >
                  Browse…
                </button>
              )}
              <button
                type="button"
                className="btn ghost"
                onClick={() => runScan()}
                disabled={scanning || !scanPath.trim()}
              >
                {scanning ? "Scanning…" : "Scan folder"}
              </button>
            </div>
            {scanMsg && <p className="scan-msg">{scanMsg}</p>}

            <h3>Added folders</h3>
            {sourceFolders.length === 0 ? (
              <p className="hint">No source folders yet.</p>
            ) : (
              <ul className="source-list">
                {sourceFolders.map((f) => (
                  <li key={f.id}>
                    <div>
                      <strong>{f.name}</strong>
                      <code className="selectable">{f.path}</code>
                    </div>
                    <button type="button" className="icon-btn danger" onClick={() => removeSource(f.id)}>✕</button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card span-2">
            <h2>Keyboard shortcuts</h2>
            <p className="hint">
              Every action is rebindable: click <strong>Change</strong>, then press the new
              combination. <kbd>Esc</kbd> cancels. Shortcuts are saved to this library.
            </p>
            <div className="shortcut-list">
              {SHORTCUT_ACTIONS.map((action) => {
                const meta = SHORTCUTS[action];
                const isRec = recording === action;
                return (
                  <div className="setting-row shortcut-row" key={action}>
                    <div className="shortcut-text">
                      <label>{meta.label}</label>
                      <span className="hint">{meta.hint}</span>
                    </div>
                    <div className="shortcut-controls">
                      <kbd className="combo">{shortcuts[action]}</kbd>
                      <button
                        type="button"
                        className={`btn ghost ${isRec ? "recording" : ""}`}
                        onClick={() => {
                          setRecording(isRec ? null : action);
                          setRecError(null);
                        }}
                      >
                        {isRec ? "Press a key…" : "Change"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {recError && <p className="pick-error">{recError}</p>}
            <div className="form-actions">
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  setRecording(null);
                  setRecError(null);
                  saveSettings({ shortcuts: {} });
                }}
              >
                Reset to defaults
              </button>
            </div>
          </section>

          <section className="card span-2">
            <h2>Backup &amp; restore</h2>
            <p className="hint">
              <strong>Export</strong> packs everything into one zip — the library database
              (folder structure, likes, edits, play history), every cover, and every song:
              both the downloaded ones <em>and</em> the audio inside any folder you scanned
              from outside this app. <strong>Import</strong> the zip on a fresh install and
              the whole library comes back exactly as it was — external folders land in a
              folder of the same name inside this app&apos;s data folder, and every path is
              rewritten to the new machine automatically. The page reloads after a restore.
              While the zip streams, the bar below shows percent, elapsed time and an ETA, and
              a toast confirms the moment it finishes. <strong>Choose folders</strong> exports
              only the folders you tick — their songs, covers and structure — for a smaller zip
              that restores as exactly that set.
            </p>
            <div className="scan-row">
              <button
                type="button"
                className="btn primary"
                disabled={backupBusy}
                onClick={() => void exportBackup()}
              >
                Export backup (zip)
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={backupBusy}
                onClick={openScope}
              >
                Choose folders…
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={backupBusy}
                onClick={() => restoreFileRef.current?.click()}
              >
                {restoring ? "Restoring…" : "Import backup"}
              </button>
              <input
                ref={restoreFileRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden-file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = ""; // allow re-picking the same file
                  if (file) void restoreBackup(file);
                }}
              />
            </div>
            {backupProg?.active && (
              <div className="backup-progress">
                <div
                  className="dl-bar"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={backupPct}
                  aria-label="Backup progress"
                >
                  <div className="dl-bar-fill" style={{ width: `${backupPct}%` }} />
                </div>
                <span className="hint">
                  {backupProg.phase === "preparing"
                    ? `Preparing… ${fmtDur(backupElapsed)}`
                    : backupEta !== null
                      ? `${backupPct}% · ${fmtDur(backupElapsed)} elapsed · about ${fmtDur(
                          backupEta,
                        )} left`
                      : `${backupPct}% · ${fmtDur(backupElapsed)} elapsed`}
                </span>
              </div>
            )}
            {downloadBusy && (
              <p className="hint">Wait for the active download to finish, then import.</p>
            )}
            {backupMsg && <p className="scan-msg">{backupMsg}</p>}
          </section>

          <section className="card span-2">
            <h2>About</h2>
            <p>
              <strong>Opera Music</strong> is a local-first web app. Your library database and
              cover art live in the <code>data/</code> folder of this installation
              {dataDir && (
                <>
                  {" "}
                  — on this machine: <code className="selectable">{dataDir}</code>
                </>
              )}
              .
            </p>
            <p className="hint">
              Keyboard shortcuts: <kbd>Space</kbd> play/pause · <kbd>←/→</kbd> seek 10s ·{" "}
              <kbd>Ctrl</kbd>+<kbd>←/→</kbd> prev/next · <kbd>Ctrl</kbd>+<kbd>F</kbd> search
            </p>
          </section>
        </div>

        {/* Folder-scoped export: pick exactly what goes into the zip. */}
        {scopeOpen && (
          <Modal title="Export selected folders" onClose={() => setScopeOpen(false)} width={520}>
            <p className="hint">
              Only the folders you tick — and the songs inside them — go into the backup.
              Restoring that zip brings back exactly this set, so anything left unticked stays
              behind on this machine.
            </p>
            {appFolders.length === 0 ? (
              <p className="hint">
                No folders yet — create some on the Folders page, or use "Export backup (zip)"
                to back up everything.
              </p>
            ) : (
              <>
                <div className="scope-actions">
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => setPicked(new Set(appFolders.map((f) => f.id)))}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => setPicked(new Set())}
                  >
                    None
                  </button>
                  <span className="hint">
                    {picked.size} of {appFolders.length} selected
                  </span>
                </div>
                <div className="scope-list">
                  {appFolders.map((f) => (
                    <label key={f.id} className="scope-row">
                      <input
                        type="checkbox"
                        checked={picked.has(f.id)}
                        onChange={() => togglePick(f.id)}
                      />
                      <span>{folderLabel(f)}</span>
                    </label>
                  ))}
                </div>
              </>
            )}
            <div className="form-actions">
              <button type="button" className="btn ghost" onClick={() => setScopeOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={picked.size === 0}
                onClick={() => {
                  const ids = [...picked];
                  setScopeOpen(false);
                  void exportBackup(ids);
                }}
              >
                Export {picked.size} folder{picked.size === 1 ? "" : "s"}
              </button>
            </div>
          </Modal>
        )}
      </div>
    </div>
  );
}
