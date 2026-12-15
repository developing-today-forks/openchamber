import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/**
 * Regression for #3292: new-session completion consumed whatever one-time
 * schedule was latest when the run finished, so a replacement one-time
 * schedule saved while the dispatch was pending was silently disabled.
 * Completion may consume only the one-time occurrence the finishing run
 * actually claimed.
 */

import { createScheduledTasksRuntime } from './runtime.js';

const opencode = { sessionCreates: [] };

const jsonResponse = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

// `gate` holds the prompt open the way a long-running dispatch would, so a
// test can edit the schedule while the run is still pending.
const installOpenCodeFetch = (gate = null) => {
  globalThis.fetch = vi.fn(async (input) => {
    const { pathname } = new URL(input);
    if (pathname === '/api/session') {
      opencode.sessionCreates.push(Date.now());
      return jsonResponse({ data: { id: `sess-${opencode.sessionCreates.length}` } });
    }
    if (pathname === '/api/command') return jsonResponse({ data: [] });
    if (gate) await gate;
    return jsonResponse({ data: {} });
  });
};

const UTC = (y, mo, d, h, mi, s = 0) => Date.UTC(y, mo, d, h, mi, s);
const HOUR = 3_600_000;

const makeTask = (schedule) => ({
  id: 'task-1',
  name: 'Daily Sync',
  enabled: true,
  schedule: { timezone: 'UTC', ...schedule },
  execution: { prompt: 'Summarize open issues', providerID: 'openai', modelID: 'gpt-4o' },
  state: { createdAt: UTC(2026, 0, 1, 0, 0, 0), updatedAt: UTC(2026, 0, 1, 0, 0, 0) },
});

// Shared on-disk store stand-in, mirroring issue-2710-double-execution.test.js:
// every runtime sees the same task state so occurrence claiming serializes
// dispatches the way real project config does.
const createSharedProjectConfigRuntime = (initialTask) => {
  let currentTask = structuredClone(initialTask);

  const applyPatch = (patch) => {
    const nextState = {
      ...(currentTask.state || {}),
      ...patch,
      updatedAt: Date.now(),
    };
    for (const key of ['nextRunAt', 'lastRunAt', 'lastDurationMs', 'lastScheduledFor', 'lastError', 'lastSessionId']) {
      if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] === undefined) {
        delete nextState[key];
      }
    }
    currentTask = { ...currentTask, state: nextState };
    return currentTask;
  };

  return {
    listScheduledTasks: vi.fn(async () => [structuredClone(currentTask)]),
    reconcileLoopTasks: vi.fn(async () => [structuredClone(currentTask)]),
    updateScheduledTaskState: vi.fn(async (_pid, _tid, patch) => {
      const task = applyPatch(patch);
      return { task: structuredClone(task), updated: true };
    }),
    updateScheduledTaskStateIf: vi.fn(async (_pid, _tid, predicate, patch) => {
      if (!predicate(currentTask)) {
        return { task: structuredClone(currentTask), updated: false };
      }
      const task = applyPatch(patch);
      return { task: structuredClone(task), updated: true };
    }),
    upsertScheduledTask: vi.fn(async (_pid, input) => {
      currentTask = structuredClone(input);
      return { task: structuredClone(currentTask) };
    }),
    stored: () => structuredClone(currentTask),
  };
};

const createRuntimeDeps = (projectConfigRuntime) => ({
  isFolderUnreachable: async () => false,
  projectConfigRuntime,
  listProjects: vi.fn(async () => [{ id: 'p1', path: '/repo' }]),
  buildOpenCodeUrl: () => 'http://127.0.0.1:9999/',
  getOpenCodeAuthHeaders: () => ({}),
  waitForOpenCodeReady: async () => {},
  emitTaskRunEvent: vi.fn(),
  setSessionAutoAccept: async () => {},
  logger: { info: () => {}, warn: () => {}, error: () => {} },
});

const startInstances = async (count, projectConfigRuntime) => {
  const runtimes = [];
  for (let i = 0; i < count; i += 1) {
    const runtime = createScheduledTasksRuntime(createRuntimeDeps(projectConfigRuntime));
    await runtime.start();
    runtimes.push(runtime);
  }
  return runtimes;
};

describe('new-session completion consuming an edited schedule (#3292)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    opencode.sessionCreates.length = 0;
    installOpenCodeFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not disable a one-time schedule retimed while the run was pending', async () => {
    let releasePrompt;
    const gate = new Promise((resolve) => { releasePrompt = resolve; });
    installOpenCodeFetch(gate);

    vi.setSystemTime(UTC(2026, 0, 1, 8, 0, 0));
    const projectConfigRuntime = createSharedProjectConfigRuntime(
      makeTask({ kind: 'once', date: '2026-01-01', time: '09:00' }),
    );
    const [runtime] = await startInstances(1, projectConfigRuntime);

    // Fire the 09:00 occurrence; the dispatch stays pending on the gate.
    await vi.advanceTimersByTimeAsync(HOUR + 3_000);
    expect(opencode.sessionCreates.length).toBe(1);

    // Save a replacement one-time schedule and sync it into the runtime,
    // the way the service does while a run is pending.
    const editedSchedule = { kind: 'once', date: '2026-01-20', time: '09:00', timezone: 'UTC' };
    await projectConfigRuntime.upsertScheduledTask('p1', { ...projectConfigRuntime.stored(), schedule: editedSchedule });
    await runtime.syncProject('p1');

    releasePrompt();
    await vi.advanceTimersByTimeAsync(60_000);

    const stored = projectConfigRuntime.stored();
    expect(stored.enabled).toBe(true);
    expect(stored.schedule).toEqual(editedSchedule);

    runtime.stop();
  });

  it('does not disable a future one-time schedule that replaced a recurring one mid-run', async () => {
    let releasePrompt;
    const gate = new Promise((resolve) => { releasePrompt = resolve; });
    installOpenCodeFetch(gate);

    vi.setSystemTime(UTC(2026, 0, 1, 14, 0, 0));
    const projectConfigRuntime = createSharedProjectConfigRuntime(
      makeTask({ kind: 'daily', times: ['15:00'] }),
    );
    const [runtime] = await startInstances(1, projectConfigRuntime);

    await vi.advanceTimersByTimeAsync(HOUR + 3_000);
    expect(opencode.sessionCreates.length).toBe(1);

    const editedSchedule = { kind: 'once', date: '2026-01-20', time: '09:00', timezone: 'UTC' };
    await projectConfigRuntime.upsertScheduledTask('p1', { ...projectConfigRuntime.stored(), schedule: editedSchedule });
    await runtime.syncProject('p1');

    releasePrompt();
    await vi.advanceTimersByTimeAsync(60_000);

    const stored = projectConfigRuntime.stored();
    expect(stored.enabled).toBe(true);
    expect(stored.schedule).toEqual(editedSchedule);

    runtime.stop();
  });

  it('an unedited one-time task is still consumed exactly once', async () => {
    vi.setSystemTime(UTC(2026, 0, 1, 8, 0, 0));
    const projectConfigRuntime = createSharedProjectConfigRuntime(
      makeTask({ kind: 'once', date: '2026-01-01', time: '09:00' }),
    );
    const runtimes = await startInstances(1, projectConfigRuntime);

    await vi.advanceTimersByTimeAsync(HOUR + 3_000);

    expect(opencode.sessionCreates.length).toBe(1);
    expect(projectConfigRuntime.stored().enabled).toBe(false);

    runtimes.forEach((runtime) => runtime.stop());
  });
});
