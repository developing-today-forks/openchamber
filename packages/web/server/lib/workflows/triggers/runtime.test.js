import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSavedWorkflows } from '../saved.js';
import { createWorkflowTriggers } from './runtime.js';
import { createTriggerStore, triggerKeyOf } from './store.js';

const CRON = "export const meta = { name: 'nightly', description: 'Nightly check', triggers: [{ cron: '0 9 * * *', timezone: 'UTC' }] }\nreturn args.trigger.kind\n";
const EVENT = "export const meta = { name: 'on-merge', description: 'After a merge', triggers: [{ event: 'github/pr-merged', args: { repo: 'o/r' } }] }\nreturn args.trigger\n";

const folders = [];

const enable = async (triggers, directory, name) => {
  const listed = (await triggers.describe(directory)).find((workflow) => workflow.name === name);
  return triggers.setEnabled({ directory, name, enabled: true, fingerprint: listed.fingerprint });
};

const setup = async ({ dataDir, project, openRuns = async () => 0, isEnabled = async () => true } = {}) => {
  const counter = { open: null };
  const data = dataDir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'wf-triggers-data-'));
  const directory = project ?? await fs.mkdtemp(path.join(os.tmpdir(), 'wf-triggers-project-'));
  folders.push(data, directory);
  const started = [];
  const waits = new Map();
  const events = {
    has: async (owner) => waits.has(owner),
    start: async (owner, input) => { waits.set(owner, input); },
    stop: async (owner) => { waits.delete(owner); },
  };
  const state = { failSavedReads: 0 };
  const realSaved = createSavedWorkflows({ fsPromises: fs, path });
  const saved = {
    ...realSaved,
    read: async (...args) => {
      if (state.failSavedReads > 0) {
        state.failSavedReads -= 1;
        throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      }
      return realSaved.read(...args);
    },
  };
  const triggers = createWorkflowTriggers({
    store: createTriggerStore({ fsPromises: fs, path, dataDir: data }),
    saved,
    startRun: async (input) => {
      started.push(input);
      return { runId: `wf_run${started.length}aaaaaaaa` };
    },
    openRuns: async (key) => counter.open ?? openRuns(key),
    isEnabled,
    events,
  });
  const write = async (name, text) => {
    await fs.mkdir(path.join(directory, '.openchamber', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(directory, '.openchamber', 'workflows', `${name}.js`), text);
  };
  await triggers.start();
  await triggers.drainAll();
  return { triggers, started, waits, write, directory, dataDir: data, counter, state };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-12-03T08:59:00Z'));
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })));
});

describe('workflow triggers', () => {
  it('does not start a saved workflow until this machine turned its triggers on', async () => {
    const { triggers, started, write, directory } = await setup();
    await write('nightly', CRON);
    expect(await triggers.describe(directory)).toMatchObject([{ name: 'nightly', approval: 'off', triggers: [{ cron: '0 9 * * *', nextFireAt: null }] }]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(started).toEqual([]);
  });

  it('starts the run on its schedule with the scheduled time as args, ', async () => {
    const { triggers, started, write, directory } = await setup();
    await write('nightly', CRON);
    await enable(triggers, directory, 'nightly');
    expect((await triggers.describe(directory))[0]).toMatchObject({ approval: 'on', triggers: [{ nextFireAt: Date.parse('2026-12-03T09:00:00Z') }] });

    await vi.advanceTimersByTimeAsync(60_000);
    await triggers.flush();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      directory,
      args: { trigger: { kind: 'cron', cron: '0 9 * * *', timezone: 'UTC', scheduledFor: '2026-12-03T09:00:00.000Z' } },
      trigger: { index: 0, kind: 'cron' },
    });
    expect((await triggers.describe(directory))[0].lastFire).toMatchObject({ outcome: 'started', runId: 'wf_run1aaaaaaaa' });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await triggers.flush();
    expect(started).toHaveLength(2);
  });

  it('refuses to approve a file that changed after the user saw it', async () => {
    const { triggers, write, directory } = await setup();
    await write('nightly', CRON);
    const [listed] = await triggers.describe(directory);
    await write('nightly', CRON.replace('return', 'log("changed")\nreturn'));
    await expect(triggers.setEnabled({ directory, name: 'nightly', enabled: true, fingerprint: listed.fingerprint })).rejects.toMatchObject({ statusCode: 409 });
    expect((await triggers.describe(directory))[0].approval).toBe('off');
  });

  it('stops firing when the file changes after the approval, until it is turned on again', async () => {
    const { triggers, started, write, directory } = await setup();
    await write('nightly', CRON);
    await enable(triggers, directory, 'nightly');
    await write('nightly', CRON.replace('return', 'log("changed")\nreturn'));
    await vi.advanceTimersByTimeAsync(60_000);
    await triggers.flush();
    expect(started).toEqual([]);
    expect((await triggers.describe(directory))[0]).toMatchObject({ approval: 'outdated', lastFire: { outcome: 'skipped' } });
  });

  it('skips a fire while the workflow already has as many open runs as meta.concurrency allows', async () => {
    const { triggers, started, write, directory } = await setup({ openRuns: async () => 1 });
    await write('nightly', CRON);
    await enable(triggers, directory, 'nightly');
    await vi.advanceTimersByTimeAsync(60_000);
    await triggers.flush();
    expect(started).toEqual([]);
    expect((await triggers.describe(directory))[0].lastFire).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('meta.concurrency allows 1') });
  });

  it('subscribes an event trigger and starts a run with what the event reported, then waits again', async () => {
    const { triggers, started, waits, write, directory } = await setup();
    await write('on-merge', EVENT);
    await enable(triggers, directory, 'on-merge');
    const [[owner, wait]] = [...waits];
    expect(wait).toEqual({ directory, source: 'github/pr-merged', args: { repo: 'o/r' } });

    expect(await triggers.receiveWake('ses_someone', { text: '', description: '', metadata: {} }, 'k')).toBe(false);
    waits.delete(owner);
    const wake = { text: 'x', description: 'PR merged: #4', metadata: { source: 'openchamber-wait', outcome: 'fired', summary: '#4 merged', waitId: 'wait_1' } };
    expect(await triggers.receiveWake(owner, wake, 'wait_1')).toBe(true);
    await triggers.flush();
    expect(started[0].args).toEqual({ trigger: { kind: 'event', source: 'github/pr-merged', args: { repo: 'o/r' }, outcome: 'fired', summary: '#4 merged', waitId: 'wait_1', description: 'PR merged: #4' } });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(waits.has(owner)).toBe(true);
    expect(await triggers.receiveWake(owner, wake, 'wait_1')).toBe(true);
    await triggers.flush();
    expect(started).toHaveLength(1);

    await triggers.setEnabled({ directory, name: 'on-merge', enabled: false });
    expect(waits.size).toBe(0);
  });

  it('queues events past the limit on disk, starts them as runs end, and drops the oldest past five', async () => {
    const { triggers, started, waits, write, directory, dataDir, counter } = await setup();
    await write('on-merge', EVENT);
    await enable(triggers, directory, 'on-merge');
    const [owner] = waits.keys();
    const wake = (n) => ({ description: `PR merged: #${n}`, metadata: { outcome: 'fired', summary: `#${n} merged` } });
    counter.open = 1;
    for (let n = 1; n <= 7; n += 1) await triggers.receiveWake(owner, wake(n), `wait_${n}`);
    await triggers.flush();
    expect(started).toEqual([]);
    const [listed] = await triggers.describe(directory);
    expect(listed).toMatchObject({ queued: 5, lastFire: { outcome: 'skipped', reason: expect.stringContaining('the oldest one') } });

    const restarted = await setup({ dataDir, project: directory });
    await restarted.triggers.flush();
    expect(restarted.started.map((run) => run.args.trigger.summary)).toEqual(['#3 merged', '#4 merged', '#5 merged', '#6 merged', '#7 merged']);
    expect((await restarted.triggers.describe(directory))[0].queued).toBe(0);
  });

  it('drops a waiting event when the file changed and was allowed again before a slot freed', async () => {
    const { triggers, started, waits, write, directory, counter } = await setup();
    await write('on-merge', EVENT);
    await enable(triggers, directory, 'on-merge');
    counter.open = 1;
    await triggers.receiveWake([...waits.keys()][0], { description: 'PR merged: #1', metadata: { outcome: 'fired' } }, 'wait_1');
    await triggers.flush();
    await write('on-merge', EVENT.replace('return', 'log("v2")\nreturn'));
    await enable(triggers, directory, 'on-merge');
    counter.open = 0;
    await triggers.drain(triggerKeyOf(directory, 'on-merge'));
    expect(started).toEqual([]);
    expect((await triggers.describe(directory))[0]).toMatchObject({ queued: 0, lastFire: { outcome: 'skipped', reason: expect.stringContaining('changed or was turned off') } });
  });

  it('keeps a queued event when the saved workflow read fails once while draining', async () => {
    const { triggers, started, waits, write, directory, counter, state } = await setup();
    await write('on-merge', EVENT);
    await enable(triggers, directory, 'on-merge');
    counter.open = 1;
    await triggers.receiveWake([...waits.keys()][0], { description: 'PR merged: #9', metadata: { outcome: 'fired', summary: '#9 merged' } }, 'wait_9');
    await triggers.flush();
    expect(started).toEqual([]);
    expect((await triggers.describe(directory))[0].queued).toBe(1);
    counter.open = 0;
    state.failSavedReads = 1;
    await triggers.drain(triggerKeyOf(directory, 'on-merge'));
    expect(started).toEqual([]);
    expect((await triggers.describe(directory))[0].queued).toBe(1);
    await triggers.drain(triggerKeyOf(directory, 'on-merge'));
    expect(started.map((run) => run.args.trigger.summary)).toEqual(['#9 merged']);
    expect((await triggers.describe(directory))[0].queued).toBe(0);
  });

  it('starts one run when two servers on one data folder fire the same occurrence', async () => {
    const first = await setup();
    await first.write('nightly', CRON);
    await enable(first.triggers, first.directory, 'nightly');
    const second = await setup({ dataDir: first.dataDir, project: first.directory });
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([first.triggers.flush(), second.triggers.flush()]);
    expect(first.started.length + second.started.length).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink at the predictable trigger registry temp path', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    folders.push(dataDir);
    const filePath = path.join(dataDir, 'workflow-triggers.json');
    const victim = path.join(dataDir, 'victim.txt');
    const temporary = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(victim, 'safe');
    await fs.symlink(victim, temporary);
    const store = createTriggerStore({ fsPromises: fs, path, dataDir });
    const fallback = { key: triggerKeyOf(dataDir, 'nightly'), directory: dataDir, name: 'nightly', approved: null };

    await store.update(fallback, (entry) => { entry.approved = 'fingerprint'; });

    expect(await fs.readFile(victim, 'utf8')).toBe('safe');
    expect((await fs.lstat(filePath)).isFile()).toBe(true);
    expect((await fs.lstat(temporary)).isSymbolicLink()).toBe(true);
    expect(await store.get(fallback.key)).toMatchObject({ approved: 'fingerprint' });
  });

  it('retries a colliding trigger registry temp name without removing it', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    folders.push(dataDir);
    const temporaryPaths = [];
    const fsPromises = {
      ...fs,
      writeFile: async (file, content, options) => {
        temporaryPaths.push(file);
        if (temporaryPaths.length === 1) {
          await fs.writeFile(file, 'reserved');
          throw Object.assign(new Error('temp already exists'), { code: 'EEXIST' });
        }
        return fs.writeFile(file, content, options);
      },
    };
    const store = createTriggerStore({ fsPromises, path, dataDir });
    const fallback = { key: triggerKeyOf(dataDir, 'nightly'), directory: dataDir, name: 'nightly', approved: null };

    await store.update(fallback, (entry) => { entry.approved = 'fingerprint'; });

    expect(temporaryPaths).toHaveLength(2);
    expect(temporaryPaths[0]).not.toBe(temporaryPaths[1]);
    expect(await fs.readFile(temporaryPaths[0], 'utf8')).toBe('reserved');
    expect(await store.get(fallback.key)).toMatchObject({ approved: 'fingerprint' });
  });

  it.each(['write', 'rename'])('removes its temp and preserves the registry after a %s failure', async (stage) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    folders.push(dataDir);
    const filePath = path.join(dataDir, 'workflow-triggers.json');
    const fallback = { key: triggerKeyOf(dataDir, 'nightly'), directory: dataDir, name: 'nightly', approved: null };
    const store = createTriggerStore({ fsPromises: fs, path, dataDir });
    await store.update(fallback, (entry) => { entry.approved = 'original'; });
    const original = await fs.readFile(filePath, 'utf8');
    const failure = new Error(`${stage} failed`);
    const fsPromises = {
      ...fs,
      writeFile: async (file, content, options) => {
        if (stage === 'write') {
          await fs.writeFile(file, content, options);
          throw failure;
        }
        return fs.writeFile(file, content, options);
      },
      rename: async (...args) => {
        if (stage === 'rename') throw failure;
        return fs.rename(...args);
      },
    };
    const failingStore = createTriggerStore({ fsPromises, path, dataDir });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(failingStore.update(fallback, (entry) => { entry.approved = 'changed'; })).rejects.toBe(failure);
    } finally {
      warn.mockRestore();
    }

    expect(await fs.readFile(filePath, 'utf8')).toBe(original);
    expect(await fs.readdir(dataDir)).toEqual(['workflow-triggers.json']);
  });
});
