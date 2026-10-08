// Thin alias for the real after-pack hook.
//
// electron-builder resolves `afterPack` from the package that declares it
// (desktop/package.json → desktop/scripts/after-pack.cjs), so this file is not
// on any current invocation path — but it used to hold its own full copy, which
// meant two implementations that could silently drift apart (they already
// differed in how they computed the repo root). Re-export instead: one source
// of truth, no behaviour change if anything ever invokes it from the root.
"use strict";

module.exports = require("../desktop/scripts/after-pack.cjs");
