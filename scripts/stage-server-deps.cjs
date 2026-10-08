// Staged server deps so the spawned child can resolve them from its own
// directory (Node resolves node_modules upward from the file — the packaged
// app sits in resources/, not the repo — lesson 2). To keep the install clean,
// the full production dependency closure is installed into
// <server>/dist/node_modules via a dedicated lockfile.
//
// Used by the desktop package (electron-builder extraResources) — every
// dependency listed in server/package.json is staged (express,
// music-metadata, ...).
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const target = path.join(root, "server", "dist", "node_modules");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opera-stage-"));
const partial = path.join(tmpDir, "package.json");

// Version pins mirror the server workspace's real production deps.
const serverPkg = JSON.parse(fs.readFileSync(path.join(root, "server", "package.json"), "utf8"));
const deps = serverPkg.dependencies || {};
if (Object.keys(deps).length === 0) {
  console.error("[stage] server/package.json has no dependencies");
  process.exit(1);
}
fs.writeFileSync(partial, JSON.stringify({ name: "opera-server-deps", private: true, dependencies: deps }, null, 2));

// npm lives at a fixed install location; the shell PATH may not include it.
const npmExe = process.env.npm_config_nodejs_dir
  ? path.join(process.env.npm_config_nodejs_dir, "npm.cmd")
  : "npm.cmd";

try {
  execFileSync(npmExe, ["install", "--omit=dev", "--no-save", "--no-audit", "--no-fund"], {
    cwd: tmpDir,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
} catch (err) {
  console.error("[stage] npm install failed:", err.toString());
  process.exit(1);
}

fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join(tmpDir, "node_modules"), target, { recursive: true });
fs.rmSync(tmpDir, { recursive: true, force: true });

const count = fs.readdirSync(target).length;
console.log(`[stage] server deps staged into server/dist/node_modules (${count} top-level packages, full closure)`);
