import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSessionDraftRoutes } from './routes.js';

const createApp = () => {
  const routes = new Map();
  const register = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers.at(-1));
  return {
    app: { get: register('GET'), put: register('PUT'), delete: register('DELETE') },
    call: async (method, routePath, { params = {}, body } = {}) => {
      let statusCode = 200;
      let payload = null;
      const headers = {};
      const res = {
        status(code) { statusCode = code; return this; },
        json(value) { payload = value; return this; },
        send(value) { payload = value; return this; },
        setHeader(name, value) { headers[name.toLowerCase()] = value; },
      };
      await routes.get(`${method} ${routePath}`)({ params, body }, res);
      return { statusCode, body: payload, headers };
    },
  };
};

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const setup = () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-drafts-'));
  directories.push(dataDir);
  const onChanged = vi.fn();
  const { app, call } = createApp();
  registerSessionDraftRoutes(app, { fsPromises, path, openchamberDataDir: dataDir, onChanged, now: () => 1000 });
  return { dataDir, onChanged, call };
};

const png = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;

const setupWith = (wrap) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-drafts-'));
  directories.push(dataDir);
  const picked = {
    readFile: fsPromises.readFile, mkdir: fsPromises.mkdir, writeFile: fsPromises.writeFile,
    rename: fsPromises.rename, unlink: fsPromises.unlink, readdir: fsPromises.readdir, rmdir: fsPromises.rmdir,
  };
  const { app, call } = createApp();
  registerSessionDraftRoutes(app, { fsPromises: wrap(picked), path, openchamberDataDir: dataDir, now: () => 1000 });
  return { dataDir, call };
};

const dataUrlOf = (text) => `data:text/plain;base64,${Buffer.from(text).toString('base64')}`;
const putDraft = (call, text, bytes) => call('PUT', '/api/session-drafts/:id', {
  params: { id: 'd1' },
  body: { directory: '/repo', text, attachments: [{ id: 'a1', filename: 'a.txt', mimeType: 'text/plain', size: bytes.length, dataUrl: dataUrlOf(bytes) }] },
});
const servedBytes = async (call) => Buffer.from((await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId: 'a1' } })).body).toString();

describe('session drafts', () => {
  it('round trips a folder target and the lead kind, and accepts older drafts without them', async () => {
    const { call } = setup();
    const saved = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'folder-draft' }, body: { directory: '/repo', text: 'hello', targetFolderId: 'folder-1', lead: true },
    });
    expect(saved.body.draft).toMatchObject({ targetFolderId: 'folder-1', lead: true });
    expect((await call('GET', '/api/session-drafts')).body.drafts[0]).toMatchObject({ targetFolderId: 'folder-1', lead: true });
    const old = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'old-draft' }, body: { directory: '/repo', text: 'old' },
    });
    expect(old.statusCode).toBe(200);
  });
  it('stores a draft with its attachment bytes and serves them back', async () => {
    const { call, onChanged, dataDir } = setup();
    const saved = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' },
      body: { directory: '/repo', projectId: 'p', text: 'Fix login', attachments: [{ id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 9, dataUrl: png }] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.draft).toMatchObject({ id: 'd1', text: 'Fix login', attachments: [{ id: 'a1', kind: 'data', size: 9 }] });
    expect(onChanged).toHaveBeenCalledTimes(1);

    const list = await call('GET', '/api/session-drafts');
    expect(list.body.drafts.map((draft) => draft.id)).toEqual(['d1']);

    const bytes = await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId: 'a1' } });
    expect(Buffer.from(bytes.body).toString()).toBe('png-bytes');

    // A later save that no longer lists the attachment removes its file.
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: { directory: '/repo', text: 'Fix login' } });
    expect(fs.existsSync(path.join(dataDir, 'session-drafts', 'd1', 'a1'))).toBe(false);
  });

  it('serves HTML/SVG attachments inert while image previews keep their type', async () => {
    const { call } = setup();
    const dataUrl = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`;
    await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' },
      body: {
        directory: '/repo', text: 'x',
        attachments: [
          { id: 'html', filename: 'page.html', mimeType: 'text/html', size: 13, dataUrl: dataUrl('text/html', '<script>1</script>') },
          { id: 'svg', filename: 'icon.svg', mimeType: 'image/svg+xml; charset=utf-8', size: 4, dataUrl: dataUrl('image/svg+xml', '<svg/>') },
          { id: 'png', filename: 'shot.png', mimeType: 'image/png', size: 9, dataUrl: png },
        ],
      },
    });
    for (const attachmentId of ['html', 'svg']) {
      const served = await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId } });
      expect(served.headers['content-type']).toBe('application/octet-stream');
      expect(served.headers['content-disposition']).toBe('attachment');
      expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(served.headers['x-content-type-options']).toBe('nosniff');
    }
    const image = await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId: 'png' } });
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['content-disposition']).toBe('inline');
    expect(image.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(image.body).toString()).toBe('png-bytes');
  });

  it('keeps an attachment the draft already holds when it travels by id only', async () => {
    const { call } = setup();
    const attachment = { id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 9 };
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: { directory: '/repo', text: 'x', attachments: [{ ...attachment, dataUrl: png }] } });
    const saved = await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: { directory: '/repo', text: 'xy', attachments: [attachment] } });
    expect(saved.body.draft.attachments).toEqual([{ ...attachment, kind: 'data' }]);
  });

  it('leaves no attachment bytes behind when the draft is too large', async () => {
    const { call, dataDir } = setup();
    const huge = `data:application/octet-stream;base64,${Buffer.alloc(26 * 1024 * 1024).toString('base64')}`;
    const rejected = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' },
      body: {
        directory: '/repo',
        text: 'x',
        attachments: [
          { id: 'a1', filename: 'small.txt', mimeType: 'text/plain', size: 3, dataUrl: 'data:text/plain;base64,c21h' },
          { id: 'a2', filename: 'huge.bin', mimeType: 'application/octet-stream', size: 26 * 1024 * 1024, dataUrl: huge },
        ],
      },
    });

    expect(rejected.statusCode).toBe(413);
    const folder = path.join(dataDir, 'session-drafts', 'd1');
    expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([]);
  }, 60_000);

  it('counts a kept attachment listed after a new one before writing anything', async () => {
    const { call, dataDir } = setup();
    const dataUrl = (size) => `data:application/octet-stream;base64,${Buffer.alloc(size).toString('base64')}`;
    const kept = { id: 'a1', filename: 'kept.bin', mimeType: 'application/octet-stream', size: 24 * 1024 * 1024 };
    const added = { id: 'a2', filename: 'added.bin', mimeType: 'application/octet-stream', size: 2 * 1024 * 1024 };
    await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' }, body: { directory: '/repo', text: 'before', attachments: [{ ...kept, dataUrl: dataUrl(kept.size) }] },
    });
    const before = await call('GET', '/api/session-drafts');
    const rejected = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' }, body: { directory: '/repo', text: 'after', attachments: [{ ...added, dataUrl: dataUrl(added.size) }, kept] },
    });

    expect(rejected.statusCode).toBe(413);
    expect((await call('GET', '/api/session-drafts')).body).toEqual(before.body);
    const folder = path.join(dataDir, 'session-drafts', 'd1');
    expect(fs.readdirSync(folder)).toEqual(['a1']);
    expect(fs.statSync(path.join(folder, 'a1')).size).toBe(kept.size);
  }, 60_000);

  it('still saves the text of a draft stored over the limit', async () => {
    const { call, dataDir } = setup();
    const kept = { id: 'a1', filename: 'kept.bin', mimeType: 'application/octet-stream', size: 26 * 1024 * 1024 };
    fs.writeFileSync(path.join(dataDir, 'session-drafts.json'), JSON.stringify({
      version: 1,
      drafts: [{ id: 'd1', directory: '/repo', projectId: null, text: 'before', mentions: [], attachments: [{ ...kept, kind: 'data' }], createdAt: 1, updatedAt: 1 }],
    }));
    const saved = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' }, body: { directory: '/repo', text: 'after', attachments: [kept] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.draft.text).toBe('after');
  });

  it('leaves no attachment bytes behind when a later attachment is invalid', async () => {
    const { call, dataDir } = setup();
    const rejected = await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' },
      body: {
        directory: '/repo',
        text: 'x',
        attachments: [
          { id: 'a1', filename: 'small.txt', mimeType: 'text/plain', size: 3, dataUrl: 'data:text/plain;base64,c21h' },
          { id: 'a2', filename: 'broken.txt', mimeType: 'text/plain', size: 3, dataUrl: 'data:text/plain,c21h' },
        ],
      },
    });

    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toEqual({ error: 'Attachment broken.txt is not a base64 data URL' });
    const folder = path.join(dataDir, 'session-drafts', 'd1');
    expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([]);
  });


  it('a failed replacement save leaves the committed metadata and attachment bytes unchanged (#3236)', async () => {
    const faults = {
      'metadata temp write': (picked) => ({ ...picked, writeFile: async (file, ...rest) => {
        if (String(file).includes('session-drafts.json.tmp-') && faultArmed) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return picked.writeFile(file, ...rest);
      } }),
      'metadata rename': (picked) => ({ ...picked, rename: async (from, to) => {
        if (String(to).endsWith('session-drafts.json') && faultArmed) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return picked.rename(from, to);
      } }),
      'partial attachment write': (picked) => ({ ...picked, writeFile: async (file, data, ...rest) => {
        if (String(file).includes('a1.tmp-') && faultArmed) {
          fs.writeFileSync(file, Buffer.from(data).subarray(0, 3));
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        }
        return picked.writeFile(file, data, ...rest);
      } }),
    };
    let faultArmed = false;
    for (const wrap of Object.values(faults)) {
      faultArmed = false;
      const { call, dataDir } = setupWith(wrap);
      expect((await putDraft(call, 'old text', 'old-bytes')).statusCode).toBe(200);
      const before = (await call('GET', '/api/session-drafts')).body;
      faultArmed = true;
      expect((await putDraft(call, 'new text', 'new-bytes-longer')).statusCode).toBe(500);
      faultArmed = false;
      // Oracle: the snapshot before the failed PUT, byte for byte.
      expect((await call('GET', '/api/session-drafts')).body).toEqual(before);
      expect(await servedBytes(call)).toBe('old-bytes');
      expect(fs.readdirSync(path.join(dataDir, 'session-drafts', 'd1'))).toEqual(['a1']);
      // And a successful replacement still round-trips afterwards.
      expect((await putDraft(call, 'new text', 'new-bytes-longer')).statusCode).toBe(200);
      expect(await servedBytes(call)).toBe('new-bytes-longer');
      expect(fs.readdirSync(path.join(dataDir, 'session-drafts', 'd1'))).toEqual(['a1']);
    }
  });

  it('discards a draft with its files', async () => {
    const { call, dataDir } = setup();
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: { directory: '/repo', text: 'x', attachments: [{ id: 'a1', filename: 'f', mimeType: 'image/png', size: 9, dataUrl: png }] } });
    expect((await call('DELETE', '/api/session-drafts/:id', { params: { id: 'd1' } })).body).toEqual({ deleted: true });
    expect((await call('GET', '/api/session-drafts')).body.drafts).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'session-drafts', 'd1'))).toBe(false);
  });

  it('refuses ids that could leave the drafts folder and never reads a broken store as empty', async () => {
    const { call, dataDir } = setup();
    fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}');
    for (const badId of ['../x', '..', '.', '-x']) {
      expect((await call('PUT', '/api/session-drafts/:id', { params: { id: badId }, body: { directory: '/repo', text: 'x' } })).statusCode).toBe(400);
      expect((await call('DELETE', '/api/session-drafts/:id', { params: { id: badId } })).statusCode).toBe(400);
    }
    expect((await call('PUT', '/api/session-drafts/:id', {
      params: { id: 'd1' },
      body: { directory: '/repo', text: 'x', attachments: [{ id: '..', filename: 'f', mimeType: 'text/plain', size: 1, dataUrl: png }] },
    })).statusCode).toBe(400);
    // The data folder itself is untouched.
    expect(fs.existsSync(path.join(dataDir, 'settings.json'))).toBe(true);
    fs.writeFileSync(path.join(dataDir, 'session-drafts.json'), '{"broken"');
    expect((await call('GET', '/api/session-drafts')).statusCode).toBe(500);
  });
});
