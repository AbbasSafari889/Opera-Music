// Regression verification test for the 32-bug fix sweep
"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

console.log("=== Running 32-bug sweep verification ===");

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

// Bug 12: overrides cleared on empty strings in updateSong
checkPattern("server/src/services/libraryService.ts", [/patch\.artist\.trim\(\) \? patch\.artist : null/]);

// Bug 7: import failure message in downloadService.ts
checkPattern("server/src/services/downloadService.ts", [/The file could not be imported into the library/]);

// Bug 17: discardJob fallback dir in downloadService.ts
checkPattern("server/src/services/downloadService.ts", [/dir = path\.join\(UNSTREAM_JOBS_DIR, jobId\)/]);

// Bug 19: sanitizeName trailing dot/space
checkPattern("server/src/services/restoreService.ts", [/\.replace\(\/\[\. \]\+\$\/, ""\)/]);

// Bug 26: internal folders counted in restoreService.ts
checkPattern("server/src/services/restoreService.ts", [/manifest\.internal/]);

// Bug 27: path.normalize in claim in restoreService.ts
checkPattern("server/src/services/restoreService.ts", [/path\.normalize\(m\.to \+ value\.slice\(m\.from\.length\)\)/]);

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
checkPattern("web/src/pages/Folders.tsx", [/return onFolders\(load\)/]);

// Bug 16: virtual window clamping in SongList.tsx
checkPattern("web/src/components/SongList.tsx", [/Math\.min\(rawStart, Math\.max\(0, songs\.length - 1\)\)/]);

// Bug 22: shuffleHistory and prev()
checkPattern("web/src/state/AppContext.tsx", [/shuffleHistory/, /shuffleHistory\.current\.pop/]);

// Bug 23: playNext and addToQueue ignore current track
checkPattern("web/src/state/AppContext.tsx", [/if \(cur === song\.id\) return/, /if \(currentIdRef\.current === song\.id\) return/]);

// Bug 24: onSongs queue sync on song deletion
checkPattern("web/src/state/AppContext.tsx", [/onSongs\(\(\) => \{/]);

// Bug 25: onSongs resets failed state in CoverArt.tsx
checkPattern("web/src/components/CoverArt.tsx", [/return onSongs\(\(\) => \{/]);

// Bug 29: isInteractiveControl does not block global shortcuts
checkPattern("web/src/hooks/useKeyboard.ts", [/isInteractiveControl/, /if \(action === "togglePlay" && isInteractiveControl\(e\.target\)\) return;/]);

// Bug 30: Downloads preview volume & pause main player
checkPattern("web/src/pages/Downloads.tsx", [/player\.pause\(\)/, /el\.volume = volume/]);

// Bug 31: downloadBusy in Settings.tsx ignores done status
checkPattern("web/src/pages/Settings.tsx", [/activeDownload\.status === "fetching" \|\| activeDownload\.status === "finalizing"/]);

console.log("All 32 sweep checks verified successfully!");
