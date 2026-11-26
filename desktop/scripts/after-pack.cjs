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

// electron-builder's context.arch is the numeric Arch enum (ia32=0, x64=1,
// armv7l=2, arm64=3, universal=4) — comparing it to the string "x64" never
// matched and silently skipped the embed on every build.
const ARCH_NAME = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" };

function rceditBin(contextArch) {
  // rcedit 5.x ships only rcedit-x64.exe (plus a JS launcher); inventing
  // rcedit-arm64.exe threw ENOENT and failed the whole pack on non-x64
  // hosts. The TARGET binary decides: an x64 exe is edited with the x64
  // tool regardless of the host, and any other target arch skips the embed
  // with a loud warning instead of breaking the build.
  if (ARCH_NAME[contextArch] !== "x64") return null;
  return path.join(root, "node_modules", "rcedit", "bin", "rcedit-x64.exe");
}

exports.default = async function afterPack(context) {
  const { appOutDir, arch } = context;
  const exe = path.join(appOutDir, `${APP_NAME}.exe`);
  const ico = path.join(root, "build", "icon.ico");
  if (!require("node:fs").existsSync(ico)) {
    console.warn("[after-pack] build/icon.ico missing — skipping icon embed");
    return;
  }
  const bin = rceditBin(arch);
  if (!bin) {
    console.warn(
      `[after-pack] rcedit supports x64 targets only — skipping icon/metadata embed for ${ARCH_NAME[arch] ?? arch}`,
    );
    return;
  }
  execFileSync(
    bin,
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
