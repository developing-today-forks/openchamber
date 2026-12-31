import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionDraftsStore, registerSessionDraftRoutes } from './routes.js';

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

const setup = (wrapFs = (real) => real) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-drafts-'));
  directories.push(dataDir);
  const onChanged = vi.fn();
  const { app, call } = createApp();
  registerSessionDraftRoutes(app, { fsPromises: wrapFs(fsPromises), path, openchamberDataDir: dataDir, onChanged, now: () => 1000 });
  return { dataDir, onChanged, call };
};

const png = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;

describe('session drafts', () => {
  it('imports draft ids and times under the same queue as route saves', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-drafts-'));
    directories.push(dataDir);
    const store = createSessionDraftsStore({ fsPromises, path, openchamberDataDir: dataDir, now: () => 1000 });
    const onChanged = vi.fn();
    const stop = store.subscribe(onChanged);
    const { app, call } = createApp();
    registerSessionDraftRoutes(app, { store });
    try {
      const saved = call('PUT', '/api/session-drafts/:id', {
        params: { id: 'draft-1' }, body: { directory: '/repo', text: 'Written through HTTP' },
      });
      await store.importItem('draft-1', async (current) => {
        expect(current).toMatchObject({ text: 'Written through HTTP' });
        return {
          type: 'draft', value: null,
          draft: { ...current, id: 'draft-1', text: 'Imported', createdAt: 12, updatedAt: 13 },
        };
      });
      await saved;
      const list = await call('GET', '/api/session-drafts');
      expect(list.body.drafts).toMatchObject([{ id: 'draft-1', text: 'Imported', createdAt: 12, updatedAt: 13 }]);
      expect(onChanged.mock.calls).toEqual([['user'], [undefined]]);
    } finally { stop(); }
  });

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

  it('keeps a note about a file too large to upload until the client that holds it removes it', async () => {
    const { call } = setup();
    const save = (body) => call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: { directory: '/repo', text: 'Watch [clip.mp4]', ...body } });
    const notes = async () => (await call('GET', '/api/session-drafts')).body.drafts[0].attachmentNotes;
    const note = { id: 'aclip', reason: 'too-large', filename: 'clip.mp4', size: 15_000_000 };
    expect((await save({ attachmentNotes: [note] })).body.draft).toMatchObject({ attachments: [], attachmentNotes: [note] });
    await save({ attachmentNotes: [note] });
    expect(await notes()).toEqual([note]);
    // A client without the file saves text and its own upload.
    await save({ text: 'Edited elsewhere', attachmentNotes: [{ ...note, id: 'aother', filename: 'map.bin' }] });
    expect(await notes()).toEqual([note, { ...note, id: 'aother', filename: 'map.bin' }]);
    await save({ removedAttachmentNotes: ['aclip', 'aother'] });
    expect(await notes()).toBeUndefined();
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

  // #3236: a failed save must not modify the last committed draft. The
  // oracle is the snapshot (metadata + attachment bytes + folder listing)
  // taken before the failed PUT.
  const dataUrlOf = (text) => `data:text/plain;base64,${Buffer.from(text).toString('base64')}`;
  const committedDraft = {
    directory: '/repo', text: 'before',
    attachments: [{ id: 'a1', filename: 'a.txt', mimeType: 'text/plain', size: 3, dataUrl: dataUrlOf('old') }],
  };
  const replacementDraft = {
    directory: '/repo', text: 'after',
    attachments: [
      { id: 'a1', filename: 'a.txt', mimeType: 'text/plain', size: 9, dataUrl: dataUrlOf('new-bytes') },
      { id: 'a2', filename: 'b.txt', mimeType: 'text/plain', size: 5, dataUrl: dataUrlOf('added') },
    ],
  };
  const expectCommittedUnchanged = async (call, dataDir, before) => {
    expect((await call('GET', '/api/session-drafts')).body).toEqual(before);
    const bytes = await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId: 'a1' } });
    expect(Buffer.from(bytes.body).toString()).toBe('old');
    // No staged/backup/new files survive the failed save.
    expect(fs.readdirSync(path.join(dataDir, 'session-drafts', 'd1'))).toEqual(['a1']);
  };

  it('restores committed attachment bytes when the metadata temp write fails', async () => {
    let failMetadataWrite = false;
    const { call, dataDir } = setup((real) => ({
      ...real,
      writeFile: async (file, ...rest) => {
        if (failMetadataWrite && String(file).includes('session-drafts.json.tmp-')) throw new Error('injected metadata write failure');
        return real.writeFile(file, ...rest);
      },
    }));
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: committedDraft });
    const before = (await call('GET', '/api/session-drafts')).body;
    failMetadataWrite = true;
    const failed = await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: replacementDraft });
    expect(failed.statusCode).toBe(500);
    failMetadataWrite = false;
    await expectCommittedUnchanged(call, dataDir, before);
  });

  it('restores committed attachment bytes when the metadata rename fails', async () => {
    let failMetadataRename = false;
    const { call, dataDir } = setup((real) => ({
      ...real,
      rename: async (from, to) => {
        if (failMetadataRename && String(from).includes('session-drafts.json.tmp-')) throw new Error('injected metadata rename failure');
        return real.rename(from, to);
      },
    }));
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: committedDraft });
    const before = (await call('GET', '/api/session-drafts')).body;
    failMetadataRename = true;
    const failed = await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: replacementDraft });
    expect(failed.statusCode).toBe(500);
    failMetadataRename = false;
    await expectCommittedUnchanged(call, dataDir, before);
  });

  it('never truncates committed bytes when a staged attachment write fails partway', async () => {
    let failStagedWrite = false;
    const { call, dataDir } = setup((real) => ({
      ...real,
      writeFile: async (file, data, ...rest) => {
        if (failStagedWrite && String(file).includes('a1.tmp-')) {
          await real.writeFile(file, Buffer.from(data).subarray(0, 2), ...rest);
          throw new Error('injected partial staged write');
        }
        return real.writeFile(file, data, ...rest);
      },
    }));
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: committedDraft });
    const before = (await call('GET', '/api/session-drafts')).body;
    failStagedWrite = true;
    const failed = await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: replacementDraft });
    expect(failed.statusCode).toBe(500);
    failStagedWrite = false;
    await expectCommittedUnchanged(call, dataDir, before);
  });

  it('round-trips a successful replacement and leaves no staged or backup files', async () => {
    const { call, dataDir } = setup();
    await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: committedDraft });
    const saved = await call('PUT', '/api/session-drafts/:id', { params: { id: 'd1' }, body: replacementDraft });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.draft.text).toBe('after');
    const bytes = await call('GET', '/api/session-drafts/:id/attachments/:attachmentId', { params: { id: 'd1', attachmentId: 'a1' } });
    expect(Buffer.from(bytes.body).toString()).toBe('new-bytes');
    expect(fs.readdirSync(path.join(dataDir, 'session-drafts', 'd1')).sort()).toEqual(['a1', 'a2']);
  });
});
