// Bug-hunt: a comprehensive, scripted sweep over the whole system.
//
// Two layers, both self-contained (no test framework — same pattern as
// scripts/selfcheck.cjs):
//
//   LIVE    Boots the real server against a throwaway data dir and a stub
//           download engine (no Python, no network), then walks the entire
//           REST surface: scanning, dedup, tags/counts, covers (image + MP4),
//           range streaming, folders/reorder scope, settings sanitising,
//           favorites, play history, drag-drop import, the full download
//           resolve→preview→finalize flow, backup export/restore — and, one
//           by one, a regression case for every bug fixed in the bug sweep.
//
//   STATIC  Source-level assertions for the fixes that need a browser or the
//           Electron shell to observe (CoverArt recovery, download cover
//           wiring, keyboard guards, toast layout, service worker, tray
//           lifecycle). Each one pins the exact code shape; they fail loudly
//           if the fix is reverted.
//
// Run:  npm run test:hunt        (builds first)
//   or: npm run build && node scripts/test_bug_hunt.cjs
//
// The engine's own Python suite lives separately: cd engine && uv run pytest -q
"use strict";

const { spawn, execFileSync } = require("node:child_process");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const yauzl = require("yauzl");
const { ZipArchive } = require("archiver");

const root = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opera-bughunt-"));
const dataDir = path.join(tmp, "data");
const musicA = path.join(tmp, "musicA"); // main scan fixtures
fs.mkdirSync(path.join(musicA, "sub"), { recursive: true });

const passed = [];
const failed = [];
async function expect(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed.push(`${name} — ${e.message}`);
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}
function section(title) {
  console.log(`\n=== ${title} ===`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Minimal 8-bit PCM WAV; freq/seed vary the content. */
function writeWav(file, seconds, freq, phase) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sr = 8000;
  const n = Math.floor(sr * seconds);
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    data[i] = 128 + Math.round(100 * Math.sin((2 * Math.PI * freq * i) / sr + phase));
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr, 28);
  h.writeUInt16LE(1, 32);
  h.writeUInt16LE(8, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

/** Minimal MP3 with an ID3v2.3 TIT2 + APIC (embedded cover). */
function writeMp3WithCover(file, title, png, fill) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const frame = Buffer.alloc(417, fill); // 128 kbps @ 44.1 kHz, no padding
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;

  const enc = (id, payload) => {
    const h = Buffer.alloc(10);
    h.write(id, 0, "ascii");
    h.writeUInt32BE(payload.length, 4);
    return Buffer.concat([h, payload]);
  };
  const tit2 = enc("TIT2", Buffer.concat([Buffer.from([0]), Buffer.from(title, "utf8")]));
  const apic = enc(
    "APIC",
    Buffer.concat([
      Buffer.from([0]),
      Buffer.from("image/png", "ascii"),
      Buffer.from([0]),
      Buffer.from([3]), // front cover
      Buffer.from([0]), // empty description
      png,
    ]),
  );
  const frames = Buffer.concat([tit2, apic]);
  const syncsafe = (n) => {
    const b = Buffer.alloc(4);
    b[0] = (n >> 21) & 0x7f;
    b[1] = (n >> 14) & 0x7f;
    b[2] = (n >> 7) & 0x7f;
    b[3] = n & 0x7f;
    return b;
  };
  const header = Buffer.concat([
    Buffer.from("ID3", "ascii"),
    Buffer.from([3, 0, 0]),
    syncsafe(frames.length),
  ]);
  fs.writeFileSync(file, Buffer.concat([header, frames, frame, frame, frame, frame]));
}

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

// musicA fixtures: three unique tracks + one byte-identical duplicate.
writeWav(path.join(musicA, "one.wav"), 0.5, 440, 0);
writeWav(path.join(musicA, "two.wav"), 0.5, 660, 0);
writeWav(path.join(musicA, "sub", "three.wav"), 0.5, 880, 0);
fs.copyFileSync(path.join(musicA, "one.wav"), path.join(musicA, "copy.wav"));

// ---------------------------------------------------------------------------
// Stub download engine (health / resolve / download / jobs / path)
// ---------------------------------------------------------------------------

let STUB_URL = "";

function startStubEngine() {
  const staging = path.join(dataDir, "unstream-jobs");
  fs.mkdirSync(staging, { recursive: true });
  // A job's staging folder — what discard() removes (must live INSIDE staging).
  const jobDir = path.join(staging, "jobstub");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "junk.txt"), "staged");

  // One staged file per scenario. finalize() MOVES staged files, so each test
  // needs its own.
  const stagedFinal = path.join(staging, "final song.wav");
  const stagedDup = path.join(staging, "dup song.wav");
  const stagedScan = path.join(staging, "scan song.wav");
  const stagedGone = path.join(staging, "gone song.wav"); // never created
  writeWav(stagedFinal, 0.4, 505, 0);
  fs.copyFileSync(path.join(musicA, "one.wav"), stagedDup); // identical content → duplicate
  writeWav(stagedScan, 0.4, 515, 0);
  const outside = path.join(musicA, "one.wav"); // path-jail scenario

  const byTrack = {
    huntfinal: stagedFinal,
    huntdup: stagedDup,
    huntjail: outside,
    huntscan: stagedScan,
    huntgone: stagedGone,
  };
  const collection = {
    kind: "track",
    name: "Stub Song",
    owner: "Stub Channel",
    cover_url: null,
    tracks: [
      {
        id: "huntfinal",
        title: "Stub Song",
        artists: ["Stub Channel"],
        album: "",
        duration_ms: 9000,
        cover_url: null,
        source_url: "https://www.youtube.com/watch?v=huntfinal",
        preview_url: null,
      },
    ],
  };
  const jobState = (id) => ({
    id,
    name: "Stub",
    quality: "192",
    dir: path.join(staging, "jobstub"),
    tracks: Object.entries(byTrack).map(([tid, p]) => ({
      id: tid,
      status: "done",
      progress: 1,
      error: null,
      error_kind: null,
      ext: "wav",
      path: p,
    })),
    done: Object.keys(byTrack).length,
    failed: 0,
    cancelled: 0,
    total: Object.keys(byTrack).length,
    finished: true,
  });

  let lastStartBody = null;

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const send = (code, obj) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        const u = new URL(req.url, "http://stub");
        const seg = u.pathname.split("/");
        if (req.method === "GET" && u.pathname === "/health") return send(200, { status: "ok" });
        if (req.method === "GET" && u.pathname === "/__stub/state")
          return send(200, { lastStartBody });
        if (req.method === "POST" && u.pathname === "/api/resolve") {
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          } catch {
            /* defaults */
          }
          const tracks = body.find
            ? [
                ...collection.tracks,
                {
                  id: "huntmissing",
                  title: "Missing Song",
                  artists: ["Stub Channel"],
                  album: "",
                  duration_ms: 9000,
                  cover_url: null,
                  source_url: null,
                  preview_url: null,
                  find_error: "No results found",
                },
              ]
            : collection.tracks;
          return send(200, { ...collection, tracks });
        }
        if (req.method === "POST" && u.pathname === "/api/download") {
          try {
            lastStartBody = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          } catch {
            /* keep previous */
          }
          return send(200, { job_id: "huntjob000001" });
        }
        if (req.method === "GET" && /^\/api\/jobs\/[^/]+$/.test(u.pathname))
          return send(200, jobState(seg[3]));
        if (req.method === "POST" && /^\/api\/jobs\/[^/]+\/cancel$/.test(u.pathname))
          return send(200, jobState(seg[3]));
        if (req.method === "POST" && /^\/api\/jobs\/[^/]+\/tracks\/[^/]+\/retry$/.test(u.pathname))
          return send(200, jobState(seg[3]));
        const m = u.pathname.match(/^\/api\/jobs\/[^/]+\/tracks\/([^/]+)\/path$/);
        if (req.method === "GET" && m) {
          const p = byTrack[m[1]];
          if (!p) return send(404, { detail: "Track not ready" });
          return send(200, { path: p, dir: path.dirname(p), filename: path.basename(p) });
        }
        send(404, { detail: "Not Found" });
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, staging });
    });
  });
}

// ---------------------------------------------------------------------------
// Server bootstrap (same handshake as selfcheck)
// ---------------------------------------------------------------------------

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "server", "dist", "index.js")], {
      env: {
        ...process.env,
        OPA_SERVER_READY: "1",
        OPERA_PORT: "0",
        OPERA_HOST: "127.0.0.1",
        OPERA_DATA_DIR: dataDir,
        OPERA_WEB_DIR: path.join(root, "web", "dist"),
        OPERA_UNSTREAM_URL: STUB_URL,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      // Kill the half-booted child so a failed run can actually exit.
      try {
        child.kill();
      } catch {
        /* already dead */
      }
      reject(new Error("server did not become ready"));
    }, 20000);
    child.stdout.on("data", (c) => {
      buf += c;
      const m = buf.match(/^OPA_SERVER_READY (\d+)$/m);
      if (m) {
        clearTimeout(timer);
        resolve({ child, base: `http://127.0.0.1:${m[1]}` });
      }
    });
    child.stderr.on("data", (c) => process.stderr.write(c));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (code ${code})`));
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function j(base, p, init) {
  const res = await fetch(base + p, init);
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, body, res };
}
const jsonInit = (method, payload) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
});
async function getJson(base, p) {
  return j(base, p);
}
async function postJson(base, p, payload) {
  return j(base, p, jsonInit("POST", payload));
}

/** Read one entry out of an in-memory zip (via yauzl). */
function readZipEntry(buf, name) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zf) => {
      if (err) return reject(err);
      let settled = false;
      const done = (e, v) => {
        if (settled) return;
        settled = true;
        try {
          zf.close();
        } catch {
          /* already closed */
        }
        e ? reject(e) : resolve(v);
      };
      zf.on("entry", (entry) => {
        if (entry.fileName !== name) {
          zf.readEntry();
          return;
        }
        zf.openReadStream(entry, (e, stream) => {
          if (e) return done(e);
          const chunks = [];
          stream.on("data", (c) => chunks.push(c));
          stream.on("end", () => done(null, Buffer.concat(chunks)));
          stream.on("error", done);
        });
      });
      zf.on("end", () => done(new Error(`entry not found in zip: ${name}`)));
      zf.on("error", done);
      zf.readEntry();
    });
  });
}

/** Every entry name in an in-memory zip. */
function listZipNames(buf) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zf) => {
      if (err) return reject(err);
      const names = [];
      zf.on("entry", (e) => {
        names.push(e.fileName);
        zf.readEntry();
      });
      zf.on("end", () => resolve(names));
      zf.on("error", reject);
      zf.readEntry();
    });
  });
}

/** Build an in-memory zip from {name, data} entries (stored/deflated by archiver). */
function buildZip(entries, destFile) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const out = fs.createWriteStream(destFile);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try {
        out.destroy();
      } catch {
        /* ignore */
      }
      reject(e);
    };
    archive.on("error", fail);
    out.on("close", () => {
      if (settled) return;
      settled = true;
      resolve(fs.readFileSync(destFile));
    });
    archive.pipe(out);
    for (const e of entries) archive.append(e.data, { name: e.name });
    Promise.resolve(archive.finalize()).catch(fail);
  });
}

// ---------------------------------------------------------------------------
// LAYER 1 — STATIC: source-level proof for the fixes a browser would observe
// ---------------------------------------------------------------------------

async function staticExpect(name, file, present, absent = []) {
  await expect(name, () => {
    const src = fs.readFileSync(path.join(root, file), "utf8");
    const missing = present.filter((p) => !p.test(src)).map(String);
    const unwanted = absent.filter((p) => p.test(src)).map(String);
    if (missing.length || unwanted.length) {
      const bits = [];
      if (missing.length) bits.push(`missing: ${missing.join(" | ")}`);
      if (unwanted.length) bits.push(`still present: ${unwanted.join(" | ")}`);
      throw new Error(`${file} → ${bits.join("; ")}`);
    }
  });
}

async function staticLayer() {
  section("STATIC — structural proof of the UI/Electron/desktop fixes");

  // BUG 3 — a new cover revision must clear a previous 404 placeholder.
  await staticExpect(
    "#3 CoverArt resets `failed` when THIS url gets a new revision",
    "web/src/components/CoverArt.tsx",
    [/onCovers\(\(\) => \{[\s\S]{0,600}?setFailed\(false\)/, /revRef\.current = next/],
  );

  // BUG 4 — the single-song cover picker must actually reach the API.
  await staticExpect(
    "#4 downloadStore uploads a draft's song cover after finalize",
    "web/src/downloadStore.ts",
    [/songCover\.set\(/, /if \(cover && r\.songId\)/, /cover\?: File \| null/],
  );
  await staticExpect(
    "#4 Downloads page passes coverFile into start/downloadFromPreview",
    "web/src/pages/Downloads.tsx",
    [/\bcover: coverFile/, /downloadFromPreview\(\{[^}]*\bcover: coverFile/s],
  );

  // BUG 5 — finalize must not ride the directory-scan lock.
  await staticExpect(
    "#5 scanner exports a lock-free single-file import",
    "server/src/services/scannerService.ts",
    [/export async function importSingleFile/],
  );
  await staticExpect(
    "#5+#7 finalize uses importSingleFile + canonical-path lookup",
    "server/src/services/downloadService.ts",
    [
      /importSingleFile\(dest\)/,
      /findSongByPath\(dest\) \?\? findSongByPath\(canonicalPath\(dest\)\)/,
    ],
    [/importPaths\(\[dest\]\)/],
  );

  // BUG 6 — nested controls on folder cards must keep their own Enter/Space.
  await staticExpect(
    "#6 FolderCard ignores keys that originated on nested controls",
    "web/src/pages/Folders.tsx",
    [/if \(e\.target !== e\.currentTarget\) return;/],
  );

  // BUG 8 — a drive root is never a source folder.
  await staticExpect(
    "#8 drive-root guard in the scanner",
    "server/src/services/scannerService.ts",
    [/function isDriveRoot\(/, /Refusing to scan a whole drive/],
  );

  // BUG 9 — PATCH type-validates every provided field.
  await staticExpect(
    "#9 PATCH /api/songs rejects wrong-typed fields",
    "server/src/routes/library.ts",
    [/favorite must be a boolean/, /artist must be a string/, /album must be a string/],
  );

  // BUG 10 — a row vanishing mid-update must be a 404, not a TypeError → 500.
  await staticExpect(
    "#10 updateSong throws a 404 instead of asserting the row exists",
    "server/src/services/libraryService.ts",
    [/const missing = \(\) =>/, /if \(!updated\) throw missing\(\);/, /\{ status: 404 \}/],
    [/return getSong\(id\)!\;/],
  );

  // BUG 11 — honest counts + a failed cover extraction is retried.
  await staticExpect(
    "#11a a re-read file is counted `updated`, never `unchanged`",
    "server/src/services/scannerService.ts",
    [/else counts\.updated\+\+;/],
    [/existing\.size_bytes !== size\) counts\.updated/],
  );
  await staticExpect(
    "#11b cover_checked column + failure reset + cheap-pass gate",
    "server/src/db.ts",
    [/cover_checked", "INTEGER NOT NULL DEFAULT 1"/],
  );
  await staticExpect(
    "#11b scanner resets cover_checked when extraction fails",
    "server/src/services/scannerService.ts",
    [/UPDATE songs SET cover_checked = 0/, /existing\.cover_checked === 1/],
  );

  // BUG 12 — reorder lists are scoped to one parent.
  await staticExpect(
    "#12 reorder scope checks (songs + folders)",
    "server/src/services/libraryService.ts",
    [
      /All songs in a reorder must belong to the same folder/,
      /All folders in a reorder must share the same parent/,
      /reorder list contains song ids that do not exist/,
    ],
  );

  // BUG 13 — baseline response hardening.
  await staticExpect(
    "#13 nosniff + CSP middleware on every response",
    "server/src/app.ts",
    [/X-Content-Type-Options/, /Content-Security-Policy/, /frame-ancestors 'none'/],
  );

  // BUG 1 — boundary matching in classification and remap.
  await staticExpect(
    "#1 isInside matches only on a path boundary",
    "server/src/services/restoreService.ts",
    [/a\.startsWith\(b\.endsWith\(path\.sep\) \? b : b \+ path\.sep\)/],
  );

  // BUG 2 — extract order: db (+validation) → probe → swap → payload; no old pass.
  await expect("#2 restore order: probe before swap, payload after swap, no extractPayload", () => {
    const src = fs.readFileSync(path.join(root, "server/src/services/restoreService.ts"), "utf8");
    const fn = src.slice(src.indexOf("export async function receiveAndRestore"));
    assert.ok(fn.length > 100, "receiveAndRestore not found");
    const probe = fn.indexOf("await probeDatabase(");
    const swap = fn.indexOf("closeDatabase()");
    const files = fn.indexOf("await extractFiles(");
    assert.ok(probe > 0 && swap > 0 && files > 0, `positions probe=${probe} swap=${swap} files=${files}`);
    assert.ok(probe < swap, "probeDatabase must run BEFORE the swap");
    assert.ok(swap < files, "extractFiles must run AFTER the swap");
    assert.ok(!/extractPayload/.test(src), "old extractPayload pass is still around");
  });
  await staticExpect(
    "#2+#1 note plumbing reaches the UI",
    "web/src/types.ts",
    [/note\?: string/],
  );
  await staticExpect(
    "#2 Settings surfaces a partial-restore note before reloading",
    "web/src/pages/Settings.tsx",
    [/s\.note/],
  );

  // BUG 14/15/21 — Electron tray/server lifecycle.
  await staticExpect(
    "#14+#15+#21 main.cjs: ready resets backoff, buffer keeps its tail, one tray listener",
    "desktop/main.cjs",
    [
      /restarts = 0;/,
      /buffer\.slice\(\(m\.index \?\? 0\) \+ m\[0\]\.length\)/,
      /^app\.on\("window-all-closed", \(\) => \{\}\);/m,
    ],
    [/^\s{2,}app\.on\("window-all-closed"/m], // never registered inside a function
  );

  // BUG 16 — engine banner refetches after resolve attempts.
  await staticExpect(
    "#16 engine status refetches on every resolve attempt",
    "web/src/pages/Downloads.tsx",
    [/\.dlEngine\(\)/, /\}, \[resolving\]\)/],
  );

  // BUG 17 — a foreign drop never fires a reorder POST.
  await staticExpect(
    "#17 SongList drop ignores drags that are not ours",
    "web/src/components/SongList.tsx",
    [/if \(dragIdRef\.current === null\) return;/],
  );

  // BUG 18 — toast anchors to the player row, not a fixed height.
  await staticExpect(
    "#18 toast is a grid item above the player row",
    "web/src/styles/global.css",
    [/\.toast \{[\s\S]{0,500}?grid-area: player/, /translateY\(calc\(-100% - 22px\)\)/],
    [/bottom: calc\(var\(--player-h\)/],
  );

  // BUG 19 — offline install must survive one unreachable shell URL.
  await staticExpect(
    "#19 sw.js installs shell entries individually",
    "web/public/sw.js",
    [/cache\.add\(url\)\.catch/],
    [/cache\.addAll\(SHELL\)/],
  );

  // BUG 20 — the song table exposes a real table structure.
  await staticExpect(
    "#20 SongList ARIA table structure",
    "web/src/components/SongList.tsx",
    [/role="table"/, /aria-rowcount/, /role="rowgroup"/, /role="columnheader"/, /role="cell"/],
  );

  // BUG 22 — collage samples are pruned to what the view can render.
  await staticExpect(
    "#22 Folders prunes stale collage samples",
    "web/src/pages/Folders.tsx",
    [/setCollages\(\(prev\) => \{/, /keep\.has\(Number\(k\)\)/],
  );

  // Syntax of every shipped script we touched.
  await expect("desktop + service worker parse as valid JavaScript", () => {
    for (const f of ["desktop/main.cjs", "desktop/preload.cjs", "web/public/sw.js"]) {
      execFileSync(process.execPath, ["--check", path.join(root, f)], { stdio: "pipe" });
    }
  });
}

// ---------------------------------------------------------------------------
// LAYER 2 — LIVE: full HTTP sweep against a real server
// ---------------------------------------------------------------------------

async function liveLayer(base, stub) {
  const dlPost = (route, payload) => postJson(base, route, payload);
  const scanDir = (dir) => postJson(base, "/api/scan", { path: dir });
  const findSong = async (fileName) => {
    const r = await getJson(base, `/api/songs?search=${encodeURIComponent(fileName)}&count=1`);
    return (r.body?.songs ?? []).find((s) => s.fileName === fileName) ?? null;
  };
  /** Resolve a UNIQUE fixture file to its id (never key off a duplicated one). */
  const mustFind = async (fileName) => {
    const s = await findSong(fileName);
    assert.ok(s, `fixture song not found in the library: ${fileName}`);
    return s.id;
  };

  // ---- S1: security headers, health, SPA, JSON 404 -------------------------
  section("S1 · security headers · health · SPA · error shapes");
  await expect("nosniff + CSP + referrer policy on every response", async () => {
    const r = await fetch(base + "/api/health");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    const csp = r.headers.get("content-security-policy") || "";
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /img-src 'self' data: blob: https: http:/);
  });
  await expect("health shape {ok, app}", async () => {
    const r = await getJson(base, "/api/health");
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.app, "opera-music");
  });
  await expect("SPA index served", async () => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<div id="root">/);
  });
  await expect("unknown /api route is JSON 404", async () => {
    const r = await getJson(base, "/api/nope");
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: "Not found" });
  });
  await expect("malformed JSON body is 400 (not HTML 500)", async () => {
    const r = await fetch(base + "/api/songs/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{oops",
    });
    assert.equal(r.status, 400);
  });
  await expect("x-powered-by is disabled", async () => {
    const r = await fetch(base + "/api/health");
    assert.equal(r.headers.get("x-powered-by"), null);
  });

  // ---- S2: scanning, dedup, drive roots, source folders --------------------
  section("S2 · scanner: counts · dedup · drive-root guard · source folders");
  await expect("first scan: 3 added, 1 duplicate, 0 failed", async () => {
    const r = await scanDir(musicA);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.added, 3, JSON.stringify(r.body));
    assert.equal(r.body.duplicates, 1);
    assert.equal(r.body.failed, 0);
    assert.equal(r.body.totalSongs, 3);
  });
  await expect("rescan is idempotent (0 added, cheap pass holds)", async () => {
    const r = await scanDir(musicA);
    assert.equal(r.body.added, 0);
    assert.equal(r.body.duplicates, 1);
    assert.equal(r.body.unchanged, 3, JSON.stringify(r.body));
    assert.equal(r.body.totalSongs, 3);
  });
  await expect("scan of a missing path is 400", async () => {
    const r = await scanDir(path.join(tmp, "does-not-exist"));
    assert.equal(r.status, 400);
  });
  await expect("scanning a whole drive is refused with 400", async () => {
    const r = await scanDir(path.parse(musicA).root);
    assert.equal(r.status, 400, `got ${r.status}`);
    assert.match(r.body?.error || "", /whole drive/);
  });
  await expect("importing a drive root as a path fails it, never registers it", async () => {
    const r = await postJson(base, "/api/scan/paths", { paths: [path.parse(musicA).root] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.failed, 1, JSON.stringify(r.body));
    const folders = (await getJson(base, "/api/scan/folders")).body.folders;
    assert.ok(
      !folders.some((f) => f.path === path.parse(musicA).root),
      "a drive root was registered as a source folder",
    );
  });
  await expect("scan status shape", async () => {
    const r = await getJson(base, "/api/scan/status");
    assert.equal(typeof r.body.scanning, "boolean");
    assert.equal(r.body.scanning, false);
  });
  let forgotId = null;
  await expect("source folders: list → forget → songs survive → 404 for missing", async () => {
    const forgetDir = path.join(tmp, "forgetme");
    writeWav(path.join(forgetDir, "keepme.wav"), 0.4, 999, 0);
    const s = await scanDir(forgetDir);
    assert.equal(s.status, 200);
    const list = await getJson(base, "/api/scan/folders");
    const row = list.body.folders.find((f) => f.path === forgetDir);
    assert.ok(row, "source folder not listed");
    forgotId = row.id;
    const del = await j(base, `/api/scan/folders/${forgotId}`, { method: "DELETE" });
    assert.equal(del.status, 204);
    assert.ok(await findSong("keepme.wav"), "songs must survive source removal");
    const again = await j(base, "/api/scan/folders/999999", { method: "DELETE" });
    assert.equal(again.status, 404, `missing source delete got ${again.status}`);
  });

  // ---- S3: BUG 11a — an mtime-only change is reported as `updated` --------
  section("S3 · BUG 11a · mtime-only change must count as updated");
  await expect("same-size, mtime-only change re-reads and reports updated", async () => {
    const mdir = path.join(tmp, "mtime-dir");
    const file = path.join(mdir, "touchy.wav");
    writeWav(file, 0.4, 477, 0);
    const first = await scanDir(mdir);
    assert.equal(first.body.added, 1, JSON.stringify(first.body));
    // Change ONLY the mtime (same size, same content) — the cheap pass must
    // notice, re-read, and the report must not claim "unchanged".
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(file, future, future);
    const second = await scanDir(mdir);
    assert.equal(second.body.added, 0);
    assert.equal(second.body.updated, 1, `expected updated=1, got ${JSON.stringify(second.body)}`);
    assert.equal(second.body.unchanged, 0, "mtime-only change was reported unchanged");
  });

  // ---- S4: BUG 11b — a failed cover extraction is retried -----------------
  section("S4 · BUG 11b · failed embedded-cover extraction is retried");
  await expect("cover extraction failing once does not freeze the file forever", async () => {
    const coversDir = path.join(dataDir, "covers");
    const stash = path.join(tmp, "covers-stash");
    const cdir = path.join(tmp, "cov-retry");
    const mp3 = path.join(cdir, "retry.mp3");
    writeMp3WithCover(mp3, "Retry", PNG_1PX, 0x33);

    // Make the cover write fail: the covers directory is simply not there.
    fs.renameSync(coversDir, stash);
    try {
      const first = await scanDir(cdir);
      assert.equal(first.body.added, 1, JSON.stringify(first.body));
      assert.ok(first.body.failed >= 1, `expected a failed cover write, got ${JSON.stringify(first.body)}`);
      const song = await findSong("retry.mp3");
      assert.ok(song, "retry.mp3 not imported");
      const g1 = await fetch(base + `/api/covers/${song.id}`);
      assert.equal(g1.status, 404, "cover path should be unset after the failed write");

      // Put the directory back: the file on disk did NOT change (same size +
      // mtime), so only the cover_checked gate can force a re-read.
      fs.mkdirSync(coversDir, { recursive: true });
      const second = await scanDir(cdir);
      assert.equal(second.body.failed, 0, JSON.stringify(second.body));
      const g2 = await fetch(base + `/api/covers/${song.id}`);
      assert.equal(g2.status, 200, "embedded cover was never extracted after the failure");
      assert.equal(Buffer.from(await g2.arrayBuffer()).equals(PNG_1PX), true, "wrong cover bytes");
      const after = await findSong("retry.mp3");
      assert.equal(after.coverModified, 0, "extracted art must not read as user-set");
    } finally {
      // Always hand the covers dir back for the rest of the run.
      if (!fs.existsSync(coversDir)) {
        fs.mkdirSync(path.dirname(coversDir), { recursive: true });
        if (fs.existsSync(stash)) fs.renameSync(stash, coversDir);
        else fs.mkdirSync(coversDir, { recursive: true });
      } else if (fs.existsSync(stash)) {
        // first scan recreated nothing; merge anything stray back
        fs.rmSync(coversDir, { recursive: true, force: true });
        fs.renameSync(stash, coversDir);
      }
    }
  });

  // ---- S5: songs — pagination, search, orders, play history, validation ----
  section("S5 · songs · search · orders · play history · validation (BUG 9)");
  let songs = [];
  await expect("list + count + pagination pages never overlap", async () => {
    const all = await getJson(base, "/api/songs?count=1");
    assert.ok(all.body.total >= 3, `total ${all.body.total}`);
    songs = all.body.songs;
    const p1 = await getJson(base, "/api/songs?limit=2&offset=0&count=1");
    const p2 = await getJson(base, "/api/songs?limit=2&offset=2&count=1");
    assert.equal(p1.body.songs.length, 2);
    assert.equal(p1.body.total, all.body.total);
    const ids = [...p1.body.songs, ...p2.body.songs].map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, "pages overlap");
  });
  await expect("search by title + literal % and _ match nothing", async () => {
    const hit = await getJson(base, "/api/songs?search=three&count=1");
    assert.equal(hit.body.total, 1);
    assert.equal(hit.body.songs[0].displayTitle, "three");
    for (const q of ["%", "_"]) {
      const r = await getJson(base, `/api/songs?search=${encodeURIComponent(q)}&count=1`);
      assert.equal(r.body.total, 0, `wildcard ${q} matched ${r.body.total} songs`);
    }
  });
  await expect("order=recent returns newest first", async () => {
    const r = await getJson(base, "/api/songs?order=recent");
    const stamps = r.body.songs.map((s) => s.createdAt);
    assert.deepEqual(stamps, [...stamps].sort((a, b) => b - a));
  });
  // copy.wav is a byte-identical twin of one.wav — whichever the walk reaches
  // first wins and the other is counted a duplicate, so the loser's FILE NAME
  // may not exist in the library at all. Key every fixture off a unique file.
  const songA = await mustFind("two.wav");
  const songB = await mustFind("three.wav");
  await expect("play recording de-dupes inside 30s; unknown id is 404", async () => {
    const first = await postJson(base, `/api/songs/${songA}/play`, {});
    assert.equal(first.status, 200);
    assert.equal(first.body.playCount, 1);
    const second = await postJson(base, `/api/songs/${songA}/play`, {});
    assert.equal(second.body.playCount, 1, "re-play inside the window counted again");
    const miss = await postJson(base, "/api/songs/999999/play", {});
    assert.equal(miss.status, 404);
  });
  await expect("order=played/plays: only played songs, correct order", async () => {
    await postJson(base, `/api/songs/${songB}/play`, {});
    const played = await getJson(base, "/api/songs?order=played");
    assert.ok(played.body.songs.length >= 2);
    assert.ok(
      played.body.songs.every((s) => s.playCount > 0 && s.lastPlayedAt > 0),
      "unplayed song leaked into history",
    );
    assert.equal(played.body.songs[0].id, songB, "most recently played must come first");
    const plays = await getJson(base, "/api/songs?order=plays");
    for (let i = 1; i < plays.body.songs.length; i++) {
      assert.ok(plays.body.songs[i - 1].playCount >= plays.body.songs[i].playCount, "not desc");
    }
  });
  await expect("by-ids: requested order preserved, missing dropped, junk → 400", async () => {
    const r = await dlPost("/api/songs/by-ids", { ids: [songB, songA, 999999] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.songs.map((s) => s.id), [songB, songA]);
    for (const body of [{}, { ids: [] }, { ids: ["x"] }]) {
      const bad = await dlPost("/api/songs/by-ids", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
  });
  await expect("id 0 / non-numeric / empty PATCH are 4xx", async () => {
    assert.equal((await getJson(base, "/api/songs/0")).status, 400);
    assert.equal((await getJson(base, "/api/songs/abc")).status, 400);
    const empty = await j(base, `/api/songs/${songA}`, jsonInit("PATCH", {}));
    assert.equal(empty.status, 400);
    const blank = await j(base, `/api/songs/${songA}`, jsonInit("PATCH", { displayTitle: "   " }));
    assert.equal(blank.status, 400);
    const badFolder = await j(base, `/api/songs/${songA}`, jsonInit("PATCH", { appFolderId: 3.5 }));
    assert.equal(badFolder.status, 400);
  });
  await expect("BUG 9: wrong-typed PATCH fields are 400, not a silent no-op", async () => {
    for (const body of [{ artist: 123 }, { album: true }, { favorite: "yes" }]) {
      const r = await j(base, `/api/songs/${songA}`, jsonInit("PATCH", body));
      assert.equal(r.status, 400, `${JSON.stringify(body)} got ${r.status}`);
    }
    // …and a real boolean still works, ending back where it started.
    const good = await j(base, `/api/songs/${songA}`, jsonInit("PATCH", { favorite: true }));
    assert.equal(good.status, 200);
    assert.equal(good.body.song.favorite, 1);
    await j(base, `/api/songs/${songA}`, jsonInit("PATCH", { favorite: false }));
  });
  await expect("PATCH/DELETE of a missing id are 404 (not 200 {} / 204)", async () => {
    const p = await j(base, "/api/songs/999999", jsonInit("PATCH", { artist: "x" }));
    assert.equal(p.status, 404, `PATCH got ${p.status}`);
    const d = await j(base, "/api/songs/999999", { method: "DELETE" });
    assert.equal(d.status, 404, `DELETE got ${d.status}`);
  });

  // ---- S6: favorites -------------------------------------------------------
  section("S6 · favorites");
  await expect("toggle roundtrip + favoriteOnly + type enforcement", async () => {
    let r = await postJson(base, `/api/favorites/${songA}/toggle`, {});
    assert.equal(r.body.song.favorite, 1);
    const only = await getJson(base, "/api/songs?favoriteOnly=1&count=1");
    assert.equal(only.body.total, 1);
    // PUT requires a REAL boolean (the string "false" used to coerce to true).
    const bad = await j(base, `/api/favorites/${songA}`, jsonInit("PUT", { favorite: "false" }));
    assert.equal(bad.status, 400, `string "false" got ${bad.status}`);
    const miss = await postJson(base, "/api/favorites/999999/toggle", {});
    assert.equal(miss.status, 404);
    r = await postJson(base, `/api/favorites/${songA}/toggle`, {});
    assert.equal(r.body.song.favorite, 0);
  });

  // ---- S7: folders — hierarchy, collages, covers, cascade, reorder scope ---
  section("S7 · folders · collages · cascade · reorder scope (BUG 12)");
  let parent = null;
  let child = null;
  await expect("nested folder CRUD + parentId validation", async () => {
    let r = await dlPost("/api/folders", { name: "Parent" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    parent = r.body.folder;
    r = await dlPost("/api/folders", { name: "Child", parentId: parent.id });
    assert.equal(r.status, 201);
    child = r.body.folder;
    assert.equal((await dlPost("/api/folders", { name: "   " })).status, 400);
    assert.equal((await dlPost("/api/folders", { name: "Bad", parentId: "abc" })).status, 400);
    assert.equal((await dlPost("/api/folders", { name: "Bad", parentId: 999999 })).status, 404);
  });
  await expect("tree reports recursive counts; breadcrumb; paginated songs", async () => {
    for (const sid of [songA, songB]) {
      const m = await postJson(base, "/api/folders/move", {
        songId: sid,
        appFolderId: child.id,
      });
      assert.equal(m.status, 200, JSON.stringify(m.body));
    }
    const tree = await getJson(base, "/api/folders/tree");
    const p = tree.body.tree.find((n) => n.id === parent.id);
    assert.ok(p, "parent missing from tree");
    assert.equal(p.totalSongCount, 2);
    assert.equal(p.children[0].totalSongCount, 2);
    const pathR = await getJson(base, `/api/folders/${child.id}/path`);
    assert.deepEqual(pathR.body.path.map((f) => f.name), ["Parent", "Child"]);
    const page = await getJson(base, `/api/folders/${child.id}/songs?limit=2`);
    assert.equal(page.body.total, 2);
    assert.equal(page.body.songs.length, 2);
    const roots = await getJson(base, "/api/folders/roots");
    assert.ok(roots.body.folders.some((f) => f.id === parent.id), "/roots missing parent");
  });
  await expect("collage samples batched; empty ids → 400", async () => {
    const r = await getJson(base, `/api/folders/collages?ids=${parent.id},${child.id}`);
    assert.equal(r.status, 200);
    assert.equal((r.body.collages[String(child.id)] ?? []).length, 2);
    assert.equal((await getJson(base, "/api/folders/collages?ids=")).status, 400);
  });
  await expect("missing folder: rename/children/path/songs/move → 404", async () => {
    const patch = await j(base, "/api/folders/999999", jsonInit("PATCH", { name: "Ghost" }));
    assert.equal(patch.status, 404);
    for (const p of ["/children", "/path", "/songs"]) {
      assert.equal((await getJson(base, `/api/folders/999999${p}`)).status, 404, p);
    }
    const move = await postJson(base, "/api/folders/move", {
      songId: songA,
      appFolderId: 424242,
    });
    assert.equal(move.status, 404);
  });
  await expect("folder cover upload + fetch persists a real file", async () => {
    const r = await j(base, `/api/folders/${child.id}/cover`, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: PNG_1PX,
    });
    assert.equal(r.status, 200);
    const g = await fetch(base + `/api/folders/${child.id}/cover`);
    assert.equal(g.status, 200);
    assert.ok(fs.existsSync(path.join(dataDir, "covers", `f-${child.id}.png`)));
  });
  await expect("manual song reorder inside the folder persists", async () => {
    const before = await getJson(base, `/api/folders/${child.id}/songs?limit=10`);
    const ids = before.body.songs.map((s) => s.id).reverse();
    const r = await dlPost("/api/songs/reorder", { ids });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await getJson(base, `/api/folders/${child.id}/songs?limit=10`);
    assert.deepEqual(after.body.songs.map((s) => s.id), ids);
  });
  await expect("BUG 12: reorder rejects unknown and cross-folder lists", async () => {
    const unknown = await dlPost("/api/songs/reorder", { ids: [999999] });
    assert.equal(unknown.status, 400, `unknown song id got ${unknown.status}`);
    const junk = await dlPost("/api/songs/reorder", { ids: ["x"] });
    assert.equal(junk.status, 400);

    // Second folder holding the other song → a mixed list must be refused.
    const mk = await dlPost("/api/folders", { name: "Reorder Scope" });
    assert.equal(mk.status, 201);
    const scope = mk.body.folder;
    await postJson(base, "/api/folders/move", {
      songId: songB,
      appFolderId: scope.id,
    });
    const mixed = await dlPost("/api/songs/reorder", { ids: [songA, songB] });
    assert.equal(mixed.status, 400, `cross-folder list got ${mixed.status}`);
    // folders side: junk + unknown
    assert.equal((await dlPost("/api/folders/reorder", { ids: ["x"] })).status, 400);
    const fUnknown = await dlPost("/api/folders/reorder", { ids: [999999] });
    assert.equal(fUnknown.status, 400, `unknown folder id got ${fUnknown.status}`);
    // undo
    await postJson(base, "/api/folders/move", { songId: songB, appFolderId: child.id });
    await j(base, `/api/folders/${scope.id}`, { method: "DELETE" });
  });
  await expect("folder reorder flips sibling order and persists", async () => {
    const one = (await dlPost("/api/folders", { name: "Reorder One" })).body.folder;
    const two = (await dlPost("/api/folders", { name: "Reorder Two" })).body.folder;
    const flip = await dlPost("/api/folders/reorder", { ids: [two.id, one.id] });
    assert.equal(flip.status, 200, JSON.stringify(flip.body));
    const list = await getJson(base, "/api/folders");
    const tops = list.body.folders.filter((f) => f.parentId === null).map((f) => f.id);
    assert.ok(tops.indexOf(two.id) < tops.indexOf(one.id), "order did not flip");
    await j(base, `/api/folders/${one.id}`, { method: "DELETE" });
    await j(base, `/api/folders/${two.id}`, { method: "DELETE" });
  });
  await expect("deleting the parent cascades children and removes cover files", async () => {
    const r = await j(base, `/api/folders/${parent.id}`, { method: "DELETE" });
    assert.equal(r.status, 204);
    assert.ok(
      !fs.existsSync(path.join(dataDir, "covers", `f-${child.id}.png`)),
      "child cover file orphaned",
    );
    const tree = await getJson(base, "/api/folders/tree");
    assert.ok(
      !tree.body.tree.some((n) => n.id === parent.id),
      "parent still in the tree after delete",
    );
  });
  await expect("after cascade every previously-moved song is unorganized", async () => {
    for (const sid of [songA, songB]) {
      const s = await getJson(base, `/api/songs/${sid}`);
      assert.equal(s.body.song.appFolderId, null, `song ${sid} still filed`);
    }
  });

  // ---- S8: song covers (image, MP4, 404, 413) ------------------------------
  section("S8 · song covers: image · MP4 · 404 · 25MB cap");
  await expect("image cover upload + fetch is byte-exact", async () => {
    const r = await j(base, `/api/covers/${songA}`, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: PNG_1PX,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.coverVideo, false);
    const g = await fetch(base + `/api/covers/${songA}`);
    assert.equal(g.status, 200);
    assert.equal(g.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await g.arrayBuffer()).equals(PNG_1PX), true);
  });
  await expect("MP4 cover: flagged video, served with Range", async () => {
    const bytes = Buffer.concat([Buffer.from("ftypisom"), Buffer.alloc(64, 1)]);
    const r = await j(base, `/api/covers/${songA}`, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4" },
      body: bytes,
    });
    assert.equal(r.body.coverVideo, true);
    const g = await fetch(base + `/api/covers/${songA}`, { headers: { Range: "bytes=0-3" } });
    assert.equal(g.status, 206);
    assert.equal(g.headers.get("content-type"), "video/mp4");
    assert.equal(g.headers.get("content-range"), `bytes 0-3/${bytes.length}`);
  });
  await expect("missing cover → 404; oversized cover → 413", async () => {
    const freshId = await mustFind("touchy.wav");
    const miss = await fetch(base + `/api/covers/${freshId}`);
    assert.equal(miss.status, 404);
    const big = Buffer.alloc(26 * 1024 * 1024, 7);
    const r = await j(base, `/api/covers/${freshId}`, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: big,
    });
    assert.equal(r.status, 413, `got ${r.status}`);
  });

  // ---- S9: audio range streaming ------------------------------------------
  section("S9 · audio: full body · RFC 7233 ranges · 416 · 404");
  const audioUrl = base + `/api/audio/${songA}`;
  // Size from the row itself — never assume which fixture file won the dedup.
  const audioRec = await getJson(base, `/api/songs/${songA}`);
  const fullSize = fs.statSync(audioRec.body.song.filePath).size;
  await expect("full 200 + Accept-Ranges + exact length", async () => {
    const r = await fetch(audioUrl);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("accept-ranges"), "bytes");
    assert.equal(Number(r.headers.get("content-length")), fullSize);
  });
  await expect("bytes=0-99 → 206 with exact slice", async () => {
    const r = await fetch(audioUrl, { headers: { Range: "bytes=0-99" } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), `bytes 0-99/${fullSize}`);
    assert.equal(Number(r.headers.get("content-length")), 100);
  });
  await expect("suffix bytes=-16 → last 16 bytes", async () => {
    const r = await fetch(audioUrl, { headers: { Range: "bytes=-16" } });
    assert.equal(r.status, 206);
    assert.equal(
      r.headers.get("content-range"),
      `bytes ${fullSize - 16}-${fullSize - 1}/${fullSize}`,
    );
  });
  await expect("open-ended bytes=10- → EOF", async () => {
    const r = await fetch(audioUrl, { headers: { Range: "bytes=10-" } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), `bytes 10-${fullSize - 1}/${fullSize}`);
  });
  await expect("unsatisfiable / inverted ranges → 416; garbage → 200 (RFC ignore); unknown id → 404", async () => {
    for (const h of [
      { Range: `bytes=${fullSize + 5}-` },
      { Range: "bytes=50-10" },
    ]) {
      const r = await fetch(audioUrl, { headers: h });
      assert.equal(r.status, 416, `${h.Range} got ${r.status}`);
    }
    // RFC 7233 §3.1: syntactically invalid / multi-range specs are ignored.
    for (const h of [{ Range: "bytes=abc" }, { Range: "bytes=0-1,5-9" }, { Range: "items=0-1" }]) {
      const r = await fetch(audioUrl, { headers: h });
      assert.equal(r.status, 200, `${h.Range} got ${r.status}`);
    }
    assert.equal((await fetch(base + "/api/audio/99999")).status, 404);
  });

  // ---- S10: settings sanitising -------------------------------------------
  section("S10 · settings: clamp · whitelist · shortcuts · scanDir cap");
  await expect("PATCH clamps volume, drops unknown keys, validates repeatMode", async () => {
    const r = await j(base, "/api/settings", jsonInit("PATCH", { volume: 5, hacker: true }));
    assert.equal(r.status, 200);
    assert.equal(r.body.settings.volume, 1);
    assert.ok(!("hacker" in r.body.settings));
    const bad = await j(base, "/api/settings", jsonInit("PATCH", { repeatMode: "banana" }));
    assert.equal(bad.status, 200);
    assert.notEqual(bad.body.settings.repeatMode, "banana");
    const good = await j(base, "/api/settings", jsonInit("PATCH", { repeatMode: "one" }));
    assert.equal(good.body.settings.repeatMode, "one");
    await j(base, "/api/settings", jsonInit("PATCH", { repeatMode: "off", volume: 0.8 }));
  });
  await expect("shortcut overrides: known actions kept, junk dropped", async () => {
    const r = await j(
      base,
      "/api/settings",
      jsonInit("PATCH", { shortcuts: { togglePlay: "K", bogus: "X", next: 5 } }),
    );
    assert.equal(r.body.settings.shortcuts.togglePlay, "K");
    assert.ok(!("bogus" in r.body.settings.shortcuts));
    assert.ok(!("next" in r.body.settings.shortcuts));
    await j(base, "/api/settings", jsonInit("PATCH", { shortcuts: {} }));
  });
  await expect("scanDir longer than 4096 chars is refused", async () => {
    const before = (await getJson(base, "/api/settings")).body.settings.scanDir;
    const r = await j(base, "/api/settings", jsonInit("PATCH", { scanDir: "x".repeat(4097) }));
    assert.equal(r.body.settings.scanDir, before, "oversized scanDir leaked into settings");
  });

  // ---- S11: drag & drop import --------------------------------------------
  section("S11 · drag-drop import: dirs + loose files + junk");
  await expect("mixed import counts correctly; junk ignored, missing failed", async () => {
    const dropDir = path.join(tmp, "dropped");
    writeWav(path.join(dropDir, "dropped-song.wav"), 0.4, 300, 2);
    // In its own subdir: a loose file registers its PARENT as a source folder,
    // and registering the shared tmp root would make every export walk it.
    const loose = path.join(tmp, "loose", "loose-song.wav");
    writeWav(loose, 0.4, 330, 3);
    fs.writeFileSync(path.join(tmp, "notes.txt"), "not audio");
    const before = (await getJson(base, "/api/songs?count=1")).body.total;
    const r = await postJson(base, "/api/scan/paths", {
      paths: [dropDir, loose, path.join(tmp, "notes.txt")],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.added, 2, JSON.stringify(r.body));
    assert.equal(r.body.failed, 0, "junk file must be skipped, not failed");
    assert.equal(r.body.totalSongs, before + 2);
    const miss = await postJson(base, "/api/scan/paths", { paths: [path.join(tmp, "nope")] });
    assert.equal(miss.body.failed, 1);
    for (const body of [{}, { paths: [] }, { paths: [42] }]) {
      assert.equal((await postJson(base, "/api/scan/paths", body)).status, 400, JSON.stringify(body));
    }
  });

  // ---- S12: downloads via the stub engine (+ BUG 5, BUG 4 API half) -------
  section("S12 · downloads: resolve · find · start · preview · finalize · BUG 5");
  await expect("engine status reports the (stub) sidecar running", async () => {
    const r = await getJson(base, "/api/download/engine");
    assert.equal(r.status, 200);
    assert.equal(r.body.running, true);
  });
  await expect("resolve rejects non-links; returns metadata for real ones", async () => {
    assert.equal((await dlPost("/api/download/resolve", { url: "not a url" })).status, 400);
    const r = await dlPost("/api/download/resolve", {
      url: "https://www.youtube.com/watch?v=huntfinal",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.owner, "Stub Channel");
    assert.ok(!r.body.tracks.some((t) => t.find_error), "find ran without being asked");
  });
  await expect("find=true flags the unfound track (red/unselectable row contract)", async () => {
    const r = await dlPost("/api/download/resolve", {
      url: "https://www.youtube.com/watch?v=huntfinal",
      find: true,
    });
    const missing = r.body.tracks.find((t) => t.id === "huntmissing");
    assert.ok(missing, "find=true should surface the unfound track");
    assert.match(missing.find_error, /No results/);
    assert.equal(missing.source_url, null);
  });
  await expect("start validates ids/sources and forwards sources to the engine", async () => {
    assert.equal(
      (await dlPost("/api/download/start", { url: "https://x.test/v", trackIds: [] })).status,
      400,
    );
    const tooMany = Array.from({ length: 2001 }, (_, i) => `t${i}`);
    assert.equal(
      (await dlPost("/api/download/start", { url: "https://x.test/v", trackIds: tooMany })).status,
      400,
    );
    assert.equal(
      (
        await dlPost("/api/download/start", {
          url: "https://x.test/v",
          trackIds: ["huntfinal"],
          sources: ["not", "a", "map"],
        })
      ).status,
      400,
    );
    // 700-track playlists are normal (cap is 2000).
    const many = Array.from({ length: 715 }, (_, i) => `stubtrack${i}`);
    assert.equal(
      (await dlPost("/api/download/start", { url: "https://open.spotify.com/playlist/x", trackIds: many }))
        .status,
      200,
    );
    const r = await dlPost("/api/download/start", {
      url: "https://www.youtube.com/watch?v=huntfinal",
      trackIds: ["huntfinal"],
      sources: { huntfinal: "https://www.youtube.com/watch?v=huntfinal" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.jobId, "huntjob000001");
    const st = await (await fetch(`${STUB_URL}/__stub/state`)).json();
    assert.equal(
      st.lastStartBody.sources.huntfinal,
      "https://www.youtube.com/watch?v=huntfinal",
      "Opera did not forward the sources map",
    );
  });
  await expect("job poll reports tracks done", async () => {
    const r = await getJson(base, "/api/download/job/huntjob000001");
    assert.equal(r.status, 200);
    assert.equal(r.body.finished, true);
    assert.ok(r.body.tracks.every((t) => t.status === "done"));
  });
  await expect("preview streams with Range; a path outside staging is refused", async () => {
    const res = await fetch(`${base}/api/download/preview/huntjob000001/huntfinal`, {
      headers: { Range: "bytes=0-99" },
    });
    assert.equal(res.status, 206);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.length, 100);
    assert.ok(buf.equals(fs.readFileSync(path.join(stub.staging, "final song.wav")).subarray(0, 100)));
    const jail = await fetch(`${base}/api/download/preview/huntjob000001/huntjail`);
    assert.equal(jail.status, 400, "path jail did not hold");
  });
  await expect("finalize validates title/artist and missing staging", async () => {
    assert.equal(
      (await dlPost("/api/download/finalize", { jobId: "huntjob000001", trackId: "huntfinal", title: "", artist: "A" }))
        .status,
      400,
    );
    assert.equal(
      (
        await dlPost("/api/download/finalize", {
          jobId: "huntjob000001",
          trackId: "huntfinal",
          title: "T",
          artist: "",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await dlPost("/api/download/finalize", {
          jobId: "huntjob000001",
          trackId: "huntgone",
          title: "Gone",
          artist: "Gone",
        })
      ).status,
      400,
      "missing staged file must be a 400",
    );
  });
  await expect("BUG 5: finalize succeeds WHILE a folder scan is running", async () => {
    // A scan big enough that its single-flight lock is observably held while
    // the finalize request arrives; we wait for the lock, never guess.
    const bigScan = path.join(tmp, "bigscan");
    for (let i = 0; i < 120; i++) {
      writeWav(path.join(bigScan, `big-${String(i).padStart(3, "0")}.wav`), 8, 700 + i, 0);
    }
    const scanP = scanDir(bigScan);
    let sawScanning = false;
    for (let t = 0; t < 5000 && !sawScanning; t += 2) {
      const st = await getJson(base, "/api/scan/status");
      sawScanning = st.body.scanning;
      if (!sawScanning) await sleep(2);
    }
    assert.ok(sawScanning, "the scan never reported running — window too small to test");
    // With the old shared lock this answered 409 until the scan finished.
    const fin = await dlPost("/api/download/finalize", {
      jobId: "huntjob000001",
      trackId: "huntscan",
      title: "During Scan",
      artist: "Bug Hunt",
    });
    assert.equal(fin.status, 200, `finalize during scan got ${fin.status}: ${JSON.stringify(fin.body)}`);
    assert.ok(fin.body.songId, "no songId returned");
    const scanRes = await scanP;
    assert.equal(scanRes.status, 200, JSON.stringify(scanRes.body));
    assert.equal(scanRes.body.added, 120, JSON.stringify(scanRes.body));
  });
  await expect("finalize imports into Downloads folder with edited metadata", async () => {
    const r = await dlPost("/api/download/finalize", {
      jobId: "huntjob000001",
      trackId: "huntfinal",
      title: "My Stub Title",
      artist: "My Stub Artist",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.songId);
    assert.ok(
      fs.existsSync(path.join(dataDir, "downloads", "My Stub Artist - My Stub Title.wav")),
      "file not moved into downloads",
    );
    const list = await getJson(
      base,
      `/api/songs?search=${encodeURIComponent("My Stub Title")}`,
    );
    const s = list.body.songs.find((x) => x.id === r.body.songId);
    assert.ok(s, "song not listed");
    assert.equal(s.displayTitle, "My Stub Title");
    assert.equal(s.artist, "My Stub Artist");
    const folders = (await getJson(base, "/api/folders")).body.folders;
    const dl = folders.find((f) => f.name === "Downloads");
    assert.ok(dl, "Downloads folder not created");
    assert.equal(s.appFolderId, dl.id, "song not filed under Downloads");
    // BUG 4, API half: the cover upload the UI now performs right after this
    // must work on the freshly imported song.
    const up = await j(base, `/api/covers/${r.body.songId}`, {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: PNG_1PX,
    });
    assert.equal(up.status, 200, `post-finalize cover upload got ${up.status}`);
    const g = await fetch(base + `/api/covers/${r.body.songId}`);
    assert.equal(g.status, 200);
    assert.equal(Buffer.from(await g.arrayBuffer()).equals(PNG_1PX), true);
  });
  await expect("finalize honors an explicit folderId; identical content → duplicate", async () => {
    const folder = (await dlPost("/api/folders", { name: "Album Folder" })).body.folder;
    const r = await dlPost("/api/download/finalize", {
      jobId: "huntjob000001",
      trackId: "huntjail", // outside staging → refused by the jail
      title: "Jail",
      artist: "Jail",
      folderId: folder.id,
    });
    assert.equal(r.status, 400, "a path outside staging was accepted");
    // Duplicate content: staged copy of an already-imported file.
    const d = await dlPost("/api/download/finalize", {
      jobId: "huntjob000001",
      trackId: "huntdup",
      title: "Copy Title",
      artist: "Copy Artist",
    });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.duplicate, true, "identical content was not reported as duplicate");
    await j(base, `/api/folders/${folder.id}`, { method: "DELETE" });
  });
  await expect("retry re-queues inside the same job; discard wipes its folder", async () => {
    const rr = await dlPost("/api/download/job/huntjob000001/retry/huntfinal", {});
    assert.equal(rr.status, 200, JSON.stringify(rr.body));
    assert.equal(rr.body.id, "huntjob000001");
    const jobDir = path.join(stub.staging, "jobstub");
    assert.ok(fs.existsSync(jobDir), "job folder should exist before discard");
    const d = await dlPost("/api/download/job/huntjob000001/discard", {});
    assert.equal(d.status, 200);
    assert.equal(d.body.ok, true);
    assert.ok(!fs.existsSync(jobDir), "job folder not removed");
    assert.ok(fs.existsSync(stub.staging), "staging root must survive");
  });

  // ---- S13: backup export (+ BUG 1 classification) -------------------------
  section("S13 · backup export: headers · manifest classification (BUG 1)");
  await expect("export streams a real zip with the dated filename", async () => {
    const res = await fetch(base + "/api/settings/export");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /zip/);
    assert.match(
      res.headers.get("content-disposition") || "",
      /attachment; filename="opera-music-backup-\d{4}-\d{2}-\d{2}\.zip"/,
    );
    const zip = Buffer.from(await res.arrayBuffer());
    assert.ok(zip.length > 500, `zip too small: ${zip.length}`);
    assert.equal(zip[0], 0x50);
    assert.equal(zip[1], 0x4b);
    global.__huntZip = zip;
  });
  await expect("BUG 1: a folder whose name EXTENDS the data dir path is external", async () => {
    const sib = `${dataDir}-sib`;
    fs.mkdirSync(sib, { recursive: true });
    writeWav(path.join(sib, "Sibling Song.wav"), 0.4, 620, 0);
    const scan = await scanDir(sib);
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.added, 1);

    const res = await fetch(base + "/api/settings/export");
    assert.equal(res.status, 200);
    const zip = Buffer.from(await res.arrayBuffer());
    const manifest = JSON.parse((await readZipEntry(zip, "manifest.json")).toString("utf8"));
    // With bare-prefix matching, `<dataDir>-sib` was classified INTERNAL with a
    // rel of "..", then filtered out of the manifest entirely.
    assert.ok(
      Array.isArray(manifest.external) &&
        manifest.external.some((e) => e.from === sib),
      `sibling not in manifest.external: ${JSON.stringify(manifest.external)}`,
    );
    const internals = Array.isArray(manifest.internal) ? manifest.internal : [];
    assert.ok(
      internals.every((rel) => !String(rel).split("/").includes("..")),
      `manifest.internal carries a ".." entry: ${JSON.stringify(internals)}`,
    );
    global.__huntZip = zip; // newest zip for the restore tests below
  });

  await expect("export includes each song from nested scan roots exactly once", async () => {
    const root = `${dataDir}-nested`;
    const nested = path.join(root, "Inside");
    fs.mkdirSync(nested, { recursive: true });
    writeWav(path.join(root, "Parent.wav"), 0.4, 540, 0);
    writeWav(path.join(nested, "Child.wav"), 0.4, 560, 0);
    for (const dir of [root, nested]) {
      const scan = await scanDir(dir);
      assert.equal(scan.status, 200, JSON.stringify(scan.body));
    }

    const res = await fetch(base + "/api/settings/export");
    assert.equal(res.status, 200);
    const zip = Buffer.from(await res.arrayBuffer());
    const entries = await listZipNames(zip);
    assert.equal(entries.filter((name) => name.endsWith("/Parent.wav")).length, 1);
    assert.equal(entries.filter((name) => name.endsWith("/Child.wav")).length, 1);
    global.__huntZip = zip;
  });

  // ---- S14: restore — round trip, corrupt-db probe (BUG 2), non-zip -------
  section("S14 · restore: round trip · BUG 2 probe-before-swap · non-zip");
  await expect("export → break → restore brings the library back exactly", async () => {
    const zip = global.__huntZip;
    assert.ok(zip, "no zip from the export tests");
    const before = await getJson(base, "/api/songs?count=1");
    assert.ok(before.body.total > 0, "nothing to break");
    const doomed = before.body.songs[0].id;
    const del = await j(base, `/api/songs/${doomed}`, { method: "DELETE" });
    assert.equal(del.status, 204);
    const broken = await getJson(base, "/api/songs?count=1");
    assert.equal(broken.body.total, before.body.total - 1, "delete did not take");

    const res = await fetch(base + "/api/settings/restore", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: zip,
    });
    const summary = await res.json();
    assert.equal(res.status, 200, JSON.stringify(summary));
    assert.equal(summary.songs, before.body.total, "summary count wrong");
    assert.ok(!summary.note, `happy-path restore reported a note: ${summary.note}`);
    const after = await getJson(base, "/api/songs?count=1");
    assert.equal(after.body.total, before.body.total, "restore did not bring the songs back");
    // A data-dir song keeps its exact path across a same-machine restore.
    // Boundary matters (the very bug this suite hunts for): a bare
    // startsWith(dataDir) also matches `<dataDir>-sib\…`, which is an EXTERNAL
    // folder that is *supposed* to be relocated.
    const inData = before.body.songs.find(
      (s) => s.filePath === dataDir || s.filePath.startsWith(dataDir + path.sep),
    );
    if (inData) {
      const still = after.body.songs.find((s) => s.id === inData.id);
      assert.ok(still, "a data-dir song was lost");
      assert.equal(still.filePath, inData.filePath, "data-dir path must be untouched");
    }
    const tree = await getJson(base, "/api/folders/tree");
    assert.ok(Array.isArray(tree.body.tree), "folder tree lost after restore");
    global.__huntZip = null;
  });
  await expect("BUG 2: a corrupt database is refused BEFORE anything live is touched", async () => {
    // Seed a sentinel cover on disk. The zip carries a replacement for it —
    // under the old order (extract everything → swap → rollback) the sentinel
    // was overwritten even though the restore failed.
    const coversDir = path.join(dataDir, "covers");
    fs.mkdirSync(coversDir, { recursive: true });
    const sentinelRel = "covers/_bughunt-sentinel.png";
    const sentinelAbs = path.join(dataDir, sentinelRel);
    fs.writeFileSync(sentinelAbs, PNG_1PX);

    const before = await getJson(base, "/api/songs?count=1");
    const zip = await buildZip(
      [
        {
          name: "manifest.json",
          data: Buffer.from(
            JSON.stringify({ app: "opera-music", format: 2, dataDir, internal: [], external: [] }),
          ),
        },
        { name: "library.db", data: Buffer.from("this is definitely not a sqlite database!!") },
        { name: sentinelRel, data: Buffer.alloc(64, 0x58) }, // would clobber the sentinel
      ],
      path.join(tmp, "corrupt-restore.zip"),
    );

    const res = await fetch(base + "/api/settings/restore", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: zip,
    });
    const body = await res.json().catch(() => ({}));
    assert.equal(res.status, 400, `corrupt restore got ${res.status}: ${JSON.stringify(body)}`);
    assert.match(body.error || "", /could not be opened/, `unexpected error: ${body.error}`);

    // Library untouched…
    const after = await getJson(base, "/api/songs?count=1");
    assert.equal(after.body.total, before.body.total, "library changed despite the failed restore");
    // …and the live payload file was NOT overwritten by the rejected zip.
    assert.ok(
      fs.existsSync(sentinelAbs) && fs.readFileSync(sentinelAbs).equals(PNG_1PX),
      "live cover was clobbered by a restore that then failed",
    );
    fs.rmSync(sentinelAbs, { force: true });
  });
  await expect("restore rejects a non-backup upload without harming the library", async () => {
    const before = await getJson(base, "/api/songs?count=1");
    const res = await fetch(base + "/api/settings/restore", {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: Buffer.from("this is not a zip at all"),
    });
    assert.equal(res.status, 400, `got ${res.status}`);
    const after = await getJson(base, "/api/songs?count=1");
    assert.equal(after.body.total, before.body.total, "library damaged by a rejected restore");
  });

  // ---- S15: backup progress API + folder-scoped export ----------------------
  section("S15 · backup: progress status · folder-scoped export");

  await expect("export/status reflects the last finished export", async () => {
    let s = null;
    for (let i = 0; i < 30; i++) {
      s = (await getJson(base, "/api/settings/export/status")).body;
      if (s && !s.active && s.finishedAt) break;
      await sleep(100);
    }
    assert.ok(s && !s.active, `status: ${JSON.stringify(s)}`);
    assert.ok(s.finishedAt > 0, "finishedAt missing");
    assert.ok(s.bytes > 0 && s.total > 0, `bytes=${s.bytes} total=${s.total}`);
    assert.equal(s.cancelled, false);
    assert.equal(s.error, null);
    assert.equal(s.scoped, false, "the last export before this one was a full backup");
  });

  await expect("export scope validation: junk → 400, unknown folder → 404", async () => {
    assert.equal((await getJson(base, "/api/settings/export?folders=abc")).status, 400);
    assert.equal((await getJson(base, "/api/settings/export?folders=999999")).status, 404);
  });

  await expect("scoped export carries only the chosen folder's songs, covers and structure", async () => {
    const folder = (await dlPost("/api/folders", { name: "Scope Me" })).body.folder;
    const target = await mustFind("two.wav"); // unique musicA track (never in data/downloads)
    const moved = await postJson(base, "/api/folders/move", {
      songId: target,
      appFolderId: folder.id,
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    const res = await fetch(base + `/api/settings/export?folders=${folder.id}`);
    assert.equal(res.status, 200, `scoped export got ${res.status}`);
    assert.match(res.headers.get("content-disposition") || "", /-folders\.zip"/);
    const zip = Buffer.from(await res.arrayBuffer());

    // 1) The snapshot itself is trimmed: one song, one folder-tree, nothing else.
    const dbBuf = await readZipEntry(zip, "library.db");
    const tmpDb = path.join(tmp, "scoped-check.db");
    fs.writeFileSync(tmpDb, dbBuf);
    const { DatabaseSync } = require("node:sqlite");
    const snap = new DatabaseSync(tmpDb);
    const snapSongs = snap.prepare("SELECT file_path FROM songs").all();
    const snapFolders = snap.prepare("SELECT name FROM app_folders").all();
    snap.close();
    fs.rmSync(tmpDb, { force: true });
    assert.equal(
      snapSongs.length,
      1,
      `scoped db has ${snapSongs.length} songs: ${JSON.stringify(snapSongs)}`,
    );
    assert.ok(
      String(snapSongs[0].file_path).toLowerCase().endsWith("two.wav"),
      snapSongs[0].file_path,
    );
    assert.ok(
      snapFolders.some((f) => f.name === "Scope Me"),
      "chosen folder missing from the scoped db",
    );
    assert.ok(
      !snapFolders.some((f) => f.name === "Downloads"),
      "an unrelated folder leaked into the scoped db",
    );

    // 2) The payload follows the scope: only the chosen song's audio/cover.
    const names = await listZipNames(zip);
    const srcEntries = names.filter(
      (n) => n.startsWith("musicA/") || n.startsWith("external/musicA/"),
    );
    assert.ok(srcEntries.length >= 1, "the chosen song's source audio is missing");
    assert.ok(
      srcEntries.every((n) => n.endsWith("two.wav")),
      `out-of-scope source audio leaked: ${srcEntries}`,
    );
    assert.ok(
      !names.some((n) => /(?:^|\/)(three|one|copy)\.wav$/.test(n)),
      "another musicA song leaked into the zip",
    );
    assert.ok(
      !names.some((n) => n.startsWith("downloads/") || n.startsWith("external/downloads/")),
      "downloads payload leaked",
    );
    assert.ok(
      !names.some((n) => n.startsWith("bigscan/") || n.startsWith("external/bigscan/")),
      "an unrelated source's payload leaked",
    );
    const coverEntries = names.filter((n) => n.startsWith("covers/"));
    // The kept song's cover under whatever extension it currently has (S8
    // replaced this song's PNG with an MP4 live cover) — read it from the row
    // instead of hardcoding an extension.
    const targetRow = (await getJson(base, `/api/songs/${target}`)).body.song;
    const coverName = targetRow.coverPath ? targetRow.coverPath.split("/").pop() : null;
    assert.ok(coverName, "the kept song should still reference its cover");
    assert.deepEqual(
      coverEntries,
      [`covers/${coverName}`],
      `covers not scoped to the kept song: ${coverEntries}`,
    );

    // 3) Status of the run itself: scoped, one folder, cleanly finished.
    let s = null;
    for (let i = 0; i < 30; i++) {
      s = (await getJson(base, "/api/settings/export/status")).body;
      if (s && !s.active && s.scoped) break;
      await sleep(100);
    }
    assert.ok(s && !s.active && s.scoped, `status: ${JSON.stringify(s)}`);
    assert.equal(s.folders, 1);
    assert.equal(s.error, null);
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  await staticLayer();

  const stub = await startStubEngine();
  STUB_URL = stub.url;
  // Outside the destructuring pattern: if startServer() rejects (never ready /
  // exited early) the finally below must still close the stub's HTTP server —
  // the open handle otherwise kept the event loop alive and the suite HUNG
  // instead of exiting non-zero.
  let serverChild = null;
  try {
    const started = await startServer();
    serverChild = started.child;
    await liveLayer(started.base, stub);
  } finally {
    if (serverChild) serverChild.kill();
    stub.server.close();
  }

  console.log(`\nbug-hunt: ${passed.length} passed, ${failed.length} failed`);
  for (const f of failed) console.log("  FAIL:", f);
  if (failed.length === 0) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      console.log("bug-hunt OK");
    } catch (e) {
      console.log(`bug-hunt OK (temp cleanup deferred: ${e.code ?? e.message} at ${tmp})`);
    }
  } else {
    console.log(`artifacts kept at ${tmp}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("bug-hunt crashed:", e);
  process.exitCode = 1;
});
