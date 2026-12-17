import { describe, expect, mock, test } from 'bun:test';

// parseContext is module-private; it is exercised here through the public
// functions that funnel every server payload through it (fetchProjectContext,
// createProjectNote, createProjectPlan, and readPlanWithContext via
// shareProjectPlan / linkProjectPlanSession). runtimeFetch is stubbed so each
// test controls the exact payload the "server" returns.

// The stubbed server payload: every shape the tests below hand to the
// stubbed runtimeFetch json() — malformed scalars and an array for the
// rejection cases, context-shaped objects for the parsing cases.
type StubbedPayload = string | number | string[] | object | null | undefined;

let nextPayload: StubbedPayload;

mock.module('./runtime-fetch', () => ({
  runtimeFetch: async () => ({
    ok: true,
    status: 200,
    json: async () => nextPayload,
  }),
}));

const { createProjectNote, createProjectPlan, fetchProjectContext, linkProjectPlanSession, shareProjectPlan } =
  await import('./projectContextApi');

const project = { id: 'project-test', path: '/tmp/project-context-api-test' };

const wellFormedContext = {
  notes: [
    {
      id: 'note-1',
      body: 'hello',
      createdAt: 1,
      updatedAt: 2,
      source: 'manual',
      pinned: false,
    },
  ],
  todos: [{ id: 'todo-1', text: 'ship it', completed: false, createdAt: 3 }],
  plans: [{ id: 'plan-1', file: 'plan.md', title: 'Plan', createdAt: 4, pinned: false }],
  sharedPlansDir: '/tmp/shared-plans',
  sharedPlansError: null,
  notesTodosStore: null,
};

describe('projectContextApi parseContext boundary', () => {
  const malformedPayloads: Array<[string, StubbedPayload]> = [
    ['a string payload', 'not-an-object'],
    ['a number payload', 42],
    ['an array payload', ['note-1']],
    ['an undefined payload', undefined],
    ['a null payload', null],
  ];
  for (const [label, payload] of malformedPayloads) {
    test(`rejects ${label} with the malformed-response error`, async () => {
      nextPayload = payload;
      await expect(fetchProjectContext(project)).rejects.toThrow('Malformed project context response');
    });
  }

  test('parses a well-formed payload', async () => {
    nextPayload = wellFormedContext;
    const context = await fetchProjectContext(project);
    expect(context.notes).toEqual(wellFormedContext.notes);
    expect(context.todos).toEqual(wellFormedContext.todos);
    expect(context.plans).toEqual(wellFormedContext.plans);
    expect(context.sharedPlansDir).toBe('/tmp/shared-plans');
    expect(context.sharedPlansError).toBeNull();
    expect(context.notesTodosStore).toBeNull();
  });

  test('defaults missing collections on an empty object payload', async () => {
    nextPayload = {};
    const context = await fetchProjectContext(project);
    expect(context).toEqual({
      notes: [],
      todos: [],
      plans: [],
      sharedPlansDir: null,
      sharedPlansError: null,
      notesTodosStore: null,
    });
  });
});

describe('projectContextApi missing note/plan throws', () => {
  test('createProjectNote throws when the response carries no note', async () => {
    nextPayload = { context: wellFormedContext };
    await expect(createProjectNote(project, { body: 'hi' })).rejects.toThrow('Malformed note create response');
  });

  test('createProjectNote returns the note and parsed context on a well-formed response', async () => {
    nextPayload = { note: wellFormedContext.notes[0], context: wellFormedContext };
    const result = await createProjectNote(project, { body: 'hello' });
    expect(result.note.id).toBe('note-1');
    expect(result.context.notes).toEqual(wellFormedContext.notes);
  });

  test('createProjectPlan throws when the response carries no plan', async () => {
    nextPayload = { context: wellFormedContext };
    await expect(createProjectPlan(project, { title: 'Plan', body: 'body' })).rejects.toThrow(
      'Malformed plan create response',
    );
  });

  test('readPlanWithContext throws when the response carries no plan (share path)', async () => {
    nextPayload = { context: wellFormedContext };
    await expect(shareProjectPlan(project, 'plan-1')).rejects.toThrow('Malformed plan move response');
  });

  test('readPlanWithContext throws when the response carries no plan (session-link path)', async () => {
    nextPayload = { context: wellFormedContext };
    await expect(linkProjectPlanSession(project, 'plan-1', 'session-1')).rejects.toThrow(
      'Malformed plan session response',
    );
  });

  test('readPlanWithContext still rejects a malformed context beside a valid plan', async () => {
    nextPayload = { plan: wellFormedContext.plans[0], context: 'not-an-object' };
    await expect(shareProjectPlan(project, 'plan-1')).rejects.toThrow('Malformed project context response');
  });
});
