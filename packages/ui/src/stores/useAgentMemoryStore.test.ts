import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { AgentMemoryDisabledError, type AgentMemoryEntry, type AgentMemoryType } from '@/lib/agentMemoryApi';

/** The patch shape `updateAgentMemory` accepts (agentMemoryApi.ts). */
type AgentMemoryPatch = { title?: string; body?: string; type?: AgentMemoryType };

function entry(overrides: Partial<AgentMemoryEntry> = {}): AgentMemoryEntry {
  return {
    id: 'mem-1',
    title: 'Uses bun',
    body: 'Tests run with bun test.',
    type: 'fact',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface MemoryReadResult {
  global: AgentMemoryEntry[];
  project: AgentMemoryEntry[];
  globalFailed: boolean;
  projectFailed: boolean;
}

interface PendingMemoryRead {
  resolve?: (result: MemoryReadResult) => void;
}

interface PendingGate {
  release?: () => void;
}

/**
 * Signals the moment an update request has started, so a test never has to
 * wait on a timer to know the save is in flight.
 */
interface StartedUpdate {
  started: Promise<void>;
  resolveStarted: () => void;
}

/**
 * Swappable implementations rather than mock helpers: each test states the one
 * behaviour it needs.
 */
let readImpl: () => Promise<MemoryReadResult>;
let deleteImpl: () => Promise<void>;
let updateImpl: (memoryId: string, patch: AgentMemoryPatch) => Promise<AgentMemoryEntry>;
let lastPatch: AgentMemoryPatch | null = null;
let lastDeletePath: string | null = null;
let updatePaths: Array<string | null> = [];

const makeStartedUpdate = (): StartedUpdate => {
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  return { started, resolveStarted };
};
let lastUpdatePath: string | null = null;

mock.module('@/lib/agentMemoryApi', () => ({
  AgentMemoryDisabledError,
  fetchAgentMemory: () => readImpl(),
  deleteAgentMemory: (_scope: string, projectPath: string | null) => {
    lastDeletePath = projectPath;
    return deleteImpl();
  },
  updateAgentMemory: (
    _scope: string,
    projectPath: string | null,
    memoryId: string,
    patch: AgentMemoryPatch,
  ) => {
    updatePaths.push(projectPath);
    lastUpdatePath = projectPath;
    lastPatch = patch;
    return updateImpl(memoryId, patch);
  },
}));

const { selectProjectMemoryForPath, useAgentMemoryStore } = await import('./useAgentMemoryStore');

beforeEach(() => {
  useAgentMemoryStore.getState().reset();
  readImpl = async () => ({
    global: [entry({ id: 'g1', title: 'About user' })],
    project: [entry({ id: 'p1', title: 'About project' })],
    globalFailed: false,
    projectFailed: false,
  });
  deleteImpl = async () => undefined;
  updateImpl = async (memoryId, patch) => ({ ...entry({ id: memoryId }), ...patch });
  lastPatch = null;
  lastDeletePath = null;
  updatePaths = [];
  lastUpdatePath = null;
});

afterEach(() => {
  useAgentMemoryStore.getState().reset();
});

describe('load', () => {
  test('holds both scopes', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');

    const state = useAgentMemoryStore.getState();
    expect(state.global.map((item) => item.id)).toEqual(['g1']);
    expect(state.project.map((item) => item.id)).toEqual(['p1']);
    expect(state.loaded).toBe(true);
  });

  test('a failed load keeps what was already held', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');
    readImpl = async () => { throw new Error('offline'); };

    await useAgentMemoryStore.getState().load('/tmp/project');

    const state = useAgentMemoryStore.getState();
    // Blanking here would read as the agent having forgotten everything.
    expect(state.global).toHaveLength(1);
    expect(state.error).toBe('offline');
  });

  test("does not expose the previous project's memories under the Chats owner", async () => {
    await useAgentMemoryStore.getState().load('/workspace/openchamber');

    const pending: PendingMemoryRead = {};
    readImpl = () => new Promise((resolve) => {
      pending.resolve = resolve;
    });
    const chatsPath = '/Users/test/.config/openchamber/chats';
    const loadingChats = useAgentMemoryStore.getState().load(chatsPath);

    const switched = useAgentMemoryStore.getState();
    expect(selectProjectMemoryForPath(switched, chatsPath)).toEqual([]);
    expect(switched.projectPath).toBe(chatsPath);

    pending.resolve?.({ global: [entry({ id: 'g1' })], project: [], globalFailed: false, projectFailed: false });
    await loadingChats;

    expect(selectProjectMemoryForPath(useAgentMemoryStore.getState(), chatsPath)).toEqual([]);
  });

  test('a load pending across a runtime-switch reset does not restore the old runtime snapshot', async () => {
    const pending: PendingMemoryRead = {};
    readImpl = () => new Promise((resolve) => {
      pending.resolve = resolve;
    });
    const loading = useAgentMemoryStore.getState().load('/tmp/project');

    // Runtime switch: runtimeEndpointReset calls reset() on this store.
    useAgentMemoryStore.getState().reset();

    pending.resolve?.({
      global: [entry({ id: 'old-g', title: 'Previous runtime global' })],
      project: [entry({ id: 'old-p', title: 'Previous runtime project' })],
      globalFailed: false,
      projectFailed: false,
    });
    await loading;

    const state = useAgentMemoryStore.getState();
    expect(state.global).toEqual([]);
    expect(state.project).toEqual([]);
    expect(state.loaded).toBe(false);
    expect(state.loading).toBe(false);
  });

  test('a load started after a runtime-switch reset populates the store normally', async () => {
    const pending: PendingMemoryRead = {};
    readImpl = () => new Promise((resolve) => {
      pending.resolve = resolve;
    });
    const staleLoading = useAgentMemoryStore.getState().load('/tmp/project');
    useAgentMemoryStore.getState().reset();
    pending.resolve?.({
      global: [entry({ id: 'old-g' })],
      project: [],
      globalFailed: false,
      projectFailed: false,
    });
    await staleLoading;

    readImpl = async () => ({
      global: [entry({ id: 'new-g', title: 'New runtime global' })],
      project: [entry({ id: 'new-p', title: 'New runtime project' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project');

    const state = useAgentMemoryStore.getState();
    expect(state.global.map((item) => item.id)).toEqual(['new-g']);
    expect(state.project.map((item) => item.id)).toEqual(['new-p']);
    expect(state.loaded).toBe(true);
  });

  test('a failed load for a new owner stays distinct from an empty project', async () => {
    await useAgentMemoryStore.getState().load('/workspace/openchamber');
    readImpl = async () => { throw new Error('offline'); };

    await useAgentMemoryStore.getState().load('/Users/test/.config/openchamber/chats');

    const state = useAgentMemoryStore.getState();
    expect(state.project).toEqual([]);
    expect(state.projectFailed).toBe(true);
    expect(state.error).toBe('offline');
  });

  test('a disabled feature clears the lists rather than reporting an error', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');
    readImpl = async () => { throw new AgentMemoryDisabledError(); };

    await useAgentMemoryStore.getState().load('/tmp/project');

    const state = useAgentMemoryStore.getState();
    expect(state.disabled).toBe(true);
    expect(state.global).toHaveLength(0);
    expect(state.error).toBeNull();
  });

  test('a partly failed read is recorded as failed, not as empty', async () => {
    readImpl = async () => ({ global: [], project: [], globalFailed: true, projectFailed: false });

    await useAgentMemoryStore.getState().load('/tmp/project');

    expect(useAgentMemoryStore.getState().globalFailed).toBe(true);
  });
});

describe('delete', () => {
  test('removes the entry', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');

    const ok = await useAgentMemoryStore.getState().deleteEntry('project', 'p1');

    expect(ok).toBe(true);
    expect(useAgentMemoryStore.getState().project).toHaveLength(0);
  });

  test('restores the entry when the delete fails', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');
    deleteImpl = async () => { throw new Error('offline'); };

    const ok = await useAgentMemoryStore.getState().deleteEntry('project', 'p1');

    expect(ok).toBe(false);
    expect(useAgentMemoryStore.getState().project).toHaveLength(1);
  });

  test('a delete asked in one project goes there after the panel moved on', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');
    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'b1', title: 'About project B' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    const ok = await useAgentMemoryStore.getState().deleteEntry('project', 'p1', '/tmp/project-a');

    expect(ok).toBe(true);
    expect(lastDeletePath).toBe('/tmp/project-a');
    expect(useAgentMemoryStore.getState().project.map((item) => item.id)).toEqual(['b1']);
  });
});


describe('user corrections', () => {
  test('sends only what changed and adopts the saved entry', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');

    const ok = await useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });

    expect(ok).toBe(true);
    expect(lastPatch).toEqual({ body: 'Reworded.' });
    expect(useAgentMemoryStore.getState().project[0].body).toBe('Reworded.');
  });

  test('a failed save leaves the entry as it was', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');
    updateImpl = async () => { throw new Error('offline'); };

    const ok = await useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });

    expect(ok).toBe(false);
    expect(useAgentMemoryStore.getState().project[0].body).toBe('Tests run with bun test.');
    expect(useAgentMemoryStore.getState().error).toBe('offline');
  });

  test('touches only the scope it was given', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project');

    await useAgentMemoryStore.getState().saveEntry('project', 'p1', { title: 'Clearer' });
    expect(useAgentMemoryStore.getState().global[0].title).toBe('About user');

    expect(await useAgentMemoryStore.getState().saveEntry('global', 'g1', { body: 'Global correction' })).toBe(true);
    expect(useAgentMemoryStore.getState().global[0].body).toBe('Global correction');
    expect(useAgentMemoryStore.getState().project[0].title).toBe('Clearer');
  });

  test('a failed save from the old project cannot replace the new project list', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let rejectSave: ((error: Error) => void) | undefined;
    updateImpl = () => {
      start.resolveStarted();
      return new Promise((_resolve, reject) => { rejectSave = reject; });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });
    await start.started;
    expect(updatePaths).toEqual(['/tmp/project-a']);

    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'b1', title: 'About project B' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    rejectSave?.(new Error('offline'));
    const ok = await saving;

    const state = useAgentMemoryStore.getState();
    expect(ok).toBe(false);
    expect(state.projectPath).toBe('/tmp/project-b');
    expect(state.project.map((item) => item.id)).toEqual(['b1']);
    expect(selectProjectMemoryForPath(state, '/tmp/project-b').map((item) => item.id)).toEqual(['b1']);
    expect(state.error).toBe('offline');
  });

  test('a same-project refresh survives a failed save started before it', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let rejectSave: ((error: Error) => void) | undefined;
    updateImpl = () => {
      start.resolveStarted();
      return new Promise((_resolve, reject) => { rejectSave = reject; });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });
    await start.started;

    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'p1', body: 'Fresh from server' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    rejectSave?.(new Error('offline'));
    expect(await saving).toBe(false);

    const state = useAgentMemoryStore.getState();
    expect(state.projectPath).toBe('/tmp/project-a');
    expect(state.project[0].body).toBe('Fresh from server');
  });

  test('a successful save from the old project is not adopted into the new project list', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let resolveSave: (() => void) | undefined;
    updateImpl = (memoryId, patch) => {
      start.resolveStarted();
      return new Promise((resolve) => {
        resolveSave = () => resolve({ ...entry({ id: memoryId }), ...patch });
      });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });
    await start.started;

    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'b1', title: 'About project B' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    resolveSave?.();
    expect(await saving).toBe(true);

    const state = useAgentMemoryStore.getState();
    expect(state.projectPath).toBe('/tmp/project-b');
    expect(state.project.map((item) => item.id)).toEqual(['b1']);
  });

  test('a global save is sent to the project it was opened in', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let resolveSave: (() => void) | undefined;
    updateImpl = (memoryId, patch) => {
      start.resolveStarted();
      return new Promise((resolve) => {
        resolveSave = () => resolve({ ...entry({ id: memoryId }), ...patch });
      });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('global', 'g1', { body: 'Likes tea.' });
    await start.started;

    readImpl = async () => ({
      global: [entry({ id: 'g2', title: 'Server global' })],
      project: [],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    resolveSave?.();
    expect(await saving).toBe(true);

    const state = useAgentMemoryStore.getState();
    expect(updatePaths).toEqual(['/tmp/project-a']);
    expect(state.projectPath).toBe('/tmp/project-b');
    expect(state.global.map((item) => item.id)).toEqual(['g2']);
  });

  test('a failed save pending across a runtime reset neither repopulates state nor reports its error', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let rejectSave: ((error: Error) => void) | undefined;
    updateImpl = () => {
      start.resolveStarted();
      return new Promise((_resolve, reject) => { rejectSave = reject; });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });
    await start.started;

    useAgentMemoryStore.getState().reset();

    rejectSave?.(new Error('offline'));
    expect(await saving).toBe(false);

    const state = useAgentMemoryStore.getState();
    expect(state.project).toEqual([]);
    expect(state.global).toEqual([]);
    expect(state.projectPath).toBeNull();
    expect(state.loaded).toBe(false);
    expect(state.error).toBeNull();
  });

  test('a successful save after a runtime reset does not repopulate the reset list', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const start = makeStartedUpdate();
    let resolveSave: (() => void) | undefined;
    updateImpl = (memoryId, patch) => {
      start.resolveStarted();
      return new Promise((resolve) => {
        resolveSave = () => resolve({ ...entry({ id: memoryId }), ...patch });
      });
    };
    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' });
    await start.started;

    useAgentMemoryStore.getState().reset();

    resolveSave?.();
    expect(await saving).toBe(true);

    const state = useAgentMemoryStore.getState();
    expect(state.project).toEqual([]);
    expect(state.projectPath).toBeNull();
  });

  for (const scope of ['global', 'project'] as const) {
    for (const outcome of ['success', 'failure'] as const) {
      test(`${scope} ${outcome} after refresh preserves the authoritative same-id entry`, async () => {
        await useAgentMemoryStore.getState().load('/tmp/project-a');
        const start = makeStartedUpdate();
        let finish: () => void = () => undefined;
        const id = scope === 'global' ? 'g1' : 'p1';
        updateImpl = () => new Promise((resolve, reject) => {
          finish = () => outcome === 'success'
            ? resolve(entry({ id, body: 'Stale saved body' }))
            : reject(new Error('offline'));
          start.resolveStarted();
        });
        const saving = useAgentMemoryStore.getState().saveEntry(scope, id, { body: 'Stale saved body' });
        await start.started;
        readImpl = async () => ({
          global: [entry({ id: 'g1', body: 'Authoritative global' })],
          project: [entry({ id: 'p1', body: 'Authoritative project' })],
          globalFailed: false,
          projectFailed: false,
        });
        await useAgentMemoryStore.getState().refresh();
        finish();
        expect(await saving).toBe(outcome === 'success');
        const state = useAgentMemoryStore.getState();
        expect(state.global[0].body).toBe('Authoritative global');
        expect(state.project[0].body).toBe('Authoritative project');
      });

      test(`${scope} ${outcome} after reset preserves empty state and a new runtime's same-id entries`, async () => {
        await useAgentMemoryStore.getState().load('/tmp/project-a');
        const start = makeStartedUpdate();
        let finish: () => void = () => undefined;
        const id = scope === 'global' ? 'g1' : 'p1';
        updateImpl = () => new Promise((resolve, reject) => {
          finish = () => outcome === 'success'
            ? resolve(entry({ id, body: 'Old runtime' }))
            : reject(new Error('Old runtime failure'));
          start.resolveStarted();
        });
        const saving = useAgentMemoryStore.getState().saveEntry(scope, id, { body: 'Old runtime' });
        await start.started;
        useAgentMemoryStore.getState().reset();
        const resetState = useAgentMemoryStore.getState();
        expect(resetState.global).toEqual([]);
        expect(resetState.project).toEqual([]);
        readImpl = async () => ({
          global: [entry({ id: 'g1', body: 'New runtime global' })],
          project: [entry({ id: 'p1', body: 'New runtime project' })],
          globalFailed: false,
          projectFailed: false,
        });
        await useAgentMemoryStore.getState().load('/tmp/project-a');
        finish();
        expect(await saving).toBe(outcome === 'success');
        const state = useAgentMemoryStore.getState();
        expect(state.global[0].body).toBe('New runtime global');
        expect(state.project[0].body).toBe('New runtime project');
        expect(state.error).toBeNull();
      });
    }
  }

  test('a queued save keeps the project it was asked in after the panel moves on', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');

    const starts = [makeStartedUpdate(), makeStartedUpdate()];
    const releases: Array<() => void> = [];
    updateImpl = (memoryId, patch) => new Promise((resolve) => {
      starts[releases.length].resolveStarted();
      releases.push(() => resolve({ ...entry({ id: memoryId }), ...patch }));
    });
    const first = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'First' });
    await starts[0].started;
    const second = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Second' });

    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'b1', title: 'About project B' })],
      globalFailed: false,
      projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    releases[0]?.();
    expect(await first).toBe(true);
    await starts[1].started;
    releases[1]?.();
    expect(await second).toBe(true);

    const state = useAgentMemoryStore.getState();
    expect(updatePaths).toEqual(['/tmp/project-a', '/tmp/project-a']);
    expect(state.projectPath).toBe('/tmp/project-b');
    expect(state.project.map((item) => item.id)).toEqual(['b1']);
  });

  test('a correction made in one project goes there when the panel moves on before it is sent', async () => {
    await useAgentMemoryStore.getState().load('/tmp/project-a');
    readImpl = async () => ({
      global: [],
      project: [entry({ id: 'b1', title: 'About project B' })],
      globalFailed: false,
      projectFailed: false,
    });

    const saving = useAgentMemoryStore.getState().saveEntry('project', 'p1', { body: 'Reworded.' }, '/tmp/project-a');
    await useAgentMemoryStore.getState().load('/tmp/project-b');

    expect(await saving).toBe(true);
    expect(lastUpdatePath).toBe('/tmp/project-a');
    expect(useAgentMemoryStore.getState().project.map((item) => item.id)).toEqual(['b1']);
  });
});

describe('turning the feature off and on', () => {
  test('a successful load clears the disabled flag', async () => {
    readImpl = async () => { throw new AgentMemoryDisabledError(); };
    await useAgentMemoryStore.getState().load('/tmp/project');
    expect(useAgentMemoryStore.getState().disabled).toBe(true);

    readImpl = async () => ({
      global: [entry({ id: 'g1' })], project: [], globalFailed: false, projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project');

    expect(useAgentMemoryStore.getState().disabled).toBe(false);
  });

  test('refresh re-reads the store the last load used', async () => {
    readImpl = async () => { throw new AgentMemoryDisabledError(); };
    await useAgentMemoryStore.getState().load('/tmp/project');

    let requestedPath: string | null = 'unset';
    readImpl = async () => {
      requestedPath = useAgentMemoryStore.getState().projectPath;
      return { global: [], project: [], globalFailed: false, projectFailed: false };
    };
    await useAgentMemoryStore.getState().refresh();

    // The disabled answer must not lose the path, or refresh reads the wrong store.
    expect(requestedPath).toBe('/tmp/project');
  });

  test('a stale disabled answer cannot latch the feature off again', async () => {
    // Re-enabling fires a load before the setting has finished being written,
    // so the server truthfully answers "disabled" to a request that is already
    // out of date by the time it lands.
    const gate: PendingGate = {};
    readImpl = () => new Promise((_resolve, reject) => {
      gate.release = () => reject(new AgentMemoryDisabledError());
    });
    const stale = useAgentMemoryStore.getState().load('/tmp/project');

    readImpl = async () => ({
      global: [entry({ id: 'g1' })], project: [], globalFailed: false, projectFailed: false,
    });
    await useAgentMemoryStore.getState().load('/tmp/project');

    gate.release?.();
    await stale;

    expect(useAgentMemoryStore.getState().disabled).toBe(false);
    expect(useAgentMemoryStore.getState().global).toHaveLength(1);
  });
});
