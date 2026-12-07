// Regression verification test for the 32-bug sweep plus the 1.8.4/1.8.5 fixes
"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

console.log("=== Running 66-check sweep verification (32 original + 1.8.4 + 1.8.5) ===");

// 1. Check syntax and patterns across server, web, and engine
function checkPattern(file, patterns, antiPatterns = []) {
  const content = fs.readFileSync(path.join(root, file), "utf8");
  for (const p of patterns) {
    assert.ok(p.test(content), `${file} should match ${p}`);
  }
  for (const ap of antiPatterns) {
    assert.ok(!ap.test(content), `${file} should NOT match ${ap}`);
  }
}

// Bug 32: VACUUM INTO in db.ts
checkPattern("server/src/db.ts", [/VACUUM INTO/], [/fs\.copyFileSync\(src, `\$\{bak\}\$\{suffix\}`\)/]);

// Bug 18: idx_app_folders_parent in db.ts
checkPattern("server/src/db.ts", [/idx_app_folders_parent/]);

// Bug 28: folder_id in findExistingStmt and isUnchanged in scannerService.ts
checkPattern("server/src/services/scannerService.ts", [/folder_id: number \| null/, /existing\.folder_id === folderId/]);

// Bug 20: user home root guard in scannerService.ts
checkPattern("server/src/services/scannerService.ts", [/function isUserHome\(/, /isUserHome\(abs\)/]);

// Bug 21: sort_order updated in updateSong
checkPattern("server/src/services/libraryService.ts", [/patch\.appFolderId !== null/, /sets\.push\("sort_order = \?"\)/]);

// Bug 12: overrides preserved on empty strings in updateSong (trimmed, non-null)
checkPattern("server/src/services/libraryService.ts", [/sets\.push\("artist_override = \?"\)/, /params\.push\(trimmedArtist\)/]);

// Bug 7: import failure message in downloadService.ts
checkPattern("server/src/services/downloadService.ts", [/The file could not be imported into the library/]);

// Bug 17: discardJob fallback dir in downloadService.ts
checkPattern("server/src/services/downloadService.ts", [/dir = path\.join\(UNSTREAM_JOBS_DIR, jobId\)/]);

// Bug 19: sanitizeName trailing dot/space
checkPattern("server/src/services/restoreService.ts", [/\.replace\(\/\[\. \]\+\$\/, ""\)/]);

// Bug 26: internal folders counted in restoreService.ts
checkPattern("server/src/services/restoreService.ts", [/manifest\.internal/]);

// Bug 27: remapped paths are normalized and must stay within the destination.
checkPattern("server/src/services/restoreService.ts", [/const dest = path\.resolve\(to,/, /if \(isInside\(dest, to\)\) return dest/]);

// Bug 9: CREATE_NO_WINDOW in engine/app/downloader.py
checkPattern("engine/app/downloader.py", [/CREATE_NO_WINDOW/]);

// Bug 1: No !!!! in Sidebar.tsx or SongList.tsx
checkPattern("web/src/components/Sidebar.tsx", [/video=\{!!node\.coverVideo\}/], [/!!!!/]);
checkPattern("web/src/components/SongList.tsx", [/video=\{!!song\.coverVideo\}/], [/!!!!/]);

// Bug 2: FolderIcon on open folder in NowPlayingPanel.tsx
checkPattern("web/src/components/NowPlayingPanel.tsx", [/<FolderIcon size=\{14\} \/>/]);

// Bug 3: lib-thumb cover size 100% in global.css
checkPattern("web/src/styles/global.css", [/\.lib-thumb \.cover-art, \.lib-thumb \.cover-video, \.lib-thumb \.default-cover \{ width: 100%; height: 100%;/]);

// Bug 4 & 5: folderPath and Enter key to save in EditSongModal
checkPattern("web/src/components/SongList.tsx", [/folderPath\(f\)/, /e\.key === "Enter" && canSave && !saving/]);

// Bug 8: skipNextVolumePersist in AppContext.tsx
checkPattern("web/src/state/AppContext.tsx", [/skipNextVolumePersist/]);

// Bug 11: MediaMetadata image/png type
checkPattern("web/src/state/AppContext.tsx", [/type: "image\/png"/], [/type: currentSong\.coverVideo/]);

// Bug 13: playCount in queue updated
checkPattern("web/src/state/AppContext.tsx", [/playCount: r\.playCount, lastPlayedAt: r\.lastPlayedAt/]);

// Bug 14: e.code layout independence in shortcuts.ts
checkPattern("web/src/shortcuts.ts", [/e\.code\.startsWith\("Key"\)/]);

// Bug 15: onFolders sync in Folders.tsx
checkPattern("web/src/pages/Folders.tsx", [/onFolders\(load\)/]);

// Bug 16: virtual window clamping in SongList.tsx
checkPattern("web/src/components/SongList.tsx", [/Math\.min\(rawStart, Math\.max\(0, songs\.length - 1\)\)/]);

// Bug 22: shuffleHistory and prev()
checkPattern("web/src/state/AppContext.tsx", [/shuffleHistory/, /shuffleHistory\.current\.pop/]);

// Bug 23: playNext and addToQueue ignore current track
checkPattern("web/src/state/AppContext.tsx", [/if \(cur === song\.id\) return/, /if \(currentIdRef\.current === song\.id\) return/]);

// Bug 24: onSongs queue sync on song deletion
checkPattern("web/src/state/AppContext.tsx", [/onSongs\(\(\) => \{/]);

// Bug 25: onSongs resets failed state in CoverArt.tsx when coversMayHaveChanged
checkPattern("web/src/components/CoverArt.tsx", [/return onSongs\(\(detail\) => \{/, /detail\?\.coversMayHaveChanged/]);

// Bug 29: isInteractiveControl does not block global shortcuts
checkPattern("web/src/hooks/useKeyboard.ts", [/isInteractiveControl/, /if \(action === "togglePlay" && isInteractiveControl\(e\.target\)\) return;/]);

// Bug 30: Downloads preview volume & pause main player
checkPattern("web/src/pages/Downloads.tsx", [/player\.pause\(\)/, /el\.volume = volume/]);

// Bug 31: downloadBusy in Settings.tsx ignores done status
checkPattern("web/src/pages/Settings.tsx", [/activeDownload\.status === "fetching" \|\| activeDownload\.status === "finalizing"/]);

// ===========================================================================
// 1.8.4 — the 20 bugs found in the full audit
// ===========================================================================

// 1. Animated (MP4) covers are visible again.
checkPattern("web/src/styles/global.css", [/\.cover-video \{[^}]*opacity: 1/]);

// 2. "Play" queues every matching row, not just the loaded page.
checkPattern("web/src/hooks/usePaginatedSongs.ts", [/const loadAll = useCallback/, /limit: wanted/]);
checkPattern("web/src/pages/Library.tsx", [/loadAll/, /void playAll\(\)/]);
checkPattern("web/src/pages/Favorites.tsx", [/loadAll/, /void playAll\(\)/]);
checkPattern("web/src/pages/Folders.tsx", [/loadAll/, /void playAll\(\)/]);

// 3. Host / Origin gate on both local services.
checkPattern("server/src/app.ts", [/Forbidden host/, /Forbidden origin/, /loopbackBind/]);
checkPattern("engine/app/main.py", [/def _host_allowed/, /Forbidden host/]);

// 4. Filenames are capped below the OS limit.
checkPattern("server/src/services/downloadService.ts", [/slice\(0, 120\)/]);
checkPattern("engine/app/downloader.py", [/\[:120\]/]);

// 5. Scanning the user's home is a client error.
checkPattern("server/src/services/scannerService.ts", [/Refusing to scan the user home folder/, /status: 400/]);

// 6. One source-folder row per real folder (case/junction insensitive).
checkPattern("server/src/services/scannerService.ts", [/function samePath/, /canonicalPath\(path\.resolve\(dir\)\)/]);

// 7. The target folder is validated BEFORE the staged file is moved.
{
  const src = fs.readFileSync(path.join(root, "server/src/services/downloadService.ts"), "utf8");
  const body = src.slice(src.indexOf("async function finalizeDownloadUnlocked"));
  const check = body.indexOf("presetFolder");
  const move = body.indexOf("placeUnique(");
  assert.ok(
    check > 0 && move > 0 && check < move,
    `folder validation must precede the move (check=${check}, move=${move})`,
  );
}

// 8. Restore / finalize cannot interleave; export refuses during restore.
checkPattern("server/src/services/libraryExclusive.ts", [/beginFinalize/, /beginRestore/]);
checkPattern("server/src/services/downloadService.ts", [/isRestoreActive\(\)/, /beginFinalize\(\)/]);
checkPattern("server/src/services/restoreService.ts", [/isFinalizeActive\(\)/, /isRestoreActive\(\)/]);

// 9. Starting the main player stops a preview.
checkPattern("web/src/pages/Downloads.tsx", [/player\.subscribe\(\(e\) => \{[\s\S]{0,120}audioRef\.current\?\.pause\(\)/]);

// 10. External links open in the user's browser from the desktop shell.
checkPattern("desktop/main.cjs", [/shell\.openExternal/]);

// 11. Large jobs poll at a slower cadence.
checkPattern("web/src/downloadStore.ts", [/BIG_JOB_POLL_MS/, /\}, interval\);/]);

// 12. Collage MP4s honour prefers-reduced-motion.
checkPattern("web/src/pages/Folders.tsx", [/useReducedMotion/, /autoPlay=\{!reduced\}/]);

// 13. Reorder is bounded below SQLite's variable cap.
checkPattern("server/src/services/libraryService.ts", [/MAX_REORDER_IDS = 20_000/]);

// 14. Uninstall "delete data" removes the database snapshots and engine state.
checkPattern("build/installer.nsh", [/library\.db\.bak/, /engine-analytics\.db/, /engine-venv/]);

// 15. Admin auth never 500s on a non-ASCII token.
checkPattern("engine/app/main.py", [/compare_digest\(token\.encode/]);

// 16. Embedded cover MIME is sniffed, not assumed.
checkPattern("engine/app/downloader.py", [/def _sniff_cover/, /cover_mime/]);

// 17. Switch/segmented state is exposed to assistive tech.
checkPattern("web/src/pages/Settings.tsx", [
  /aria-checked=\{!!settings\.shuffle\}/,
  /aria-pressed=\{settings\.repeatMode/,
]);
checkPattern("web/src/components/AppHeader.tsx", [/aria-label="Search"/]);

// 18. Now-Playing exit animation is not cut short; dead code is gone.
checkPattern("web/src/App.tsx", [/usePresence\(npOpen, 220\)/]);
checkPattern("server/src/routes/download.ts", [], [/ScanInProgressError/]);
checkPattern("web/src/types.ts", [], [/isVideoPath/]);

// 19. Search is debounced before it reaches the server.
checkPattern("web/src/pages/Library.tsx", [/setDebouncedSearch/, /250/]);

// 20. Backups carry sidecars next to external audio.
checkPattern("server/src/services/restoreService.ts", [/walkBackupFiles/, /audioStems/]);

// ===========================================================================
// 1.8.5 — pointer-only UI: no focus ring anywhere, no TAB navigation
// ===========================================================================
{
  const sidebar = fs.readFileSync(path.join(root, "web/src/components/Sidebar.tsx"), "utf8");
  const count = (sidebar.match(/tabIndex=\{-1\}/g) || []).length;
  assert.ok(count >= 8, `sidebar still has keyboard-focusable rows (${count}/8 opted out)`);
}
checkPattern("web/src/styles/global.css", [
  /:focus,\s*:focus-visible \{ outline: none !important; \}/,
  /\.search-box:focus-within \{ box-shadow: none; \}/,
]);
checkPattern("web/src/hooks/useKeyboard.ts", [/e\.key === "Tab"/, /e\.preventDefault\(\)/]);

// ===========================================================================
// 1.8.9 — 39-bug audit sweep
// ===========================================================================
checkPattern("server/src/app.ts", [/name\.startsWith\(`\$\{machine\}\.`\)/, /bareIp\(/]);
checkPattern("server/src/config.ts", [/fs\.mkdirSync\(DATA_DIR, \{ recursive: true \}\)/]);
checkPattern("server/src/services/unstreamService.ts", [/needsHealthCheck/, /UNSTREAM_DESKTOP:/]);
checkPattern("server/src/routes/download.ts", [/isAllowedSourceUrl/]);
checkPattern("server/src/services/libraryService.ts", [/db\.exec\("BEGIN"\)/, /if \(visited\.has\(node\.id\)\)/]);
checkPattern("server/src/services/restoreService.ts", [/DELETE FROM music_folders WHERE id NOT IN/]);
checkPattern("server/src/services/metadataService.ts", [/function validateCoverUpload/]);
checkPattern("server/src/routes/library.ts", [/Invalid appFolderId/]);
checkPattern("engine/app/net.py", [/the page needs to be reloaded/]);
checkPattern("engine/app/downloader.py", [/include_mp3: bool = False/]);
checkPattern("engine/app/ytdlp.py", [/has_cookies = bool\(COOKIEFILE_LIVE\) or browser_ok/]);
checkPattern("engine/app/jobs.py", [/if track\.id in job\.tracks:/]);
checkPattern("engine/app/lyrics.py", [/html_lib\.unescape/]);
checkPattern("engine/app/analytics.py", [/max\(0, min\(limit, 1000\)\)/]);
checkPattern("web/src/audio/player.ts", [/this\.el\.error !== null/]);
checkPattern("web/src/components/ContextMenu.tsx", [/if \(exiting\) return;/]);
checkPattern("web/src/shortcuts.ts", [/else if \(e\.code && e\.code\.startsWith\("Key"\)\)/]);
checkPattern("desktop/main.cjs", [/prevAppOrigin/, /lib\/preferences\.cjs/, /lib\/windowState\.cjs/]);
checkPattern("desktop/lib/windowState.cjs", [/getNormalBounds\(\)/]);
checkPattern("build/installer.nsh", [/desktop-preferences\.json/]);

// ===========================================================================
// 1.9.0 — Windows 10/11 installation & desktop polish
// ===========================================================================
checkPattern(
  "build/installer.nsh",
  [/WinVer\.nsh/, /AtLeastWin10/, /nsDialogs::Create 1018/],
  [/nsDialogs::Create 101 30 180 100/],
);
checkPattern("desktop/main.cjs", [
  /setAppUserModelId/,
  /PORTABLE_EXECUTABLE_DIR/,
  /OPERA_DISABLE_GPU/,
  /render-process-gone/,
  /windowsHide:\s*true/,
]);
checkPattern("server/src/services/unstreamService.ts", [/taskkill[\s\S]{0,120}windowsHide:\s*true/]);
checkPattern("desktop/package.json", [/brand\/icon\.ico/, /uninstallDisplayName/]);

// ===========================================================================
// Gaming Mode — low RAM/CPU/GPU optimization + offscreen/hidden video pause
// ===========================================================================
checkPattern("server/src/routes/settings.ts", [/sanitizeSettingsPatch/, /"\/trim"/]);
checkPattern("server/src/services/settingsService.ts", [
  /export function sanitizeSettingsPatch/,
  /applyServerPerformanceProfile/,
  /PRAGMA shrink_memory/,
  /PRAGMA cache_size = -512/,
  /PRIORITY_BELOW_NORMAL/,
]);
checkPattern("server/src/services/unstreamService.ts", [
  /stopEngineIfIdle/,
  /setEngineIdleShutdown/,
  /inFlightCalls/,
  /err instanceof UnstreamHttpError && err\.status === 404/,
]);
checkPattern("desktop/main.cjs", [
  /app:set-gaming-mode/,
  /window:visibility/,
  /clearCache/,
  /disableHardwareAcceleration/,
  /renderer-process-limit/,
  /PRIORITY_BELOW_NORMAL/,
  /Gaming Mode/,
  /req\.on\("timeout", \(\) => req\.destroy\(\)\)/,
]);
checkPattern("desktop/package.json", [/lib\/\*\*\/\*\.cjs/]);
checkPattern("desktop/preload.cjs", [/webFrame\.clearCache/, /app:get-gaming-info/, /app:relaunch/]);
checkPattern("web/src/components/ErrorBoundary.tsx", [/componentDidCatch/, /Reload Opera Music/]);
checkPattern("web/src/main.tsx", [/ErrorBoundary/]);
checkPattern("web/src/App.tsx", [/gaming-hibernated/, /clearRendererCache/]);
checkPattern("web/src/hooks/useVideoActivity.ts", [/IntersectionObserver/, /\.pause\(\)/]);
checkPattern("web/src/components/CoverArt.tsx", [/useVideoActivity/, /usePageVisible/]);
checkPattern("web/src/pages/Folders.tsx", [/useVideoActivity/, /usePageVisible/]);
checkPattern("web/src/styles/global.css", [/\[data-gaming="1"\]/, /backdrop-filter: none !important/, /\.app\.gaming-hibernated/]);
checkPattern("web/src/pages/Settings.tsx", [
  /gaming-mode-toggle/,
  /aria-checked=\{!!settings\.gamingMode\}/,
  /Ultra-Low RAM active/,
  /Free RAM now/,
  /Restart to restore GPU/,
]);
checkPattern("web/src/components/AppHeader.tsx", [/hd-gaming/, /GamepadIcon/]);

// ===========================================================================
// UI/UX & Animation Polish — strictly disabled in Gaming Mode
// ===========================================================================
checkPattern("web/src/styles/global.css", [
  /\[data-gaming="1"\] \.hd-bubble-glass/,
  /\[data-gaming="1"\] \.hd-bubble-wave/,
  /\[data-gaming="1"\] \.np-cover-wrap::before/,
  /\[data-gaming="1"\] \.progress-tooltip/,
  /\.toggle\.on \.knob \{ transform: translateX\(20px\); \}/,
]);
checkPattern("web/src/components/ProgressBar.tsx", [/gamingMode/, /progress-tooltip/]);
checkPattern("web/src/components/PlayerBar.tsx", [/pb-track-btn/, /pb-info-swap/, /is-playing/]);
checkPattern("web/src/components/NowPlayingPanel.tsx", [/np-cover-wrap/, /np-cover-anim/]);
checkPattern("web/src/hooks/usePresence.ts", [/dataset\.gaming === "1"/]);
checkPattern("web/src/components/Modal.tsx", [/dataset\.gaming === "1"/]);
checkPattern("web/src/components/ContextMenu.tsx", [/dataset\.gaming === "1"/]);
checkPattern("web/src/theme.ts", [/dataset\.gaming !== "1"/]);

console.log("All 66 + 1.8.9 + 1.9.0 + Gaming Mode + UI/UX sweep checks verified successfully!");
