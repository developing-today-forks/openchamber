// electron-builder config for @openchamber/electron.
//
// Why this file exists: electron-builder prefers a config file over the
// "build" key in package.json when one is present, and the JSON in
// package.json cannot express conditionals. The build config itself still
// lives in package.json (single source of truth — the canary path in
// scripts/package.mjs reads it from there too); this file re-exports it
// with exactly one computed field:
//
//   mac.notarize is enabled only when the Apple notarization credentials
//   are present in the environment (APPLE_ID + APPLE_TEAM_ID — the env the
//   release workflows pass from secrets).
//
// Until Drew's real Apple Developer credentials are provisioned, macOS
// builds are signed with the provisioned certificate but not notarized,
// instead of failing at the notarization step. Tracker:
// developing-today-forks/openchamber#25; slice: #3176.
const pkg = require("./package.json");

const notarizationCredentialsPresent = Boolean(
  process.env.APPLE_ID && process.env.APPLE_TEAM_ID,
);

const config = { ...pkg.build };
config.mac = { ...config.mac, notarize: notarizationCredentialsPresent };

module.exports = config;
