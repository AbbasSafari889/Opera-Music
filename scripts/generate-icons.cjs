// Generates build/icon.ico from Icon/Opera Music Icon.png using electron-builder's
// own pure-JS icons toolset (no winCodeSign / no symlinks — lesson 4).
"use strict";

const path = require("node:path");
const { runIconsTool } = require("app-builder-lib/out/toolsets/icons.js");

const root = path.resolve(__dirname, "..");
const input = path.join(root, "Icon", "Opera Music Icon.png");
const outDir = path.join(root, "build");

async function main() {
  await runIconsTool({ inputFile: input, outputFormat: "ico", outDir });
  console.log("[icons] wrote build/icon.ico");
}

main().catch((err) => {
  console.error("[icons] failed:", err);
  process.exit(1);
});
