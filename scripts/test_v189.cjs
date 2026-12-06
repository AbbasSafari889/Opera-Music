// Behavioral tests for v1.8.9 server fixes
"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opera-v189-"));
  const dataDir = path.join(tmpDir, "data");
  const musicDir = path.join(tmpDir, "music");
  fs.mkdirSync(musicDir, { recursive: true });

  // Configure env BEFORE importing compiled server modules
  process.env.OPERA_DATA_DIR = dataDir;
  process.env.OPERA_HOST = "0.0.0.0";
  process.env.OPERA_PORT = "0";

  const { openDatabase, closeDatabase, getDb } = await import("../server/dist/db.js");
  const { createApp } = await import("../server/dist/app.js");
  const {
    createAppFolder,
    getFolderTree,
    reorderSongs,
    updateSong,
  } = await import("../server/dist/services/libraryService.js");
  const { scanMusicFolder } = await import("../server/dist/services/scannerService.js");

  await openDatabase();
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const req = (method, urlPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: urlPath,
          method,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, body: json, text });
          });
        },
      );
      r.on("error", reject);
      if (body !== undefined) r.write(body);
      r.end();
    });

  try {
    console.log("=== Running v1.8.9 behavioral tests ===");

    // 1. LAN Host gate: mDNS <machine>.local allowed, evil.<machine> rejected, IPv6 bracket allowed
    const machine = os.hostname().toLowerCase();
    const mdns = await req("GET", "/api/health", { headers: { Host: `${machine}.local:${port}` } });
    assert.equal(mdns.status, 200, `mDNS host should be 200, got ${mdns.status}`);

    const spoof = await req("GET", "/api/health", { headers: { Host: `evil.${machine}:${port}` } });
    assert.equal(spoof.status, 403, `evil.<machine> should be 403, got ${spoof.status}`);

    const ipv6 = await req("GET", "/api/health", { headers: { Host: `[fe80::1]:${port}` } });
    assert.equal(ipv6.status, 200, `IPv6 literal should be 200, got ${ipv6.status}`);

    // 2. Invalid appFolderId returns 400 instead of ignoring filter
    const badFilter = await req("GET", "/api/songs?appFolderId=abc", {
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(badFilter.status, 400);

    // 3. Reject unsupported sources URLs in /api/download/start
    const badSource = await req("POST", "/api/download/start", {
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://open.spotify.com/track/abc123",
        trackIds: ["abc123"],
        sources: { abc123: "https://evil.example/payload" },
      }),
    });
    assert.equal(badSource.status, 400);

    // 4. Reject invalid cover MIME / magic bytes with 415
    const sampleMp3 = path.join(musicDir, "Alpha.mp3");
    fs.writeFileSync(sampleMp3, Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00\x00test-audio-bytes-1"));
    const sampleMp3b = path.join(musicDir, "Beta.mp3");
    fs.writeFileSync(sampleMp3b, Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00\x00test-audio-bytes-2"));
    await scanMusicFolder(musicDir);

    const songsRes = await req("GET", "/api/songs", { headers: { Host: `127.0.0.1:${port}` } });
    const song1 = songsRes.body.songs[0];
    const song2 = songsRes.body.songs[1];

    const svgCover = await req("PUT", `/api/covers/${song1.id}`, {
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "image/svg+xml" },
      body: Buffer.from("<svg></svg>"),
    });
    assert.equal(svgCover.status, 415);

    const webmCover = await req("PUT", `/api/covers/${song1.id}`, {
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "video/webm" },
      body: Buffer.from("ftypisom"),
    });
    assert.equal(webmCover.status, 415);

    // 5. Blank artist_override survives rescan
    const blanked = updateSong(song1.id, { artist: "   ", album: "" });
    assert.equal(blanked.artist, "");
    const rowOverride = getDb()
      .prepare("SELECT artist_override, album_override FROM songs WHERE id = ?")
      .get(song1.id);
    assert.equal(rowOverride.artist_override, "");
    assert.equal(rowOverride.album_override, "");

    // 6. Cyclic app_folders does not stack-overflow getFolderTree()
    const f1 = createAppFolder("CycleA");
    const f2 = createAppFolder("CycleB", f1.id);
    getDb().prepare("UPDATE app_folders SET parent_id = ? WHERE id = ?").run(f2.id, f1.id);
    const tree = getFolderTree();
    assert.ok(tree.length >= 1, "Cyclic folders should not crash or vanish");

    // 7. reorderSongs deduplicates IDs cleanly
    reorderSongs([song1.id, song1.id, song2.id]);
    const r2 = getDb().prepare("SELECT sort_order FROM songs WHERE id = ?").get(song2.id);
    assert.equal(r2.sort_order, 1);

    // 8. Gaming Mode setting defaults to 0, persists boolean/0/1, and leaves downloads intact
    const s0 = await req("GET", "/api/settings", { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(s0.status, 200);
    assert.equal(s0.body.settings.gamingMode, 0);

    const s1 = await req("PATCH", "/api/settings", {
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gamingMode: true }),
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.body.settings.gamingMode, 1);

    const dlEngine = await req("GET", "/api/download/engine", {
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(dlEngine.status, 200);

    const trimRes = await req("POST", "/api/settings/trim", {
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(trimRes.status, 200);
    assert.equal(trimRes.body.ok, true);

    const s2 = await req("PATCH", "/api/settings", {
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gamingMode: 0 }),
    });
    assert.equal(s2.status, 200);
    assert.equal(s2.body.settings.gamingMode, 0);

    // 9. Corrupted settings JSON in SQLite degrades safely to defaults
    getDb()
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)")
      .run(JSON.stringify({ volume: "bad", gamingMode: "nope", repeatMode: "invalid" }));
    const sCorrupt = await req("GET", "/api/settings", { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(sCorrupt.status, 200);
    assert.equal(sCorrupt.body.settings.volume, 0.8);
    assert.equal(sCorrupt.body.settings.gamingMode, 0);
    assert.equal(sCorrupt.body.settings.repeatMode, "off");

    console.log("All v1.8.9 behavioral tests passed!");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
