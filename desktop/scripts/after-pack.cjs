// Runs after electron-builder packs the app: embeds the Opera Music icon and
// version metadata into the exe with rcedit (lessons 4 + 5: signAndEditExecutable
// is off, so this is done manually — rcedit needs no winCodeSign toolchain).
"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const APP_NAME = "Opera Music";
// Read from the package manifest instead of a literal — a hardcoded version
// here silently shipped stale FileVersion/ProductVersion on every bump.
const VERSION = require(path.join(__dirname, "..", "package.json")).version;

const root = path.resolve(__dirname, "..", "..");

function rceditBin() {
  return path.join(
    root,
    "node_modules",
    "rcedit",
    "bin",
    process.arch === "x64" ? "rcedit-x64.exe" : `rcedit-${process.arch}.exe`,
  );
}

exports.default = async function afterPack(context) {
  const { appOutDir } = context;
  const exe = path.join(appOutDir, `${APP_NAME}.exe`);
  const ico = path.join(root, "build", "icon.ico");
  if (!require("node:fs").existsSync(ico)) {
    console.warn("[after-pack] build/icon.ico missing — skipping icon embed");
    return;
  }
  execFileSync(
    rceditBin(),
    [
      exe,
      "--set-version-string", "ProductName", APP_NAME,
      "--set-version-string", "FileDescription", "Local-first music player and library manager",
      "--set-version-string", "CompanyName", "Opera Music",
      "--set-version-string", "LegalCopyright", "Opera Music",
      "--set-file-version", VERSION,
      "--set-product-version", VERSION,
      "--set-icon", ico,
    ],
    { stdio: "inherit" },
  );
  console.log(`[after-pack] embedded icon + metadata into ${exe}`);
};
