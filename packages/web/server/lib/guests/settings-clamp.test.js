import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';

import { getGuestAuth, guestAuthPersistPath } from './auth-store.js';
import { registerGuestRoutes } from './routes.js';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

const fixture = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-guest-settings-'));
  roots.push(root);
  const packageRoot = path.join(root, 'package');
  await fs.mkdir(path.join(packageRoot, 'panel'), { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'panel', 'index.html'), '<html></html>');
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: 'settings-test',
    version: '1.0.0',
    openchamber: {
      apiVersion: 1,
      contributes: {
        panel: { id: 'settings-test', name: 'Settings Test', icon: 'apps', entry: 'panel/index.html' },
        integration: {
          name: 'Settings Test',
          description: 'Settings',
          token: { apiOrigin: 'https://api.example.com' },
          settings: [{ id: 'list-id', label: 'List ID' }],
        },
      },
    },
  }));
  const app = express();
  const operations = registerGuestRoutes(app, { openchamberDataDir: root, resolveGitBinaryForSpawn: () => 'git' });
  await request(app).post('/api/guests').send({ path: packageRoot }).expect(201);
  return { root, operations };
};

// UTF-8 round-trip oracle: TextEncoder replaces a lone surrogate with U+FFFD.
const utf8RoundTrip = (value) => new TextDecoder().decode(new TextEncoder().encode(value));

describe('guest settings clamp', () => {
  test('keeps a value whose 2,000th code unit falls inside a surrogate pair well formed', async () => {
    const { root, operations } = await fixture();
    const straddling = `${'a'.repeat(1999)}\u{1F600}x`;

    const result = await operations.saveSettings('settings-test', { 'list-id': straddling });

    expect(result.status).toBe(200);
    const stored = await getGuestAuth('settings-test', guestAuthPersistPath(root));
    expect(stored.settings['list-id']).toBe('a'.repeat(1999));
    expect(utf8RoundTrip(stored.settings['list-id'])).toBe(stored.settings['list-id']);
  });

  test('still cuts an ASCII value at exactly 2,000 characters', async () => {
    const { root, operations } = await fixture();

    const result = await operations.saveSettings('settings-test', { 'list-id': 'b'.repeat(2001) });

    expect(result.status).toBe(200);
    const stored = await getGuestAuth('settings-test', guestAuthPersistPath(root));
    expect(stored.settings['list-id']).toBe('b'.repeat(2000));
  });
});
