// Assemble the download engine's self-contained runtime for the installer:
//
//   build/engine-runtime/python — the base CPython the venv was built against
//                                 (slimmed: no Doc/tcl/base Scripts/site-packages)
//   build/engine-runtime/venv   — the synced virtualenv; at first run
//                                 unstreamService copies it into the data dir
//                                 and rewrites pyvenv.cfg `home` to point here
//   build/engine-bin/           — ffmpeg.exe + node.exe (+ the vcruntime DLLs
//                                 node needs on a machine with no redist)
//
// The installed app therefore needs NO Python, uv, ffmpeg or node on the
// target machine, and no network on first use. This script ends with a
// relocation smoke test that mirrors the real first-run path exactly: copy
// the venv elsewhere, rewrite `home`, boot it against the real engine code
// and run ffmpeg/node from the bundled bin dir with a PATH that contains
// nothing but that dir and Windows itself. A green `npm run dist` therefore
// proves the bundle works on a bare machine.
//
// Run: npm run stage:engine   (npm run dist runs it automatically)
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const engineDir = path.join(root, "engine");
const venvDir = path.join(engineDir, ".venv");
const outRuntime = path.join(root, "build", "engine-runtime");
const outPython = path.join(outRuntime, "python");
const outVenv = path.join(outRuntime, "venv");
const outBin = path.join(root, "build", "engine-bin");

function fail(msg) {
  console.error(`[stage:engine] ${msg}`);
  process.exit(1);
}

function sizeOf(p) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  let total = 0;
  for (const name of fs.readdirSync(p)) total += sizeOf(path.join(p, name));
  return total;
}

/**
 * Copy a tree with three rules the stock cpSync does not give us:
 *  - `skip` holds relative paths ("Doc", "Lib/site-packages") that are left out
 *  - directory symlinks/junctions are NEVER followed (they are absolute on the
 *    build machine, and one loop in a user's site-packages would copy forever)
 *  - file symlinks are dereferenced into real files
 */
function copyTree(src, dest, skip = new Set(), prefix = "") {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (skip.has(rel)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      const target = fs.statSync(from); // follows; throws on broken links
      if (target.isFile()) fs.copyFileSync(from, to);
      continue; // directory links are skipped outright
    }
    if (entry.isDirectory()) copyTree(from, to, skip, rel);
    else fs.copyFileSync(from, to);
  }
}

/** Parse `home = …` out of pyvenv.cfg (the only key relocation must fix). */
function readVenvHome(venv) {
  const cfg = path.join(venv, "pyvenv.cfg");
  if (!fs.existsSync(cfg)) return null;
  const m = /^home\s*=\s*(.+)$/m.exec(fs.readFileSync(cfg, "utf8"));
  return m ? m[1].trim() : null;
}

/** Same rewrite unstreamService performs at first run on the target machine. */
function pointVenvAt(venv, pythonDir) {
  const cfg = path.join(venv, "pyvenv.cfg");
  let text = fs.readFileSync(cfg, "utf8");
  const line = `home = ${pythonDir}`;
  text = /^home\s*=.*$/m.test(text) ? text.replace(/^home\s*=.*$/m, line) : `${text}\n${line}\n`;
  fs.writeFileSync(cfg, text);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 180_000,
    windowsHide: true,
    ...opts,
  });
  return res;
}

function main() {
  // Verify that the dependencies being bundled match uv.lock even when
  // the developer already has a virtual environment.
  const check = run("uv", ["sync", "--check", "--locked", "--offline"], { cwd: engineDir });
  if (check.status !== 0) {
    const sync = run("uv", ["sync", "--locked"], { cwd: engineDir });
    if (sync.status !== 0) fail(`uv sync failed: ${(sync.stderr || "").trim().slice(-400)}`);
  }
  const home = readVenvHome(venvDir);
  if (!home || !fs.existsSync(path.join(home, "python.exe"))) {
    fail(`cannot locate the base interpreter from ${path.join(venvDir, "pyvenv.cfg")}`);
  }

  // ---- 2. assemble the runtime ----
  fs.rmSync(outRuntime, { recursive: true, force: true });
  fs.rmSync(outBin, { recursive: true, force: true });
  // Release stamp: the app compares it with the copy inside the data-dir venv
  // and reinstalls the bundle when they differ — an update refreshes the
  // runtime instead of silently keeping the previous release's environment.
  fs.mkdirSync(outRuntime, { recursive: true });
  fs.writeFileSync(
    path.join(outRuntime, "BUNDLE"),
    `${JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version}\n`,
  );
  console.log("[stage:engine] copying base Python (slimmed)…");
  copyTree(
    home,
    outPython,
    new Set(["Doc", "tcl", "Scripts", "optional-mcps", "Lib/site-packages"]),
  );
  console.log("[stage:engine] copying virtualenv…");
  copyTree(venvDir, outVenv);

  // ---- 3. binaries for the engine's PATH ----
  fs.mkdirSync(outBin, { recursive: true });
  const ffmpeg = require("ffmpeg-static");
  if (!ffmpeg || !fs.existsSync(ffmpeg)) fail("ffmpeg-static binary missing (npm install?)");
  fs.copyFileSync(ffmpeg, path.join(outBin, "ffmpeg.exe"));
  // The real node that runs this script — guaranteed present, matches yt-dlp's
  // expectation of a `node` executable, no extra dependency.
  fs.copyFileSync(process.execPath, path.join(outBin, "node.exe"));
  // CRT for node.exe on machines with no VC++ redistributable. They sit next
  // to python.exe already (python.org layout) and are redistributable.
  for (const dll of ["vcruntime140.dll", "vcruntime140_1.dll"]) {
    const from = path.join(home, dll);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(outBin, dll));
  }

  // ---- 4. relocation smoke test (mirrors first run on a bare machine) ----
  console.log("[stage:engine] smoke test: relocated venv + bare PATH…");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opera-runtime-"));
  try {
    copyTree(outVenv, path.join(tmp, "venv"));
    pointVenvAt(path.join(tmp, "venv"), outPython);

    const barePath = [outBin, path.join(process.env.SystemRoot || "C:\\Windows", "System32")].join(";");
    const pyExe = path.join(tmp, "venv", "Scripts", "python.exe");
    const py = run(
      pyExe,
      [
        "-c",
        "import sys; " +
          "from app.main import app; " +
          "import yt_dlp, mutagen, fastapi, uvicorn, certifi; " +
          "assert sys.prefix != sys.base_prefix, 'not running inside the venv'; " +
          "print('engine-import-ok', sys.version.split()[0])",
      ],
      {
        cwd: engineDir,
        env: {
          PATH: barePath,
          SystemRoot: process.env.SystemRoot,
          SYSTEMDRIVE: process.env.SYSTEMDRIVE,
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
          USERPROFILE: process.env.USERPROFILE,
          APPDATA: process.env.APPDATA,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
        },
      },
    );
    if (py.status !== 0) {
      fail(
        `relocated engine failed to import (exit ${py.status})\n` +
          `${(py.stderr || "").trim().slice(-800)}`,
      );
    }
    console.log(`[stage:engine]   ${(py.stdout || "").trim()}`);

    const ff = run(path.join(outBin, "ffmpeg.exe"), ["-version"], { env: { PATH: barePath } });
    if (ff.status !== 0) fail(`bundled ffmpeg failed: ${(ff.stderr || "").trim().slice(-300)}`);
    const enc = run(path.join(outBin, "ffmpeg.exe"), ["-hide_banner", "-encoders"], {
      env: { PATH: barePath },
    });
    if (!/libmp3lame/.test(enc.stdout || "")) fail("bundled ffmpeg has no libmp3lame encoder");

    const node = run(path.join(outBin, "node.exe"), ["-v"], { env: { PATH: barePath } });
    if (node.status !== 0) fail(`bundled node failed: ${(node.stderr || "").trim().slice(-300)}`);
    console.log(`[stage:engine]   ffmpeg ok · node ${(node.stdout || "").trim()}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---- 5. summary ----
  const mb = (p) => (sizeOf(p) / 1048576).toFixed(1);
  console.log(
    `[stage:engine] ready — python ${mb(outPython)} MB · venv ${mb(outVenv)} MB · bin ${mb(outBin)} MB`,
  );
}

main();
