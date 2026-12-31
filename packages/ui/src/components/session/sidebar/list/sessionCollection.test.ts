import { ensureChatsRootDirectory, resetChatsRootCacheForTests } from '@/lib/chatDirectories';
import { applyNodeMarks, parseNodeMarks } from '@/lib/locations/nodes-store';
import { opencodeClient } from '@/lib/opencode/client';
import { describe, expect, test } from 'bun:test';
import type { Session } from '@/lib/opencode/model';
import {
  buildActiveSessionNode,
  buildSidebarSessionProjection,
  getDescendantIds,
  partitionSidebarSessions,
  projectSidebarActiveSessions,
  projectSidebarCollection,
  withArchivedChildren,
} from './sessionCollection';

const session = (id: string, directory: string | null): Session => {
  // SAFETY: Sidebar projection reads only id, directory, and time from session fixtures.
  return {
    id,
    directory,
    time: { created: 1, updated: 1 },
  } as Session;
};

describe('projectSidebarActiveSessions', () => {
  test('keeps case-insensitive membership local to projection without rewriting request paths', () => {
    const knownDirectories = new Set(['/Users/Developer/Project']);
    const input = {
      globalActiveSessions: [session('known', '/users/developer/project'), session('unknown', '/other')],
      liveSessions: [],
      knownDirectories,
      isVSCode: true,
    };
    expect(projectSidebarActiveSessions(input).map((entry) => entry.id)).toEqual(['known']);
    expect(buildSidebarSessionProjection({
      ...input,
      pinnedSessionIds: new Set(),
      sessionOrderRanks: new Map(),
    }).projectSessions.map((entry) => entry.id)).toEqual(['known']);
    expect([...knownDirectories]).toEqual(['/Users/Developer/Project']);
  });

  test('keeps global precedence and order, then appends missing live sessions', () => {
    const global = [session('global-b', '/workspace/b'), session('global-a', '/workspace/a')];
    const live = [session('global-a', '/workspace/a'), session('live-c', '/workspace/c')];

    expect(projectSidebarActiveSessions({
      globalActiveSessions: global,
      liveSessions: live,
      knownDirectories: new Set(['/workspace/a', '/workspace/b', '/workspace/c']),
      isVSCode: false,
    }).map((entry) => entry.id)).toEqual(['global-b', 'global-a', 'live-c']);
  });

  test('filters unknown VS Code directories', () => {
    const sessions = [session('known', '/workspace/known'), session('unknown', '/workspace/unknown')];

    expect(projectSidebarActiveSessions({
      globalActiveSessions: sessions,
      liveSessions: [],
      knownDirectories: new Set(['/workspace/known']),
      isVSCode: true,
    }).map((entry) => entry.id)).toEqual(['known']);
  });

  test('allows missing or unknown directories for web when no directories are known', () => {
    const sessions = [session('unknown', '/workspace/unknown'), session('empty', null)];

    expect(projectSidebarActiveSessions({
      globalActiveSessions: sessions,
      liveSessions: [],
      knownDirectories: new Set(),
      isVSCode: false,
    }).map((entry) => entry.id)).toEqual(['unknown', 'empty']);
  });

  test('retains unknown active full-app records when topology directories are known', () => {
    const restored = { ...session('restored', '/deleted/worktrees/feature'), time: { created: 1, updated: 1 } };

    expect(projectSidebarActiveSessions({
      globalActiveSessions: [restored],
      liveSessions: [],
      knownDirectories: new Set(['/workspace/known']),
      isVSCode: false,
    }).map((entry) => entry.id)).toEqual(['restored']);
  });

  test('keeps archived sessions despite directory filtering', () => {
    const archived = session('archived', '/workspace/unknown');
    archived.time.archived = 1;

    expect(projectSidebarActiveSessions({
      globalActiveSessions: [archived],
      liveSessions: [],
      knownDirectories: new Set(['/workspace/known']),
      isVSCode: true,
    }).map((entry) => entry.id)).toEqual(['archived']);
  });

  test('does not replace a filtered global record with a live duplicate', () => {
    expect(projectSidebarActiveSessions({
      globalActiveSessions: [session('same', '/workspace/unknown')],
      liveSessions: [session('same', '/workspace/known')],
      knownDirectories: new Set(['/workspace/known']),
      isVSCode: true,
    })).toEqual([]);
  });
});

describe('projectSidebarCollection', () => {
  test('returns the same structural projection for unchanged inputs without module caching', () => {
    const globalActiveSessions = [session('a', '/workspace/a'), session('b', '/workspace/b')];
    const input = {
      globalActiveSessions,
      liveSessions: [],
      knownDirectories: new Set(['/workspace/a', '/workspace/b']),
      isVSCode: false,
    };

    const beforeSelection = projectSidebarCollection(input);
    const afterSelection = projectSidebarCollection(input);

    expect(afterSelection).toEqual(beforeSelection);
  });

  test('rebuilds when a structural session collection input changes', () => {
    const input = {
      globalActiveSessions: [session('a', '/workspace/a')],
      liveSessions: [],
      knownDirectories: new Set(['/workspace/a']),
      isVSCode: false,
    };

    const before = projectSidebarCollection(input);
    const after = projectSidebarCollection({
      ...input,
      globalActiveSessions: [session('a', '/workspace/a'), session('b', '/workspace/a')],
    });

    expect(after).not.toBe(before);
    expect(after.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  test('keeps managed Chats in a dedicated projection and out of project ownership', () => {
    const managed = session('managed', '/home/.config/openchamber/chats/2026-08-24/session-managed');
    const project = session('project', '/workspace/a');
    const projects = projectSidebarCollection({
      globalActiveSessions: [managed, project],
      liveSessions: [],
      knownDirectories: new Set(['/workspace/a']),
      isVSCode: false,
    });

    expect(projects.map((entry) => entry.id)).toEqual(['project']);
    expect(partitionSidebarSessions([managed, project], false).chatSessions.map((entry) => entry.id)).toEqual(['managed']);
  });

  test('puts a machine chat in Chats and keeps that machine project session a project session', () => {
    applyNodeMarks(parseNodeMarks([{
      id: 'abcdef012345', name: 'studio', state: 'complete', reach: 'online', projects: [],
      chatsRoots: ['/nodes/abcdef012345/home/studio/.config/openchamber/chats'],
    }]));
    try {
      const machineChat = session('machine-chat', '/nodes/abcdef012345/home/studio/.config/openchamber/chats/2026-08-24/session-machine');
      const machineProject = session('machine-project', '/nodes/abcdef012345/work/app');
      const partition = partitionSidebarSessions([machineChat, machineProject], false);
      expect(partition.chatSessions.map((entry) => entry.id)).toEqual(['machine-chat']);
      expect(partition.projectSessions.map((entry) => entry.id)).toEqual(['machine-project']);
    } finally {
      applyNodeMarks([]);
    }
  });

  test('keeps managed Chats out of the VS Code sidebar', () => {
    const managed = session('managed', '/home/.config/openchamber/chats/2026-08-24/session-managed');

    expect(partitionSidebarSessions([managed], true)).toEqual({ projectSessions: [], chatSessions: [] });
    expect(projectSidebarCollection({
      globalActiveSessions: [managed],
      liveSessions: [],
      knownDirectories: new Set(),
      isVSCode: true,
    })).toEqual([]);
  });

  test('keeps a canonical managed chat visible when the server root uses different home casing', () => {
    const managed = session('canonical-chat', '/HOME/.config/openchamber/chats/day/session-a');
    const project = session('project', '/workspace/a');
    const projection = buildSidebarSessionProjection({
      globalActiveSessions: [managed, project], liveSessions: [],
      knownDirectories: new Set(['/workspace/a']), isVSCode: false,
      pinnedSessionIds: new Set(), sessionOrderRanks: new Map(),
    });
    expect(projection.chatSessions.map(entry => entry.id)).toEqual(['canonical-chat']);
    expect(projection.projectSessions.map(entry => entry.id)).toEqual(['project']);
    expect(projection.orderedSessions.map(entry => entry.id)).toContain('canonical-chat');
  });

  test('excludes a /btw fork before project ownership and restores it when the marker is removed', () => {
    const fork = {
      ...session('fork', '/home/.config/openchamber/chats/2026-08-24/session-fork'),
      metadata: { openchamber: { kind: 'btw', originalSessionID: 'parent' } },
    };
    const project = session('project', '/workspace/a');
    const input = {
      liveSessions: [],
      knownDirectories: new Set(['/workspace/a']),
      isVSCode: false,
    };

    expect(projectSidebarCollection({ ...input, globalActiveSessions: [fork, project] }).map((entry) => entry.id)).toEqual(['project']);
    expect(partitionSidebarSessions([fork], false).chatSessions).toEqual([]);

    const promoted = {
      ...fork,
      metadata: { openchamber: {} },
    };
    expect(partitionSidebarSessions([promoted], false).chatSessions.map((entry) => entry.id)).toEqual(['fork']);
  });

  test('leaves out the agents of a run that has no session, which open from the run instead', () => {
    const runAgent = { ...session('run-agent', '/workspace/a'), metadata: { openchamber: { kind: 'workflow-agent', parentID: 'wf_run1', parentKind: 'run' } } };
    const project = session('project', '/workspace/a');
    expect(partitionSidebarSessions([runAgent, project], false).projectSessions.map((entry) => entry.id)).toEqual(['project']);
  });

  test('keeps a ranked managed root and its active child in the Chats hierarchy', () => {
    const managedRoot = { ...session('managed-root', '/home/.config/openchamber/chats/2026-08-24/session-root'), time: { created: 1, updated: 1 } };
    const managedChild = {
      ...session('managed-child', '/home/.config/openchamber/chats/2026-08-24/session-root'),
      parentID: 'managed-root',
      time: { created: 2, updated: 2 },
    };
    const projectRoot = { ...session('project-root', '/workspace/a'), time: { created: 3, updated: 3 } };

    const projection = buildSidebarSessionProjection({
      globalActiveSessions: [projectRoot, managedRoot, managedChild],
      liveSessions: [],
      knownDirectories: new Set(['/workspace/a']),
      isVSCode: false,
      pinnedSessionIds: new Set(),
      sessionOrderRanks: new Map([['managed-root', 10]]),
    });

    expect(projection.projectSessions.map((entry) => entry.id)).toEqual(['project-root']);
    expect(projection.chatSessions.map((entry) => entry.id)).toEqual(['managed-root', 'managed-child']);
    expect(projection.orderedSessions.map((entry) => entry.id)).toEqual(['managed-root', 'managed-child', 'project-root']);
    expect(projection.childrenMap.get('managed-root')?.map((entry) => entry.id)).toEqual(['managed-child']);
  });

});

describe('getDescendantIds', () => {
  test('returns a depth-first subtree without exposing session entities', () => {
    const childA = session('child-a', '/workspace/a');
    const grandchild = session('grandchild', '/workspace/a');
    const childB = session('child-b', '/workspace/a');
    const childrenMap = new Map([
      ['root', [childA, childB]],
      ['child-a', [grandchild]],
    ]);

    expect(getDescendantIds(childrenMap, 'root'))
      .toEqual(['child-a', 'grandchild', 'child-b']);
  });

  test('cuts a parent cycle with deterministic unique descendants and excludes the root', () => {
    const childA = session('a', '/workspace/a');
    const childB = session('b', '/workspace/a');
    const childC = session('c', '/workspace/a');
    const childrenMap = new Map([
      ['root', [childA]],
      ['a', [childB, childC]],
      ['b', [childA]],
    ]);

    expect(getDescendantIds(childrenMap, 'root')).toEqual(['a', 'b', 'c']);
    expect(new Set(getDescendantIds(childrenMap, 'root')).size).toBe(3);
  });
});

describe('withArchivedChildren', () => {
  const child = (id: string, parentID: string): Session => ({ ...session(id, '/workspace'), parentID });

  test('lists each archived child once however often the archived list changes', () => {
    const live = child('live', 'root');
    const activeChildren = new Map([['root', [live]], ['other', [child('other-live', 'other')]]]);
    const archived = [child('archived-a', 'root'), child('archived-b', 'root'), child('orphan', 'gone')];

    withArchivedChildren(activeChildren, archived);
    const children = withArchivedChildren(activeChildren, [...archived]);

    expect(children.get('root')?.map((entry) => entry.id)).toEqual(['live', 'archived-a', 'archived-b']);
    expect(children.get('gone')?.map((entry) => entry.id)).toEqual(['orphan']);
    expect(activeChildren.get('root')).toEqual([live]);
    expect(children.get('other')).toBe(activeChildren.get('other'));
  });
});

describe('buildActiveSessionNode', () => {
  const archived = (id: string): Session => ({ ...session(id, '/workspace'), time: { created: 1, updated: 1, archived: 2 } });

  test('nests every active descendant so archive reaches grandchildren', () => {
    const child = session('child', '/workspace');
    const grandchild = session('grandchild', '/workspace');
    const childrenMap = new Map([
      ['root', [child]],
      ['child', [grandchild]],
    ]);

    const node = buildActiveSessionNode(childrenMap, session('root', '/workspace'));

    expect(node.children.map((entry) => entry.session.id)).toEqual(['child']);
    expect(node.children[0]?.children.map((entry) => entry.session.id)).toEqual(['grandchild']);
    expect(node.worktree).toBeNull();
  });

  test('cuts archived children at every depth', () => {
    const activeChild = session('active-child', '/workspace');
    const archivedChild = archived('archived-child');
    const archivedGrandchild = archived('archived-grandchild');
    const childrenMap = new Map([
      ['root', [activeChild, archivedChild]],
      ['active-child', [archivedGrandchild]],
      ['archived-child', [session('hidden-leaf', '/workspace')]],
    ]);

    const node = buildActiveSessionNode(childrenMap, session('root', '/workspace'));

    expect(node.children.map((entry) => entry.session.id)).toEqual(['active-child']);
    expect(node.children[0]?.children).toEqual([]);
  });

  test('stops on a parent cycle', () => {
    const a = session('a', '/workspace');
    const root = session('root', '/workspace');
    const childrenMap = new Map([
      ['root', [a]],
      ['a', [root]],
    ]);

    const node = buildActiveSessionNode(childrenMap, root);

    expect(node.children.map((entry) => entry.session.id)).toEqual(['a']);
    expect(node.children[0]?.children).toEqual([]);
  });
});

const originalHomeInfo = opencodeClient.getFilesystemHomeInfo;
opencodeClient.getFilesystemHomeInfo = async () => ({
  home: '/home',
  canonicalChatsRoot: '/HOME/.config/openchamber/chats',
  canonicalLegacyChatsRoot: '/HOME/.config/openchamber/chats',
});
resetChatsRootCacheForTests();
await ensureChatsRootDirectory();
opencodeClient.getFilesystemHomeInfo = originalHomeInfo;
