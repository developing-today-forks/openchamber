// electron-builder config: re-exports the `build` config from package.json
// unchanged, except `mac.notarize`, which is enabled only when the
// notarization credentials (APPLE_ID + APPLE_TEAM_ID) are present in the
// environment. electron-builder discovers this file automatically for
// direct invocations (release.yml, build-macos-arm64-dmg.yml); the canary
// path in scripts/package.mjs passes an explicit --config and is unaffected.
//
// Why: APPLE_CERTIFICATE / APPLE_CERTIFICATE_PASSWORD are provisioned, but
// notarization cannot succeed until real APPLE_ID / APPLE_PASSWORD /
// APPLE_TEAM_ID secrets exist. With `notarize: true` unconditional in
// package.json, a credential-less macOS release run signs, then fails at
// notarization. Gating here lets such a run produce a signed, unnotarized
// build instead (release.yml's stapler check is gated to match).
// Refs: developing-today-forks/openchamber#3176.
const pkg = require('./package.json');

const build = { ...pkg.build };

const notarizeCredentialsPresent = Boolean(
  process.env.APPLE_ID && process.env.APPLE_TEAM_ID,
);

build.mac = { ...build.mac, notarize: notarizeCredentialsPresent };

module.exports = build;
