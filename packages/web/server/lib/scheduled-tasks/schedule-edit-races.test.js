import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/**
 * Regression for #3293: schedule edits that land while another runtime
 * still holds the old schedule. The persisted occurrence claim in the
 * new-session dispatch only compared schedules for one-time tasks, so a
 * stale recurring timer ran a retimed task at its old time.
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

describe('schedule edits racing a stale runtime (#3293)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    opencode.sessionCreates.length = 0;
    installOpenCodeFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['daily', { kind: 'daily', times: ['15:00'] }, { kind: 'daily', times: ['16:00'] }],
    ['cron', { kind: 'cron', cron: '0 15 * * *' }, { kind: 'cron', cron: '0 16 * * *' }],
  ])('a retimed %s task does not run at its old time and runs once at the new time (#3293)', async (_label, schedule, editedSchedule) => {
    vi.setSystemTime(UTC(2026, 0, 1, 14, 0, 0));
    const projectConfigRuntime = createSharedProjectConfigRuntime(makeTask(schedule));
    const runtimes = await startInstances(2, projectConfigRuntime);

    // Runtime A saves the retime and syncs; runtime B keeps its stale timer
    // and snapshot for the old occurrence.
    const current = projectConfigRuntime.stored();
    await projectConfigRuntime.upsertScheduledTask('p1', { ...current, schedule: { timezone: 'UTC', ...editedSchedule } });
    await runtimes[0].syncProject('p1');

    // The old occurrence time passes: B's stale claim must be rejected, so
    // no session is created at the old time.
    await vi.advanceTimersByTimeAsync(HOUR + 3_000);
    expect(opencode.sessionCreates.length).toBe(0);

    // The edited occurrence still executes exactly once across both runtimes.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(opencode.sessionCreates.length).toBe(1);
    expect(new Date(opencode.sessionCreates[0]).getUTCHours()).toBe(16);

    runtimes.forEach((runtime) => runtime.stop());
  });

});
