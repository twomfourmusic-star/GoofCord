"use strict";

// Thin loader for the native winloopback addon.
// Tries the local build first, then a prebuilt copy shipped next to this file
// (used in packaged GoofCord where the .node lives under resources/).
const path = require("node:path");

const candidates = [
  path.join(__dirname, "build", "Release", "winloopback.node"),
  path.join(__dirname, "prebuilds", `${process.platform}-${process.arch}`, "winloopback.node"),
  path.join(__dirname, "winloopback.node"),
];

let native = null;
let lastError = null;
for (const p of candidates) {
  try {
    native = require(p);
    break;
  } catch (e) {
    lastError = e;
  }
}

if (!native) {
  throw new Error(
    `winloopback: could not load native addon. Tried:\n${candidates.join("\n")}\n${lastError}`,
  );
}

module.exports = native;
