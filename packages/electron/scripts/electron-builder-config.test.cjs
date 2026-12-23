const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const configPath = path.resolve(__dirname, '../electron-builder.config.cjs');

const resolveNotarize = (credentials) => {
  const env = { ...process.env };
  delete env.APPLE_ID;
  delete env.APPLE_APP_SPECIFIC_PASSWORD;
  delete env.APPLE_TEAM_ID;
  Object.assign(env, credentials);
  const result = spawnSync(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(configPath)}).mac.notarize))`], {
    encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

test('macOS notarization requires both Apple account credentials', () => {
  assert.equal(resolveNotarize({}), 'false');
  assert.equal(resolveNotarize({ APPLE_ID: 'developer@example.test' }), 'false');
  assert.equal(resolveNotarize({ APPLE_ID: 'developer@example.test', APPLE_TEAM_ID: 'TEAM123' }), 'false');
  assert.equal(resolveNotarize({ APPLE_TEAM_ID: 'TEAM123' }), 'false');
  assert.equal(resolveNotarize({
    APPLE_ID: 'developer@example.test',
    APPLE_APP_SPECIFIC_PASSWORD: 'test-password',
    APPLE_TEAM_ID: 'TEAM123',
  }), 'true');
});
