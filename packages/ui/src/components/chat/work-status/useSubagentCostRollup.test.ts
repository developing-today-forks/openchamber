import { describe, expect, test } from 'bun:test';
import type { Session } from '@/lib/opencode/model';
import type { SessionTree } from './subagentCost';
import { computeRollup, mergeListedChildSession } from './useSubagentCostRollup';

function makeSession(id: string, cost: number, parentID?: string): Session {
  return {
    id,
    projectID: 'project',
    directory: '/project',
    title: id,
    time: { created: 0, updated: 0 },
    cost,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    parentID,
  };
}

function treeOf(list: Session[]): SessionTree {
  const byId = new Map(list.map((session) => [session.id, session]));
  const childIds = new Map<string, string[]>();
  for (const session of list) {
    if (session.parentID) childIds.set(session.parentID, [...(childIds.get(session.parentID) ?? []), session.id]);
  }
  return { readSession: (id) => byId.get(id), childIdsOf: (id) => childIds.get(id) };
}

const sessions = treeOf([
  makeSession('root', 1),
  makeSession('a', 2, 'root'),
  makeSession('b', 3, 'root'),
  makeSession('a1', 5, 'a'),
]);

describe('computeRollup', () => {
  test('sums own cost plus every descendant', () => {
    const result = computeRollup(sessions, 'root');
    expect(result.totalCost).toBe(11);
    expect(result.subagentCount).toBe(3);
  });

  test('splits the total into the session own cost and the subagent share', () => {
    const result = computeRollup(sessions, 'root');
    expect(result.ownCost).toBe(1);
    expect(result.subagentCost).toBe(10);
    expect(result.ownCost + result.subagentCost).toBe(result.totalCost);
  });

  test('reports a zero subagent share for a session with no children', () => {
    const result = computeRollup(sessions, 'a1');
    expect(result.ownCost).toBe(5);
    expect(result.subagentCost).toBe(0);
    expect(result.totalCost).toBe(5);
  });

  test('counts each subagent once and keeps the root own cost when the session is in a parent cycle', () => {
    const cyclic: Session[] = [
      makeSession('root', 1, 'b'),
      makeSession('a', 2, 'root'),
      makeSession('b', 3, 'a'),
    ];
    const result = computeRollup(treeOf(cyclic), 'root');
    expect(result.totalCost).toBe(6);
    expect(result.subagentCount).toBe(2);
    expect(result.ownCost).toBe(1);
    expect(result.subagentCost).toBe(5);
    expect(result.ownCost + result.subagentCost).toBe(result.totalCost);
  });

  test('returns null total for a null sessionId', () => {
    const result = computeRollup(sessions, null);
    expect(result.totalCost).toBeNull();
    expect(result.subagentCount).toBe(0);
  });

  test('returns null total for an unknown sessionId', () => {
    const result = computeRollup(sessions, 'missing');
    expect(result.totalCost).toBeNull();
  });
});

describe('mergeListedChildSession', () => {
  test('fills missing agent, model and blank title independently from the listed record', () => {
    const liveWithModel: Session = { ...makeSession('c1', 0, 'root'), title: '  ', model: { providerID: 'p', id: 'm' } };
    const listedWithAgent: Session = { ...makeSession('c1', 0, 'root'), title: 'Worker', agent: 'build', model: { providerID: 'p2', id: 'm2' } };

    expect(mergeListedChildSession(liveWithModel, listedWithAgent)).toMatchObject({
      title: 'Worker',
      agent: 'build',
      model: { providerID: 'p', id: 'm' },
    });

    const liveWithAgent: Session = { ...makeSession('c2', 0, 'root'), agent: 'plan' };
    const listedWithModel: Session = { ...makeSession('c2', 0, 'root'), model: { providerID: 'p', id: 'm' } };

    expect(mergeListedChildSession(liveWithAgent, listedWithModel)).toMatchObject({
      agent: 'plan',
      model: { providerID: 'p', id: 'm' },
    });

    const complete: Session = { ...makeSession('c3', 0, 'root'), title: 'Done', agent: 'build', model: { providerID: 'p', id: 'm' }, time: { created: 0, updated: 5 } };
    expect(mergeListedChildSession(complete, listedWithAgent)).toBe(complete);

    const fresherListed: Session = { ...complete, title: 'Renamed Worker', time: { created: 0, updated: 10 } };
    expect(mergeListedChildSession(complete, fresherListed).title).toBe('Renamed Worker');
  });
});
