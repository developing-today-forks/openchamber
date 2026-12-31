import { afterEach, mock, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import { checkDetachedDesktopUpdate } from './detached-update.mjs';

// The fork ships only stable releases, on its own GitHub page: upstream's mirrors
// and canary feed are never read (../updater-feed.mjs).
const FORK = 'https://github.com/developing-today/openchamber/releases/latest/download/';

afterEach(() => mock.restore());

const serve = (manifests) => {
  const requests = [];
  spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET', body: init?.body });
    const version = manifests[url];
    return version
      ? new Response(`version: ${version}\nfiles: []\nreleaseDate: '2026-12-18T20:17:09.683Z'\n`)
      : new Response('', { status: 404 });
  });
  return requests;
};

const linux = { platform: 'linux', architecture: 'x64' };

test('offers the desktop release without asking npm or reporting usage', async () => {
  const requests = serve({ [`${FORK}latest-linux.yml`]: '2.10.0' });
  assert.deepEqual(await checkDetachedDesktopUpdate({ ...linux, currentVersion: '2.9.1' }), {
    available: true,
    currentVersion: '2.9.1',
    version: '2.10.0',
    body: null,
    date: '2026-12-18T20:17:09.683Z',
    installBlocked: 'desktop-host',
  });
  assert.equal(requests.some(({ url }) => url.includes('npm') || url.includes('/update/check')), false);
  assert.equal(requests.every(({ method, body }) => method === 'GET' && body === undefined), true);
});

test('every saved channel and installed build reads the fork release', async () => {
  const requests = serve({ [`${FORK}latest-linux.yml`]: '2.10.0' });
  const offered = async (currentVersion, savedChannel) => (await checkDetachedDesktopUpdate({ ...linux, currentVersion, savedChannel })).version;
  assert.equal(await offered('2.9.0', 'canary'), '2.10.0');
  assert.equal(await offered('2.10.0', 'stable'), null);
  assert.equal(await offered('2.10.1-canary.20261219.64'), null);
  assert.equal(await offered('2.10.1-canary.20261219.64', 'stable'), '2.10.0');
  // Release notes are read separately; only the manifests decide what is offered.
  const manifests = requests.filter(({ url }) => url.endsWith('.yml'));
  assert.equal(manifests.length, 4);
  assert.equal(manifests.every(({ url }) => url === `${FORK}latest-linux.yml`), true);
});

test('reads the manifest of the installed platform and architecture', async () => {
  const requests = serve({});
  for (const [platform, architecture, manifest] of [
    ['linux', 'x64', 'latest-linux.yml'],
    ['linux', 'arm64', 'latest-linux-arm64.yml'],
    ['darwin', 'arm64', 'latest-mac.yml'],
    ['win32', 'x64', 'latest.yml'],
    ['win32', 'arm64', 'latest-arm64.yml'],
  ]) {
    requests.length = 0;
    await assert.rejects(checkDetachedDesktopUpdate({ platform, architecture, currentVersion: '2.9.1' }));
    assert.deepEqual(requests.map(({ url }) => url), [`${FORK}${manifest}`, `${FORK}${manifest}`]);
  }
});

test('retries once, and fails when the fork has no release', async () => {
  const requests = serve({});
  await assert.rejects(
    checkDetachedDesktopUpdate({ ...linux, currentVersion: '2.10.0', savedChannel: 'stable' }),
    /^Error: Unable to check for updates \(HTTP 404\)$/,
  );
  assert.equal(requests.length, 2);
});

test('a manifest without a version is a failed check', async () => {
  spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<html>Sign in</html>'));
  await assert.rejects(checkDetachedDesktopUpdate({ ...linux, currentVersion: '2.10.0' }), /no version/);
});
