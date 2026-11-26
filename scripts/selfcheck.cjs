// Self-check: boots the real server against a throwaway data dir, generates
// WAV fixtures, and asserts the core API invariants end-to-end.
// Run: node scripts/selfcheck.cjs   (requires a prior `npm run build`)
"use strict";

const { spawn } = require("node:child_process");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opera-selfcheck-"));
const musicDir = path.join(tmp, "music");
const dataDir = path.join(tmp, "data");
fs.mkdirSync(path.join(musicDir, "sub"), { recursive: true });

const passed = [];
const failed = [];
function check(name, cond, detail) {
  if (cond) passed.push(name);
  else failed.push(name + (detail ? ` — ${detail}` : ""));
}
async function expect(name, fn) {
  try {
    await fn();
    passed.push(name);
  } catch (e) {
    failed.push(`${name} — ${e.message}`);
  }
}

/** Minimal 8-bit PCM WAV; freq/seed varies the content. */
function writeWav(file, seconds, freq, phase) {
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

/**
 * RIFF chunk: id(4) + size(4 LE) + payload + a pad byte when size is odd.
 * music-metadata reads the LIST/INFO subchunks as title/artist/album.
 */
function riffChunk(id, payload) {
  const pad = payload.length % 2;
  const h = Buffer.alloc(8);
  h.write(id, 0, "ascii");
  h.writeUInt32LE(payload.length, 4);
  return Buffer.concat([h, payload, Buffer.alloc(pad)]);
}

/** WAV carrying real ID3-style LIST/INFO tags, so a retag can be observed. */
function writeTaggedWav(file, seconds, freq, title, artist) {
  const sr = 8000;
  const n = Math.floor(sr * seconds);
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i++) data[i] = 128 + Math.round(100 * Math.sin((2 * Math.PI * freq * i) / sr));

  const zstr = (s) => Buffer.concat([Buffer.from(s, "utf8"), Buffer.from([0])]);
  const info = Buffer.concat([
    Buffer.from("INFO", "ascii"),
    riffChunk("INAM", zstr(title)),
    riffChunk("IART", zstr(artist)),
  ]);

  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // mono
  fmt.writeUInt32LE(sr, 4);
  fmt.writeUInt32LE(sr, 8);
  fmt.writeUInt16LE(1, 12);
  fmt.writeUInt16LE(8, 14);

  const body = Buffer.concat([
    riffChunk("fmt ", fmt),
    riffChunk("LIST", info),
    riffChunk("data", data),
  ]);
  // head already carries "RIFF" + size + "WAVE"; body must start at fmt/.
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(body.length, 4);
  head.write("WAVE", 8, "ascii");
  fs.writeFileSync(file, Buffer.concat([head, body]));
}

/**
 * Two WAVs with the SAME length whose first `split` bytes are byte-identical
 * and only differ afterwards. The old fingerprint hashed just the first 256 KB
 * plus the size, so it reported the second one as a duplicate and silently
 * dropped it from the library forever.
 */
function writeSplitWav(file, split, tailByte) {
  const header = 44;
  const total = header + 400 * 1024;
  const buf = Buffer.alloc(total, tailByte);
  // Valid RIFF header + a fixed-size fmt chunk…
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(total - 8, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(total - header, 40);
  // …then a shared prefix that reaches past HASH_SAMPLE (256 KB) in the old
  // code, and divergent bytes after it.
  const shared = Math.min(total - header, split);
  buf.fill(0x5a, header, header + shared);
  fs.writeFileSync(file, buf);
}

/**
 * Minimal MP3: ID3v2.3 with TIT2 + APIC, followed by silent MPEG-1 Layer III
 * frames. Lets the scanner's embedded-cover path be exercised end to end.
 */
function writeMp3WithCover(file, title, png, fill) {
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

writeWav(path.join(musicDir, "one.wav"), 0.5, 440, 0);
writeWav(path.join(musicDir, "two.wav"), 0.5, 660, 0);
writeWav(path.join(musicDir, "sub", "three.wav"), 0.5, 880, 0);
fs.copyFileSync(path.join(musicDir, "one.wav"), path.join(musicDir, "copy.wav")); // exact duplicate

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

// Pointed at startStubEngine()'s URL so the Downloads flow runs against a
// stub instead of Python/ffmpeg/the network. Empty = engine never contacted.
let STUB_URL = "";

function startServer(overrideDataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "server", "dist", "index.js")], {
      env: {
        ...process.env,
        OPA_SERVER_READY: "1",
        OPERA_PORT: "0",
        OPERA_HOST: "127.0.0.1",
        OPERA_DATA_DIR: overrideDataDir || dataDir,
        OPERA_WEB_DIR: path.join(root, "web", "dist"),
        OPERA_UNSTREAM_URL: STUB_URL,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      // Don't leak a half-booted server on timeout — the suite must be able
      // to exit after the failure.
      try {
        child.kill();
      } catch {
        /* already dead */
      }
      reject(new Error("server did not become ready"));
    }, 15000);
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

/**
 * A stub unstream engine: health/resolve/download/jobs/path over plain HTTP,
 * with fixture files already staged — so resolve → preview → finalize runs
 * end to end without Python, ffmpeg or the network. Three tracks:
 *   stubvid123 → staged file (the normal flow)
 *   stubvid124 → byte-identical copy (the already-in-library flow)
 *   stubvid125 → a file OUTSIDE the staging folder (the path-jail check)
 */
function startStubEngine() {
  const staging = path.join(dataDir, "unstream-jobs");
  fs.mkdirSync(staging, { recursive: true });
  const staged1 = path.join(staging, "stub song.wav");
  const staged2 = path.join(staging, "stub song copy.wav");
  const staged3 = path.join(staging, "stub song unique.wav");
  const stagedLong = path.join(staging, "stub song long.wav");
  writeWav(staged1, 0.5, 550, 0);
  fs.copyFileSync(staged1, staged2);
  writeWav(staged3, 0.5, 700, 0);
  writeWav(stagedLong, 0.5, 780, 0);
  const outside = path.join(musicDir, "one.wav");
  // A job's staging folder (what discard removes — must live INSIDE staging).
  const jobDir = path.join(staging, "jobstub");
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "junk.txt"), "staged");

  const byTrack = {
    stubvid123: staged1,
    stubvid124: staged2,
    stubvid125: outside,
    stubvid126: staged3,
    stubvid127: stagedLong,
  };
  const collection = {
    kind: "track",
    name: "Stub Song",
    owner: "Stub Channel",
    cover_url: null,
    tracks: [
      {
        id: "stubvid123",
        title: "Stub Song",
        artists: ["Stub Channel"],
        album: "",
        duration_ms: 9000,
        cover_url: null,
        source_url: "https://www.youtube.com/watch?v=stubvid123",
        preview_url: null,
      },
    ],
  };
  const jobState = (id) => ({
    id,
    name: "Stub",
    quality: "192",
    dir: jobDir,
    tracks: [
      {
        id: "stubvid123",
        status: "done",
        progress: 1,
        error: null,
        error_kind: null,
        ext: "wav",
        path: staged1,
      },
    ],
    done: 1,
    failed: 0,
    cancelled: 0,
    total: 1,
    finished: true,
  });

  // Last /api/download body — selfcheck asserts the resolve/find phase's
  // `sources` map really travels through Opera into the engine.
  let lastStartBody = null;

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      // Drain the request body before answering — undici keeps the socket
      // alive and an unread POST body would poison the next exchange.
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
            /* keep defaults */
          }
          // With find=true the engine also reports tracks it could not
          // locate; the stub synthesizes one so the flag's plumbing is tested.
          const tracks = body.find
            ? [
                ...collection.tracks,
                {
                  id: "stubvidmissing",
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
            /* leave previous body */
          }
          return send(200, { job_id: "stubjob000001" });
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
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, staged1, jobDir });
    });
  });
}

async function j(base, p, init) {
  const res = await fetch(base + p, init);
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, body, res };
}

/** Raw GET so a forged Host header can be sent (fetch is not guaranteed to). */
function statusWithHost(base, pathName, host) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + pathName);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        headers: { Host: host },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function main() {
  const stub = await startStubEngine();
  STUB_URL = stub.url;
  // Kept OUTSIDE the destructuring pattern on purpose: if startServer()
  // rejects (never ready / exited early), the `try` below must still run its
  // finally to close the stub HTTP server — otherwise the open handle kept
  // the event loop alive and the suite HUNG instead of exiting non-zero.
  let serverChild = null;
  try {
    const started = await startServer();
    serverChild = started.child;
    const base = started.base;
    // ---- health + SPA ----
    await expect("health endpoint", async () => {
      const r = await j(base, "/api/health");
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
    });

    await expect("responses carry the hardening headers (nosniff + CSP)", async () => {
      const r = await fetch(base + "/api/health");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.match(r.headers.get("content-security-policy") || "", /default-src 'self'/);
      assert.match(r.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    });
    await expect("SPA index served", async () => {
      const res = await fetch(base + "/");
      assert.equal(res.status, 200);
      assert.match(await res.text(), /<div id="root">/);
    });
    await expect("unknown /api route is JSON 404", async () => {
      const r = await j(base, "/api/nope");
      assert.equal(r.status, 404);
    });

    await expect("a forged Host header is refused (DNS-rebinding guard)", async () => {
      assert.equal(await statusWithHost(base, "/api/health", "evil.example"), 403);
      // The real loopback host still works.
      assert.equal(await statusWithHost(base, "/api/health", `127.0.0.1:${new URL(base).port}`), 200);
    });

    // ---- update safety: old database → backup → migrate → data intact ----
    await expect("an older library.db is backed up before migration and keeps its rows", async () => {
      const { DatabaseSync } = require("node:sqlite");
      const legacyDir = path.join(tmp, "legacy-data");
      fs.mkdirSync(legacyDir, { recursive: true });
      // A pre-1.5 shape: no artist_override / file_mtime / play_count yet.
      const legacy = new DatabaseSync(path.join(legacyDir, "library.db"));
      legacy.exec(`
        CREATE TABLE songs (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          file_path      TEXT NOT NULL UNIQUE,
          file_name      TEXT NOT NULL,
          folder_id      INTEGER,
          display_title  TEXT NOT NULL,
          title_override TEXT,
          artist         TEXT NOT NULL DEFAULT '',
          album          TEXT NOT NULL DEFAULT '',
          track          INTEGER,
          duration       REAL,
          mime           TEXT,
          size_bytes     INTEGER NOT NULL DEFAULT 0,
          favorite       INTEGER NOT NULL DEFAULT 0,
          app_folder_id  INTEGER,
          cover_path     TEXT,
          cover_modified INTEGER NOT NULL DEFAULT 0,
          sort_order     INTEGER NOT NULL DEFAULT 0,
          created_at     INTEGER NOT NULL,
          updated_at     INTEGER NOT NULL
        );
        INSERT INTO songs (file_path, file_name, display_title, artist, created_at, updated_at)
        VALUES ('/legacy/keep-me.wav', 'keep-me.wav', 'Keep Me', 'Legacy Artist', 1, 1);
      `);
      legacy.close();

      const second = await startServer(legacyDir);
      try {
        const r = await j(second.base, "/api/songs?count=1");
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.total, 1, "the pre-update song must survive the migration");
        assert.equal(r.body.songs[0].displayTitle, "Keep Me");
        assert.equal(r.body.songs[0].artist, "Legacy Artist");
        // The whole point: a rolling snapshot taken before migrate() ALTERed it.
        assert.ok(
          fs.existsSync(path.join(legacyDir, "library.db.bak")),
          "no pre-update backup was written",
        );
        // and the new columns were added alongside the old data
        const { DatabaseSync: Db } = require("node:sqlite");
        const upgraded = new DatabaseSync(path.join(legacyDir, "library.db"));
        const cols = upgraded.prepare("PRAGMA table_info(songs)").all().map((c) => c.name);
        upgraded.close();
        assert.ok(cols.includes("artist_override"), "artist_override missing after migrate");
        assert.ok(cols.includes("file_mtime"), "file_mtime missing after migrate");
      } finally {
        second.child.kill();
      }
    });

    // ---- scan: counts + dedup ----
    const scan1 = await expect("first scan imports 3 + skips 1 duplicate", async () => {
      const r = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: musicDir }),
      });
      assert.equal(r.status, 200, `status ${r.status}`);
      assert.equal(r.body.added, 3, JSON.stringify(r.body));
      assert.equal(r.body.duplicates, 1, JSON.stringify(r.body));
      assert.equal(r.body.failed, 0);
      assert.equal(r.body.totalSongs, 3);
    });

    await expect("rescan is idempotent (0 added)", async () => {
      const r = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: musicDir }),
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.added, 0, JSON.stringify(r.body));
      assert.equal(r.body.duplicates, 1);
      assert.equal(r.body.totalSongs, 3);
    });

    await expect("scan of bad path is 400", async () => {
      const r = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: path.join(tmp, "missing") }),
      });
      assert.equal(r.status, 400);
    });

    await expect("scanning a whole drive is refused with 400", async () => {
      // Registering a drive root as a source folder would make the next
      // backup walk (and archive) an entire disk.
      const r = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: path.parse(musicDir).root }),
      });
      assert.equal(r.status, 400, `got ${r.status} — drive root was not refused`);
    });

    await expect("scanning the user home folder is a 400, not a 500", async () => {
      const r = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: os.homedir() }),
      });
      assert.equal(r.status, 400, `got ${r.status}`);
      assert.match(r.body?.error || "", /home folder/);
    });

    await expect("the same folder spelled differently reuses one source row", async () => {
      const caseDir = path.join(tmp, "CaseFolder");
      fs.mkdirSync(caseDir, { recursive: true });
      writeWav(path.join(caseDir, "case.wav"), 0.4, 400, 0);
      const first = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: caseDir }),
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const alt = process.platform === "win32" ? caseDir.toUpperCase() : caseDir;
      const second = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: alt }),
      });
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const folders = (await j(base, "/api/scan/folders")).body.folders.filter(
        (f) => f.path.toLowerCase() === caseDir.toLowerCase(),
      );
      assert.equal(folders.length, 1, `duplicate source rows: ${JSON.stringify(folders)}`);
      // Cleanup: later sections assume the original three songs and sources.
      const caseSong = (await j(base, "/api/songs?search=case.wav&count=1")).body.songs[0];
      if (caseSong) await j(base, `/api/songs/${caseSong.id}`, { method: "DELETE" });
      if (folders[0]) await j(base, `/api/scan/folders/${folders[0].id}`, { method: "DELETE" });
    });

    // ---- songs listing: pagination / search / filters ----
    let songs = [];
    await expect("list all songs + count", async () => {
      const r = await j(base, "/api/songs?count=1");
      assert.equal(r.status, 200);
      assert.equal(r.body.total, 3);
      assert.equal(r.body.songs.length, 3);
      songs = r.body.songs;
    });
    await expect("pagination limit/offset consistent with total", async () => {
      const p1 = await j(base, "/api/songs?limit=2&offset=0&count=1");
      const p2 = await j(base, "/api/songs?limit=2&offset=2&count=1");
      assert.equal(p1.body.songs.length, 2);
      assert.equal(p2.body.songs.length, 1);
      assert.equal(p1.body.total, 3);
      assert.equal(p2.body.total, 3);
      const ids = [...p1.body.songs, ...p2.body.songs].map((s) => s.id);
      assert.equal(new Set(ids).size, 3, "pages overlap or skip rows");
    });
    await expect("search filters by title", async () => {
      const r = await j(base, "/api/songs?search=three&count=1");
      assert.equal(r.body.total, 1);
      assert.equal(r.body.songs[0].displayTitle, "three");
    });
    await expect("order=recent returns newest first", async () => {
      const r = await j(base, "/api/songs?order=recent");
      assert.equal(r.status, 200);
      const stamps = r.body.songs.map((s) => s.createdAt);
      assert.deepEqual(stamps, [...stamps].sort((a, b) => b - a), "createdAt not descending");
    });
    await expect("appFolderId=null filters unorganized", async () => {
      const r = await j(base, "/api/songs?appFolderId=null&count=1");
      assert.equal(r.body.total, 3);
    });
    await expect("bad limit falls back to finite page (no crash)", async () => {
      const r = await j(base, "/api/songs?limit=abc");
      assert.equal(r.status, 200);
      assert.ok(Array.isArray(r.body.songs));
    });

    // ---- validation ----
    await expect("id 0 rejected with 400", async () => {
      const r = await j(base, "/api/songs/0");
      assert.equal(r.status, 400);
    });
    await expect("non-numeric id rejected with 400", async () => {
      const r = await j(base, "/api/songs/abc");
      assert.equal(r.status, 400);
    });
    await expect("empty PATCH rejected with 400", async () => {
      const r = await j(base, `/api/songs/${songs[0].id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(r.status, 400);
    });
    await expect("malformed JSON body is 400 (not HTML 500)", async () => {
      const r = await fetch(base + "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{oops",
      });
      assert.equal(r.status, 400);
    });
    await expect("PATCH appFolderId=3.5 is 400, not 500", async () => {
      const r = await j(base, `/api/songs/${songs[0].id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appFolderId: 3.5 }),
      });
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    await expect("empty displayTitle is rejected with 400", async () => {
      const r = await j(base, `/api/songs/${songs[0].id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayTitle: "   " }),
      });
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    await expect("PATCH type-checks every provided field (400, not a silent no-op)", async () => {
      // Wrong types used to be coerced to undefined, the UPDATE became a
      // no-op, and the route still answered 200 — clients thought they saved.
      for (const body of [{ artist: 123 }, { album: true }, { favorite: "yes" }]) {
        const r = await j(base, `/api/songs/${songs[0].id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 400, `${JSON.stringify(body)} got ${r.status}`);
      }
    });

    await expect("favorites PUT requires a real boolean", async () => {
      const bad = await j(base, `/api/favorites/${songs[0].id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorite: "false" }),
      });
      assert.equal(bad.status, 400, `string "false" got ${bad.status}`);
      // …and a real boolean still works, ending back at 0 for later counts.
      const on = await j(base, `/api/favorites/${songs[0].id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorite: true }),
      });
      assert.equal(on.status, 200);
      assert.equal(on.body.song.favorite, 1);
      await j(base, `/api/favorites/${songs[0].id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ favorite: false }),
      });
    });

    // ---- favorites ----
    await expect("favorite toggle roundtrip", async () => {
      const id = songs[0].id;
      let r = await j(base, `/api/favorites/${id}/toggle`, { method: "POST" });
      assert.equal(r.body.song.favorite, 1);
      r = await j(base, "/api/songs?favoriteOnly=1&count=1");
      assert.equal(r.body.total, 1);
      r = await j(base, `/api/favorites/${id}/toggle`, { method: "POST" });
      assert.equal(r.body.song.favorite, 0);
    });

    // ---- covers: image + animated mp4, with Range ----
    const coverId = songs[0].id;
    await expect("image cover upload + fetch", async () => {
      const r = await j(base, `/api/covers/${coverId}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.coverVideo, false);
      const g = await fetch(base + `/api/covers/${coverId}`);
      assert.equal(g.status, 200);
      assert.equal(g.headers.get("content-type"), "image/png");
      assert.equal((await g.arrayBuffer()).byteLength, PNG_1PX.length);
    });
    await expect("mp4 cover marked video and served as video/mp4", async () => {
      const bytes = Buffer.concat([Buffer.from("ftypisom"), Buffer.alloc(64, 1)]);
      const r = await j(base, `/api/covers/${coverId}`, {
        method: "PUT",
        headers: { "Content-Type": "video/mp4" },
        body: bytes,
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.coverVideo, true);
      const g = await fetch(base + `/api/covers/${coverId}`, { headers: { Range: "bytes=0-3" } });
      assert.equal(g.status, 206);
      assert.equal(g.headers.get("content-type"), "video/mp4");
      assert.equal(g.headers.get("content-range"), `bytes 0-3/${bytes.length}`);
    });
    await expect("missing cover is 404 (placeholder signal)", async () => {
      const r = await j(base, `/api/covers/${songs[1].id}`);
      assert.equal(r.status, 404);
    });
    await expect("oversized cover rejected with 413", async () => {
      const big = Buffer.alloc(26 * 1024 * 1024, 7);
      const r = await j(base, `/api/covers/${songs[1].id}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: big,
      });
      assert.equal(r.status, 413);
    });

    // ---- audio streaming: full + range variants ----
    const audioId = songs[0].id;
    const audioUrl = base + `/api/audio/${audioId}`;
    const fullSize = fs.statSync(path.join(musicDir, "one.wav")).size;
    await expect("full audio 200 with Accept-Ranges", async () => {
      const r = await fetch(audioUrl);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("accept-ranges"), "bytes");
      assert.equal(Number(r.headers.get("content-length")), fullSize);
    });
    await expect("range bytes=0-99 -> 206 with exact slice", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=0-99" } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get("content-range"), `bytes 0-99/${fullSize}`);
      assert.equal(Number(r.headers.get("content-length")), 100);
    });
    await expect("suffix range bytes=-16 -> last 16 bytes", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=-16" } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get("content-range"), `bytes ${fullSize - 16}-${fullSize - 1}/${fullSize}`);
      assert.equal(Number(r.headers.get("content-length")), 16);
    });
    await expect("open-ended range bytes=10- -> to EOF", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=10-" } });
      assert.equal(r.status, 206);
      assert.equal(r.headers.get("content-range"), `bytes 10-${fullSize - 1}/${fullSize}`);
    });
    await expect("unsatisfiable range -> 416", async () => {
      const r = await fetch(audioUrl, { headers: { Range: `bytes=${fullSize + 5}-` } });
      assert.equal(r.status, 416);
    });
    await expect("inverted range bytes=50-10 -> 416", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=50-10" } });
      assert.equal(r.status, 416);
    });
    // RFC 7233 §3.1: a syntactically invalid Range header (or an unknown
    // unit) is IGNORED — the full representation ships with 200. The old
    // 416 answered a well-formed request with a misleading error.
    await expect("garbage range -> 200 (header ignored, full body)", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=abc" } });
      assert.equal(r.status, 200);
    });
    await expect("multi-range spec -> 200 (single-part 206 would lie)", async () => {
      const r = await fetch(audioUrl, { headers: { Range: "bytes=0-1,5-9" } });
      assert.equal(r.status, 200);
    });
    await expect("audio of unknown id -> 404", async () => {
      const r = await fetch(base + "/api/audio/99999");
      assert.equal(r.status, 404);
    });

    // ---- folders: tree / path / move / reorder / cascade ----
    let parent, child;
    await expect("create nested folders", async () => {
      let r = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Parent" }),
      });
      assert.equal(r.status, 201);
      parent = r.body.folder;
      r = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Child", parentId: parent.id }),
      });
      assert.equal(r.status, 201);
      child = r.body.folder;
    });
    await expect("folder create requires a name (400)", async () => {
      const r = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "   " }),
      });
      assert.equal(r.status, 400);
    });
    await expect("tree reports recursive song counts", async () => {
      for (const s of songs) {
        const r = await j(base, "/api/folders/move", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ songId: s.id, appFolderId: child.id }),
        });
        assert.equal(r.status, 200);
      }
      const r = await j(base, "/api/folders/tree");
      const p = r.body.tree.find((n) => n.id === parent.id);
      assert.ok(p, "parent missing from tree");
      assert.equal(p.totalSongCount, 3, `parent total ${p.totalSongCount}`);
      assert.equal(p.children.length, 1);
      assert.equal(p.children[0].totalSongCount, 3);
    });
    await expect("breadcrumb path is root..folder", async () => {
      const r = await j(base, `/api/folders/${child.id}/path`);
      assert.deepEqual(r.body.path.map((f) => f.name), ["Parent", "Child"]);
    });
    await expect("folder songs endpoint paginates with total", async () => {
      const r = await j(base, `/api/folders/${child.id}/songs?limit=2&offset=0`);
      assert.equal(r.body.total, 3);
      assert.equal(r.body.songs.length, 2);
    });
    await expect("move to missing folder is 404", async () => {
      const r = await j(base, "/api/folders/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ songId: songs[0].id, appFolderId: 424242 }),
      });
      assert.equal(r.status, 404);
    });

    await expect("rename of a missing folder is 404, not {ok:true}", async () => {
      const r = await j(base, "/api/folders/999999", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Ghost" }),
      });
      assert.equal(r.status, 404, `got ${r.status}`);
    });

    await expect("children/path/songs of a missing folder are 404", async () => {
      for (const p of [
        "/api/folders/999999/children",
        "/api/folders/999999/path",
        "/api/folders/999999/songs",
      ]) {
        const r = await j(base, p);
        assert.equal(r.status, 404, `${p} → ${r.status}`);
      }
    });

    await expect("folder collage samples come back batched", async () => {
      const r = await j(base, `/api/folders/collages?ids=${parent.id},${child.id}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      // All three songs were moved into child above; parent has no direct songs.
      assert.equal((r.body.collages[String(child.id)] ?? []).length, 3, JSON.stringify(r.body));
      assert.equal((r.body.collages[String(parent.id)] ?? []).length, 0);
      const bad = await j(base, "/api/folders/collages?ids=");
      assert.equal(bad.status, 400, `empty ids got ${bad.status}`);
    });
    await expect("manual reorder persists visible order", async () => {
      const page = await j(base, `/api/folders/${child.id}/songs?limit=10`);
      const ids = page.body.songs.map((s) => s.id).reverse();
      const r = await j(base, "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      assert.equal(r.status, 200);
      const after = await j(base, `/api/folders/${child.id}/songs?limit=10`);
      assert.deepEqual(after.body.songs.map((s) => s.id), ids);
    });
    await expect("reorder validates payload (400)", async () => {
      const r = await j(base, "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["x"] }),
      });
      assert.equal(r.status, 400);
    });

    await expect("reorder rejects more than 20,000 ids with 400 (not a SQL 500)", async () => {
      const ids = Array.from({ length: 20_001 }, (_, i) => i + 1);
      const r = await j(base, "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    await expect("reorder rejects unknown ids and cross-folder id lists", async () => {
      const unknown = await j(base, "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [999999] }),
      });
      assert.equal(unknown.status, 400, `unknown id got ${unknown.status}`);

      // Positions are per-folder: a list spanning two folders would interleave
      // both siblings' orders (the service-level scope check).
      const mk = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Reorder Scope" }),
      });
      assert.equal(mk.status, 201, JSON.stringify(mk.body));
      const scope = mk.body.folder;
      const moved = await j(base, "/api/folders/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ songId: songs[0].id, appFolderId: scope.id }),
      });
      assert.equal(moved.status, 200);
      const mixed = await j(base, "/api/songs/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [songs[0].id, songs[1].id] }), // scope vs child
      });
      assert.equal(mixed.status, 400, `cross-folder list got ${mixed.status}`);

      // Undo: later sections assume the songs are where the tree tests left them.
      await j(base, "/api/folders/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ songId: songs[0].id, appFolderId: child.id }),
      });
      await j(base, `/api/folders/${scope.id}`, { method: "DELETE" });
    });

    // folder cover + cascade cleanup
    const childCoverAbs = path.join(dataDir, "covers", `f-${child.id}.png`);
    await expect("folder cover upload + fetch", async () => {
      const r = await j(base, `/api/folders/${child.id}/cover`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(r.status, 200);
      const g = await fetch(base + `/api/folders/${child.id}/cover`);
      assert.equal(g.status, 200);
      assert.ok(fs.existsSync(childCoverAbs), "cover file missing on disk");
    });
    await expect("deleting parent cascades children AND removes their cover files", async () => {
      const r = await j(base, `/api/folders/${parent.id}`, { method: "DELETE" });
      assert.equal(r.status, 204);
      const tree = await j(base, "/api/folders/tree");
      assert.equal(tree.body.tree.length, 0, "tree should be empty");
      const unorganized = await j(base, "/api/songs?appFolderId=null&count=1");
      assert.equal(unorganized.body.total, 3, "songs must return to Unorganized");
      assert.ok(!fs.existsSync(childCoverAbs), `orphaned cover left at ${childCoverAbs}`);
    });

    // ---- manual folder ordering (↑/↓ on the cards) ----
    await expect("folder reorder persists a manual sibling order", async () => {
      const mk = async (name) => {
        const r = await j(base, "/api/folders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        return r.body.folder;
      };
      const one = await mk("Reorder One");
      const two = await mk("Reorder Two");
      const ids = () =>
        j(base, "/api/folders").then((r) => r.body.folders.map((f) => f.id));
      assert.deepEqual(await ids(), [one.id, two.id]);

      const flip = await j(base, "/api/folders/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [two.id, one.id] }),
      });
      assert.equal(flip.status, 200, JSON.stringify(flip.body));
      assert.deepEqual(await ids(), [two.id, one.id], "order did not flip");

      // cleanup: later sections assume an empty folder library again
      await j(base, `/api/folders/${one.id}`, { method: "DELETE" });
      await j(base, `/api/folders/${two.id}`, { method: "DELETE" });
      const bad = await j(base, "/api/folders/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["x"] }),
      });
      assert.equal(bad.status, 400, `junk ids got ${bad.status}`);

      // Service-level scope check: an all-integer list of ids that do not
      // exist must also be a 400, not a silent no-op position write.
      const unknown = await j(base, "/api/folders/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [999999] }),
      });
      assert.equal(unknown.status, 400, `unknown folder id got ${unknown.status}`);
    });

    // ---- settings: clamp + whitelist ----
    await expect("settings PATCH clamps volume and drops unknown keys", async () => {
      const r = await j(base, "/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ volume: 5, repeatMode: "one", hacker: true }),
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.settings.volume, 1);
      assert.equal(r.body.settings.repeatMode, "one");
      assert.ok(!("hacker" in r.body.settings), "unknown key leaked into settings");
    });
    await expect("settings rejects invalid repeatMode", async () => {
      const r = await j(base, "/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repeatMode: "banana" }),
      });
      assert.equal(r.status, 200);
      assert.notEqual(r.body.settings.repeatMode, "banana");
    });
    await expect("settings accepts shortcut overrides and drops junk", async () => {
      const r = await j(base, "/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shortcuts: { togglePlay: "K", bogus: "X", next: 5 } }),
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.settings.shortcuts.togglePlay, "K");
      assert.ok(!("bogus" in r.body.settings.shortcuts), "unknown action leaked");
      assert.ok(!("next" in r.body.settings.shortcuts), "non-string combo leaked");
    });

    // ---- delete song cleans cover file ----
    const doomed = songs[2];
    await expect("delete song removes row, cover file, and audio route", async () => {
      const up = await j(base, `/api/covers/${doomed.id}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(up.status, 200);
      const coverAbs = path.join(dataDir, "covers", `${doomed.id}.png`);
      assert.ok(fs.existsSync(coverAbs));
      const r = await j(base, `/api/songs/${doomed.id}`, { method: "DELETE" });
      assert.equal(r.status, 204);
      assert.ok(!fs.existsSync(coverAbs), "cover file orphaned after delete");
      assert.equal((await fetch(base + `/api/audio/${doomed.id}`)).status, 404);
      assert.equal((await fetch(base + `/api/covers/${doomed.id}`)).status, 404);
      assert.equal((await j(base, "/api/songs?count=1")).body.total, 2);
    });

    await expect("scan status shape", async () => {
      const r = await j(base, "/api/scan/status");
      assert.equal(typeof r.body.scanning, "boolean");
    });
    await expect("scan folders list + delete", async () => {
      const list = await j(base, "/api/scan/folders");
      assert.equal(list.body.folders.length, 1);
      const r = await j(base, `/api/scan/folders/${list.body.folders[0].id}`, { method: "DELETE" });
      assert.equal(r.status, 204);
      const after = await j(base, "/api/scan/folders");
      assert.equal(after.body.folders.length, 0);
      assert.equal((await j(base, "/api/songs?count=1")).body.total, 2, "songs survive source removal");
    });

    await expect("DELETE of a missing source folder is 404", async () => {
      const r = await j(base, "/api/scan/folders/999999", { method: "DELETE" });
      assert.equal(r.status, 404, `got ${r.status}`);
    });

    // ---- play history: record, de-dupe window, ordering ----
    const songsNow = (await j(base, "/api/songs")).body.songs;
    const playA = songsNow[0].id;
    const playB = songsNow[1].id;

    await expect("record play increments play_count once (30s de-dupe)", async () => {
      const first = await j(base, `/api/songs/${playA}/play`, { method: "POST" });
      assert.equal(first.status, 200);
      assert.equal(first.body.playCount, 1, JSON.stringify(first.body));
      assert.ok(first.body.lastPlayedAt > 0);
      // Rapid re-play inside the window must not inflate the count.
      const second = await j(base, `/api/songs/${playA}/play`, { method: "POST" });
      assert.equal(second.status, 200);
      assert.equal(second.body.playCount, 1, "re-play within 30s should not count again");
    });

    await expect("play of unknown id is 404", async () => {
      const r = await j(base, "/api/songs/999999/play", { method: "POST" });
      assert.equal(r.status, 404);
    });

    await expect("order=played returns only played songs, newest first", async () => {
      await j(base, `/api/songs/${playB}/play`, { method: "POST" });
      const r = await j(base, "/api/songs?order=played");
      assert.equal(r.status, 200);
      assert.equal(r.body.songs.length, 2, "both played now");
      assert.equal(r.body.songs[0].id, playB, "most recently played first");
      assert.ok(r.body.songs.every((s) => s.playCount > 0));
    });

    await expect("order=plays sorts by play_count desc", async () => {
      // playB already has 1; give playA a second counted play via direct clock trick:
      // not possible inside the window, so playB twice more won't count either —
      // assert stable properties instead: all played, counts ≥ 1.
      const r = await j(base, "/api/songs?order=plays");
      assert.equal(r.status, 200);
      assert.ok(r.body.songs.length >= 2);
      assert.ok(r.body.songs.every((s) => s.playCount >= 1));
      for (let i = 1; i < r.body.songs.length; i++) {
        assert.ok(r.body.songs[i - 1].playCount >= r.body.songs[i].playCount, "not sorted desc");
      }
    });

    await expect("never-played songs are excluded from history orders", async () => {
      // Both current songs were played above; add a fresh unplayed one.
      writeWav(path.join(musicDir, "fresh.wav"), 0.4, 550, 1);
      await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: musicDir }),
      });
      const r = await j(base, "/api/songs?order=played");
      assert.ok(
        r.body.songs.every((s) => s.lastPlayedAt > 0),
        "unplayed song leaked into history",
      );
      assert.ok(!r.body.songs.some((s) => s.fileName === "fresh.wav"));
    });

    // ---- by-ids: session restore rehydration ----
    await expect("by-ids returns songs in requested order, drops missing", async () => {
      const r = await j(base, "/api/songs/by-ids", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [playB, playA, 999999] }),
      });
      assert.equal(r.status, 200);
      assert.deepEqual(
        r.body.songs.map((s) => s.id),
        [playB, playA],
        "order preserved, missing id dropped",
      );
    });

    await expect("by-ids rejects junk payloads", async () => {
      for (const body of [{}, { ids: [] }, { ids: ["x"] }]) {
        const r = await j(base, "/api/songs/by-ids", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 400, JSON.stringify(body));
      }
    });

    // ---- scan/paths: drag & drop import (dirs + loose files + junk) ----
    await expect("import paths mixes a folder, a loose file and ignores junk", async () => {
      const dropDir = path.join(tmp, "dropped");
      fs.mkdirSync(dropDir, { recursive: true });
      writeWav(path.join(dropDir, "dropped-song.wav"), 0.4, 300, 2);
      const loose = path.join(tmp, "loose-song.wav");
      writeWav(loose, 0.4, 330, 3);
      const junk = path.join(tmp, "notes.txt");
      fs.writeFileSync(junk, "not audio");

      const before = (await j(base, "/api/songs?count=1")).body.total;
      const r = await j(base, "/api/scan/paths", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [dropDir, loose, junk] }),
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.added, 2, JSON.stringify(r.body));
      assert.equal(r.body.failed, 0, "junk file must be skipped, not failed");
      assert.equal(r.body.totalSongs, before + 2);
    });

    await expect("import paths counts missing paths as failed", async () => {
      const r = await j(base, "/api/scan/paths", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [path.join(tmp, "does-not-exist")] }),
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.failed, 1);
    });

    await expect("import paths rejects junk payloads", async () => {
      for (const body of [{}, { paths: [] }, { paths: [42] }]) {
        const r = await j(base, "/api/scan/paths", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 400, JSON.stringify(body));
      }
    });

    // =========================================================================
    // Regression suite — each of these fails against the original code.
    // =========================================================================
    const fixesDir = path.join(tmp, "fixes");
    const postScan = (dir) =>
      j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: dir }),
      });
    const findSong = (fileName) =>
      j(base, `/api/songs?search=${encodeURIComponent(fileName)}&count=1`).then(
        (r) => r.body.songs.find((s) => s.fileName === fileName) ?? null,
      );

    // --- 1. display_title is refreshed when the file's tags change -----------
    const tagPath = path.join(fixesDir, "tagged.wav");
    fs.mkdirSync(fixesDir, { recursive: true });
    writeTaggedWav(tagPath, 0.4, 440, "Original Title", "Original Artist");
    await expect("tagged file imports its title", async () => {
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = await findSong("tagged.wav");
      assert.ok(s, "tagged.wav not imported");
      assert.equal(s.displayTitle, "Original Title");
      assert.equal(s.artist, "Original Artist");
    });

    await expect("retitled file updates display_title on rescan", async () => {
      // Same path, longer title → different size → the cheap pass is bypassed
      // and the row is upserted again. artist already refreshed; display_title
      // was missing from ON CONFLICT and kept the old value.
      writeTaggedWav(tagPath, 0.4, 440, "Completely Different Tune", "Other Artist");
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = await findSong("tagged.wav");
      assert.ok(s, "tagged.wav vanished after rescan");
      assert.equal(s.artist, "Other Artist", "artist should refresh");
      assert.equal(s.displayTitle, "Completely Different Tune", "display_title stayed stale");
    });

    // --- 2. content identity uses the WHOLE file, not the first 256 KB -------
    await expect("same-length files differing after 256KB are both imported", async () => {
      const dupDir = path.join(fixesDir, "dups");
      fs.mkdirSync(dupDir, { recursive: true });
      writeSplitWav(path.join(dupDir, "shared-a.wav"), 300 * 1024, 0x00);
      writeSplitWav(path.join(dupDir, "shared-b.wav"), 300 * 1024, 0x7f);
      const r = await postScan(dupDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.added, 2, `added=${r.body.added} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.duplicates, 0, "distinct files reported as duplicates");
      assert.equal(await findSong("shared-b.wav") !== null, true, "second file was dropped");
    });

    // --- 3. embedded cover art is re-extracted when the file changes ---------
    const mp3Path = path.join(fixesDir, "cover.mp3");
    const pngA = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngB = Buffer.concat([pngA, Buffer.alloc(64, 7)]); // different length → size changes
    await expect("scanner-extracted cover is not marked user-set", async () => {
      writeMp3WithCover(mp3Path, "First Song", pngA, 0x11);
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = await findSong("cover.mp3");
      assert.ok(s, "cover.mp3 not imported");
      // The whole point: cover_modified must stay 0 for embedded art, or the
      // scanner can never refresh it again (and the flag stops meaning
      // "the user chose this").
      assert.equal(s.coverModified, 0, `coverModified=${s.coverModified} after extraction`);
      const g = await fetch(base + `/api/covers/${s.id}`);
      assert.equal(g.status, 200, "embedded cover was not extracted");
      assert.equal(Buffer.from(await g.arrayBuffer()).equals(pngA), true, "wrong cover bytes");
    });

    await expect("embedded cover refreshes when the file's art changes", async () => {
      writeMp3WithCover(mp3Path, "Second Song", pngB, 0x22);
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = await findSong("cover.mp3");
      assert.ok(s, "cover.mp3 vanished after rescan");
      assert.equal(s.coverModified, 0, "extraction flipped the user-set flag");
      const g = await fetch(base + `/api/covers/${s.id}`);
      assert.equal(g.status, 200);
      const bytes = Buffer.from(await g.arrayBuffer());
      assert.equal(bytes.length, pngB.length, `cover not refreshed (got ${bytes.length} bytes)`);
      assert.equal(bytes.equals(pngB), true, "stale embedded cover was kept");
    });

    // --- 4. a user-chosen cover survives a rescan ----------------------------
    await expect("user-set cover survives a rescan", async () => {
      const s = await findSong("tagged.wav");
      assert.ok(s, "tagged.wav missing");
      const up = await j(base, `/api/covers/${s.id}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(up.status, 200);
      // Change the file so the cheap pass can't skip it — the scanner must
      // still leave the human's choice alone.
      writeTaggedWav(tagPath, 0.45, 440, "Completely Different Tune", "Other Artist");
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const after = await findSong("tagged.wav");
      assert.equal(after.coverModified, 1, "user flag was cleared");
      const g = await fetch(base + `/api/covers/${s.id}`);
      assert.equal(g.status, 200);
      assert.equal((await g.arrayBuffer()).byteLength, PNG_1PX.length, "user cover was overwritten");
    });

    // --- 6b. a user-edited artist survives a rescan ------------------------
    await expect("user-edited artist survives a rescan", async () => {
      const s = await findSong("tagged.wav");
      assert.ok(s, "tagged.wav missing");
      const patch = await j(base, `/api/songs/${s.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artist: "Human Chose This" }),
      });
      assert.equal(patch.status, 200, JSON.stringify(patch.body));
      assert.equal(patch.body.song.artist, "Human Chose This");

      // Change the file on disk (different size → the cheap pass re-reads it):
      // the file's own artist must NOT win over the human's edit.
      writeTaggedWav(tagPath, 0.5, 440, "Completely Different Tune", "Tag Artist");
      const r = await postScan(fixesDir);
      assert.equal(r.status, 200);
      const after = await findSong("tagged.wav");
      assert.ok(after, "tagged.wav vanished after rescan");
      assert.equal(after.artist, "Human Chose This", "user artist edit was overwritten by the file");
      assert.equal(
        after.displayTitle,
        "Completely Different Tune",
        "unedited title still tracks the file's tag",
      );
    });

    // --- 6c. an in-place edit that keeps the file's size is still noticed ---
    await expect("same-size in-place tag edit refreshes on rescan", async () => {
      const p = path.join(fixesDir, "size-stable.wav");
      writeTaggedWav(p, 0.4, 440, "Same Byte Length", "Artist Alpha");
      const first = await postScan(fixesDir);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      let s = await findSong("size-stable.wav");
      assert.ok(s, "size-stable.wav not imported");
      assert.equal(s.artist, "Artist Alpha");

      // Same duration, same frequency, same-length strings → byte-identical
      // size. Only the mtime differs — which is exactly what the cheap
      // "unchanged" pass now compares, so this must be re-read.
      writeTaggedWav(p, 0.4, 440, "Same Byte Length", "Artist Bravo");
      const second = await postScan(fixesDir);
      assert.equal(second.status, 200, JSON.stringify(second.body));
      s = await findSong("size-stable.wav");
      assert.ok(s, "size-stable.wav vanished after rescan");
      assert.equal(s.artist, "Artist Bravo", "same-size in-place edit was treated as unchanged");
    });

    // --- 5/6. 404 instead of 204/200-with-empty-body for missing ids --------
    await expect("PATCH of a missing song is 404, not 200 {}", async () => {
      const r = await j(base, "/api/songs/999999", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artist: "x" }),
      });
      assert.equal(r.status, 404, `got ${r.status}`);
    });

    await expect("DELETE of a missing song is 404", async () => {
      const r = await j(base, "/api/songs/999999", { method: "DELETE" });
      assert.equal(r.status, 404, `got ${r.status}`);
    });

    await expect("DELETE of a missing folder is 404", async () => {
      const r = await j(base, "/api/folders/999999", { method: "DELETE" });
      assert.equal(r.status, 404, `got ${r.status}`);
    });

    // --- 7. folder creation validates parentId ------------------------------
    await expect("folder create rejects an invalid parentId with 4xx, not 500", async () => {
      let r = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Bad", parentId: "abc" }),
      });
      assert.equal(r.status, 400, `NaN parentId got ${r.status}`);
      r = await j(base, "/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Bad", parentId: 999999 }),
      });
      assert.equal(r.status, 404, `unknown parentId got ${r.status}`);
    });

    // --- 8. SQL LIKE wildcards in the search box are literal ----------------
    await expect("search treats % and _ as literal text", async () => {
      const pct = await j(base, `/api/songs?search=${encodeURIComponent("%")}&count=1`);
      assert.equal(pct.status, 200);
      assert.equal(pct.body.total, 0, `% matched ${pct.body.total} songs instead of none`);
      const und = await j(base, `/api/songs?search=${encodeURIComponent("_")}&count=1`);
      assert.equal(und.status, 200);
      assert.equal(und.body.total, 0, `_ matched ${und.body.total} songs instead of none`);
    });

    // --- 9. Downloads: engine proxy → preview → finalize --------------------
    const dlPost = (route, payload) =>
      j(base, route, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    await expect("download engine reports running (stub)", async () => {
      const r = await j(base, "/api/download/engine");
      assert.equal(r.status, 200);
      assert.equal(r.body.running, true);
    });

    await expect("resolve rejects a non-link", async () => {
      const r = await dlPost("/api/download/resolve", { url: "not a url" });
      assert.equal(r.status, 400);
    });

    await expect("resolve returns title and channel", async () => {
      const r = await dlPost("/api/download/resolve", {
        url: "https://www.youtube.com/watch?v=stubvid123",
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.owner, "Stub Channel");
      assert.equal(r.body.tracks[0].title, "Stub Song");
      // Without find=true there is no find phase and no missing tracks.
      assert.ok(!r.body.tracks.some((t) => t.find_error), "find ran without being asked");
    });

    await expect("resolve runs the find phase and flags missing tracks", async () => {
      const r = await dlPost("/api/download/resolve", {
        url: "https://www.youtube.com/watch?v=stubvid123",
        find: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const missing = r.body.tracks.find((t) => t.id === "stubvidmissing");
      assert.ok(missing, "find=true should surface the unfound track");
      assert.match(missing.find_error, /No results/);
      assert.equal(missing.source_url, null);
    });

    await expect("start forwards the pre-found sources to the engine", async () => {
      const r = await dlPost("/api/download/start", {
        url: "https://www.youtube.com/watch?v=stubvid123",
        trackIds: ["stubvid123"],
        sources: { stubvid123: "https://www.youtube.com/watch?v=stubvid123" },
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const st = await (await fetch(`${STUB_URL}/__stub/state`)).json();
      assert.equal(
        st.lastStartBody.sources.stubvid123,
        "https://www.youtube.com/watch?v=stubvid123",
        "Opera did not forward the sources map",
      );
    });

    await expect("start rejects a malformed sources map", async () => {
      const r = await dlPost("/api/download/start", {
        url: "https://www.youtube.com/watch?v=stubvid123",
        trackIds: ["stubvid123"],
        sources: ["not", "a", "map"],
      });
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    await expect("start accepts a 700-track playlist (cap is 2000, not 500)", async () => {
      const many = Array.from({ length: 715 }, (_, i) => `stubtrack${i}`);
      const r = await dlPost("/api/download/start", {
        url: "https://open.spotify.com/playlist/54ZA9LXFvvFujmOVWXpHga",
        trackIds: many,
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    });

    await expect("start rejects more than 2000 track ids", async () => {
      const tooMany = Array.from({ length: 2001 }, (_, i) => `stubtrack${i}`);
      const r = await dlPost("/api/download/start", {
        url: "https://open.spotify.com/playlist/54ZA9LXFvvFujmOVWXpHga",
        trackIds: tooMany,
      });
      assert.equal(r.status, 400, `got ${r.status}`);
    });

    await expect("start returns a job id", async () => {
      const r = await dlPost("/api/download/start", {
        url: "https://www.youtube.com/watch?v=stubvid123",
        trackIds: ["stubvid123"],
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.jobId, "stubjob000001");
    });

    await expect("start accepts a multi-track id list (albums/playlists)", async () => {
      const r = await dlPost("/api/download/start", {
        url: "https://open.spotify.com/album/123",
        trackIds: ["stubvid123", "stubvid124", "stubvid125"],
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.jobId, "stubjob000001");
    });

    await expect("start rejects an empty track id list", async () => {
      const r = await dlPost("/api/download/start", {
        url: "https://open.spotify.com/album/123",
        trackIds: [],
      });
      assert.equal(r.status, 400);
    });

    await expect("job poll reports the track done", async () => {
      const r = await j(base, "/api/download/job/stubjob000001");
      assert.equal(r.status, 200);
      assert.equal(r.body.finished, true);
      assert.equal(r.body.tracks[0].status, "done");
    });

    await expect("preview streams the staged file with Range", async () => {
      const res = await fetch(`${base}/api/download/preview/stubjob000001/stubvid123`, {
        headers: { Range: "bytes=0-99" },
      });
      assert.equal(res.status, 206);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.length, 100);
      assert.ok(buf.equals(fs.readFileSync(stub.staged1).subarray(0, 100)), "exact slice");
    });

    await expect("preview refuses a path outside the staging folder", async () => {
      const res = await fetch(`${base}/api/download/preview/eviljob000001/stubvid125`);
      assert.equal(res.status, 400);
    });

    await expect("finalize imports the song with edited metadata", async () => {
      const r = await dlPost("/api/download/finalize", {
        jobId: "stubjob000001",
        trackId: "stubvid123",
        title: "My Stub Title",
        artist: "My Stub Artist",
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.songId, "song id returned");

      const dest = path.join(dataDir, "downloads", "My Stub Artist - My Stub Title.wav");
      assert.ok(fs.existsSync(dest), "file moved into the downloads folder");

      const songs = await j(base, `/api/songs?search=${encodeURIComponent("My Stub Title")}`);
      const s = songs.body.songs.find((x) => x.id === r.body.songId);
      assert.ok(s, "song listed");
      assert.equal(s.displayTitle, "My Stub Title");
      assert.equal(s.artist, "My Stub Artist");

      const folders = await j(base, "/api/folders");
      const dl = folders.body.folders.find((f) => f.name === "Downloads");
      assert.ok(dl, "Downloads folder created");
      assert.equal(s.appFolderId, dl.id, "song filed under Downloads");
    });

    await expect("finalize of identical content reports a duplicate", async () => {
      const r = await dlPost("/api/download/finalize", {
        jobId: "stubjob000002",
        trackId: "stubvid124",
        title: "Copy Title",
        artist: "Copy Artist",
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.duplicate, true);
    });

    await expect("finalize of a staged-but-missing file is a 400", async () => {
      const r = await dlPost("/api/download/finalize", {
        jobId: "stubjob000001",
        trackId: "stubvid123",
        title: "Gone",
        artist: "Gone",
      });
      assert.equal(r.status, 400);
    });

    await expect("finalize caps an overlong filename and still saves the song", async () => {
      const r = await dlPost("/api/download/finalize", {
        jobId: "stubjob000001",
        trackId: "stubvid127",
        title: "T".repeat(300),
        artist: "A".repeat(300),
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.songId);
      const s = await j(base, `/api/songs/${r.body.songId}`);
      assert.equal(s.body.song.displayTitle.length, 300);
      const baseName = s.body.song.filePath.split(/[\\/]/).pop();
      assert.ok(baseName.length <= 135, `filename was ${baseName.length} chars`);
    });

    // --- 10. collection downloads: own folder, pause/resume, discard -------

    await expect("finalize honors an explicit folderId (albums/playlists)", async () => {
      const created = await j(base, "/api/folders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "My Album Folder" }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const folderId = created.body.folder.id;

      const r = await dlPost("/api/download/finalize", {
        jobId: "stubjob000003",
        trackId: "stubvid126",
        title: "Album Track",
        artist: "Album Artist",
        folderId,
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.folderId, folderId);

      const songs = await j(base, `/api/songs?search=${encodeURIComponent("Album Track")}`);
      const s = songs.body.songs.find((x) => x.id === r.body.songId);
      assert.ok(s, "song listed");
      assert.equal(s.appFolderId, folderId, "filed under the given folder, not Downloads");
    });

    await expect("retry re-queues a track in the same job (pause → resume)", async () => {
      const r = await dlPost("/api/download/job/stubjob000001/retry/stubvid123", {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.id, "stubjob000001");
    });

    await expect("discard cancels the job and wipes its staging folder", async () => {
      assert.ok(fs.existsSync(stub.jobDir), "job folder exists before discard");
      const r = await dlPost("/api/download/job/stubjob000001/discard", {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.ok, true);
      assert.ok(!fs.existsSync(stub.jobDir), "job folder removed");
      // staging root survives — only the job's own folder is deleted
      assert.ok(fs.existsSync(path.join(dataDir, "unstream-jobs")), "staging kept");
    });

    // =========================================================================
    // Backup & restore — one zip carries the whole library to another machine.
    // =========================================================================
    await expect("export streams a real backup zip", async () => {
      const res = await fetch(base + "/api/settings/export");
      assert.equal(res.status, 200, `export status ${res.status}`);
      assert.match(res.headers.get("content-type") || "", /zip/);
      assert.match(
        res.headers.get("content-disposition") || "",
        /attachment; filename="opera-music-backup-\d{4}-\d{2}-\d{2}\.zip"/,
      );
      const zip = Buffer.from(await res.arrayBuffer());
      assert.ok(zip.length > 200, `zip too small: ${zip.length}`);
      assert.equal(zip[0], 0x50, "missing PK magic (byte 0)");
      assert.equal(zip[1], 0x4b, "missing PK magic (byte 1)");
      global.__backupZip = zip; // reused by the round-trip test below
    });

    await expect("export status reports the finished backup (progress API)", async () => {
      // Poll briefly: the server marks the stream finished when the bytes are
      // flushed, which may land just after our arrayBuffer() resolves.
      let s = null;
      for (let i = 0; i < 25; i++) {
        s = (await j(base, "/api/settings/export/status")).body;
        if (s && !s.active && s.finishedAt) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(s, "no status body");
      assert.equal(s.active, false);
      assert.ok(s.finishedAt > 0, "finishedAt missing after an export");
      assert.ok(s.bytes > 0 && s.total > 0, `bytes=${s.bytes} total=${s.total}`);
      assert.equal(s.cancelled, false);
      assert.equal(s.scoped, false);
    });

    await expect("export validates the folders scope (400/404)", async () => {
      const junk = await j(base, "/api/settings/export?folders=abc");
      assert.equal(junk.status, 400, `junk got ${junk.status}`);
      const unknown = await j(base, "/api/settings/export?folders=999999");
      assert.equal(unknown.status, 404, `unknown got ${unknown.status}`);
    });

    await expect("export → break → restore brings the library back exactly", async () => {
      const zip = global.__backupZip;
      assert.ok(zip, "no zip from the export test");
      const before = await j(base, "/api/songs?count=1");
      assert.ok(before.body.total > 0, "nothing to break");

      // break it: delete one song
      const doomed = before.body.songs[0].id;
      const del = await j(base, `/api/songs/${doomed}`, { method: "DELETE" });
      assert.equal(del.status, 204);
      const broken = await j(base, "/api/songs?count=1");
      assert.equal(
        broken.body.total,
        before.body.total - 1,
        `delete did not take: before=${before.body.total} after=${broken.body.total} ` +
          `doomed=#${doomed} first="${before.body.songs?.[0]?.displayTitle}" ` +
          `ids=${(before.body.songs ?? []).map((s) => s.id).join(",")}`,
      );

      // restore
      const res = await fetch(base + "/api/settings/restore", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: zip,
      });
      const summary = await res.json();
      assert.equal(res.status, 200, JSON.stringify(summary));
      assert.equal(summary.songs, before.body.total, "summary count wrong");
      const after = await j(base, "/api/songs?count=1");
      assert.equal(after.body.total, before.body.total, "restore did not bring the songs back");
      // External source folders are ALWAYS relocated under the data dir (the
      // design), so remapped is legitimately non-zero whenever the suite has
      // scanned folders outside data/. What must hold on the same machine:
      // songs already living under the data dir keep their exact path.
      const inData = before.body.songs.find((s) => s.filePath.startsWith(dataDir));
      if (inData) {
        const still = after.body.songs.find((s) => s.id === inData.id);
        assert.ok(still, "a data-dir song was lost");
        assert.equal(still.filePath, inData.filePath, "data-dir path must be untouched");
      }
      assert.ok(summary.covers >= 0 && summary.downloads >= 0, JSON.stringify(summary));
      // a folder-level invariant that must survive the round trip
      const tree = await j(base, "/api/folders/tree");
      assert.ok(Array.isArray(tree.body.tree), "folder tree lost after restore");
      global.__backupZip = null;
    });

    await expect("restore rejects a non-backup upload", async () => {
      const res = await fetch(base + "/api/settings/restore", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: Buffer.from("this is not a zip at all"),
      });
      assert.equal(res.status, 400, `got ${res.status}`);
      // and the library is untouched
      const check = await j(base, "/api/songs?count=1");
      assert.ok(check.body.total > 0, "library damaged by a rejected restore");
    });

    await expect("backup carries an external scanned folder back inside the data dir", async () => {
      // 1. a music folder OUTSIDE the data dir (like Desktop\\NetMeli\\Mo)
      const extDir = path.join(tmp, "NetMeli-ext");
      fs.mkdirSync(extDir, { recursive: true });
      writeWav(path.join(extDir, "Outside Song.wav"), 0.4, 515, 0);
      // A sidecar belongs to the song and must travel with it in the backup.
      fs.writeFileSync(path.join(extDir, "Outside Song.lrc"), "[00:01.00] hello\n");
      const scan = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: extDir }),
      });
      assert.equal(scan.status, 200, JSON.stringify(scan.body));
      assert.equal(scan.body.added, 1, JSON.stringify(scan.body));

      const before = await j(base, "/api/songs?count=1");
      const row = before.body.songs.find((s) => s.fileName === "Outside Song.wav");
      assert.ok(row, "external song not imported");

      // 2. export — the zip must carry the external folder
      const exp = await fetch(base + "/api/settings/export");
      assert.equal(exp.status, 200);
      const zip = Buffer.from(await exp.arrayBuffer());
      assert.ok(zip.includes(Buffer.from("external/")), "zip has no external/ entries");

      // 3. "new machine": the original source folder is gone
      fs.rmSync(extDir, { recursive: true, force: true });

      // 4. restore
      const res = await fetch(base + "/api/settings/restore", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: zip,
      });
      const summary = await res.json();
      assert.equal(res.status, 200, JSON.stringify(summary));
      assert.equal(summary.external, 1, JSON.stringify(summary));

      // 5. the song now lives under <dataDir>/<folder-name>/
      const moved = path.join(dataDir, "NetMeli-ext", "Outside Song.wav");
      assert.ok(fs.existsSync(moved), `file not relocated: ${moved}`);
      const movedLrc = path.join(dataDir, "NetMeli-ext", "Outside Song.lrc");
      assert.ok(fs.existsSync(movedLrc), `lyrics sidecar not carried: ${movedLrc}`);
      const after = await j(base, "/api/songs?count=1");
      assert.equal(after.body.total, before.body.total, "song count changed across restore");
      const songs = await j(base, `/api/songs?search=${encodeURIComponent("Outside Song")}`);
      const movedRow = songs.body.songs.find((s) => s.fileName === "Outside Song.wav");
      assert.ok(movedRow, "relocated song not listed");
      assert.equal(movedRow.filePath, moved, `filePath not remapped: ${movedRow.filePath}`);

      // source folder now points at the relocated copy, and audio streams
      const sources = await j(base, "/api/scan/folders");
      const src = sources.body.folders.find((f) => f.name === "NetMeli-ext");
      assert.ok(src, "source folder not listed after restore");
      assert.equal(src.path, path.join(dataDir, "NetMeli-ext"), `source path: ${src.path}`);
      const audio = await fetch(base + `/api/audio/${movedRow.id}`);
      assert.equal(audio.status, 200, `audio from relocated path: ${audio.status}`);
    });

    await expect("a folder whose name only EXTENDS the data dir path is backed up as external", async () => {
      // Regression: isInside()/claim() matched on bare string prefixes, so
      // `<dataDir>-sib` was classified as INSIDE the data dir (its relative
      // path starts with ".."), the manifest filter dropped it, its audio
      // never reached the zip, and the remap then "claimed" its paths through
      // the data-dir mapping. On a fresh machine those songs were dead.
      const sib = `${dataDir}-sib`;
      fs.mkdirSync(sib, { recursive: true });
      writeWav(path.join(sib, "Sibling Song.wav"), 0.4, 620, 0);
      const scan = await j(base, "/api/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: sib }),
      });
      assert.equal(scan.status, 200, JSON.stringify(scan.body));
      assert.equal(scan.body.added, 1, JSON.stringify(scan.body));

      const exp = await fetch(base + "/api/settings/export");
      assert.equal(exp.status, 200, `export status ${exp.status}`);
      const zip = Buffer.from(await exp.arrayBuffer());

      // "New machine": the original folder is gone.
      fs.rmSync(sib, { recursive: true, force: true });

      const res = await fetch(base + "/api/settings/restore", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: zip,
      });
      const summary = await res.json();
      assert.equal(res.status, 200, JSON.stringify(summary));
      assert.ok(summary.external >= 1, `sibling not counted external: ${JSON.stringify(summary)}`);

      // The audio must have been carried and relocated under the data dir…
      const moved = path.join(dataDir, path.basename(sib), "Sibling Song.wav");
      assert.ok(fs.existsSync(moved), `sibling audio not relocated: ${moved}`);
      // …and the source folder must point at the relocated copy, not at the
      // deleted original (a bare-prefix claim left the old path behind).
      const sources = await j(base, "/api/scan/folders");
      const src = sources.body.folders.find((f) => f.name === path.basename(sib));
      assert.ok(src, "sibling source folder lost after restore");
      assert.equal(
        src.path,
        path.join(dataDir, path.basename(sib)),
        `source path not relocated: ${src.path}`,
      );
    });
  } finally {
    if (serverChild) serverChild.kill();
    stub.server.close();
  }

  console.log(`\nselfcheck: ${passed.length} passed, ${failed.length} failed`);
  for (const f of failed) console.log("  FAIL:", f);
  if (failed.length === 0) {
    // Windows can hold DB files for a moment after the child is killed —
    // retry instead of failing a green run on a cleanup EPERM.
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      console.log("selfcheck OK");
    } catch (e) {
      console.log(`selfcheck OK (temp cleanup deferred: ${e.code ?? e.message} at ${tmp})`);
    }
  } else {
    console.log(`artifacts kept at ${tmp}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("selfcheck crashed:", e);
  process.exitCode = 1;
});
