import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Session } from '@/lib/opencode/model';
import type { WorktreeMetadata } from '@/types/worktree';
import { I18nProvider } from '@/lib/i18n';
import { useSessionActions } from '../sessions/useSessionActions';
import { createSessionOwnershipIndex } from '../sessions/sessionOwnership';
import { machineWorksOf } from '../list/machineProjects';
import { useSessionGrouping } from './useSessionGrouping';
import type { SessionNode } from '../types';

type FixtureSession = Session & { parentID?: string };
const session = (id: string, parentID?: string): Session => {
  const value: FixtureSession = {
    id,
    projectID: 'project',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    title: id,
    directory: '/workspace',
    time: { created: 1, updated: 1 },
  };
  if (parentID) value.parentID = parentID;
  return value;
};

const collectIds = (nodes: SessionNode[]): string[] => {
  const ids: string[] = [];
  const visit = (items: SessionNode[]): void => {
    for (const node of items) {
      ids.push(node.session.id);
      visit(node.children);
    }
  };
  visit(nodes);
  return ids;
};

describe('useSessionGrouping malformed hierarchy fallbacks', () => {
  test('keeps the grouping builder stable when an unrelated git branch changes', async () => {
    const dom = new Window({ url: 'http://localhost' });
    const originals = new Map<string, PropertyDescriptor | undefined>();
    const globals = {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      Node: dom.Node,
      Element: dom.Element,
      HTMLElement: dom.HTMLElement,
      Event: dom.Event,
      MutationObserver: dom.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const [name, value] of Object.entries(globals)) {
      originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }

    const container = document.createElement('div');
    document.body.append(container);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    const captured = React.createRef<ReturnType<typeof useSessionGrouping>['buildGroupedSessions']>();
    const worktreeMetadata = new Map();
    const pinnedSessionIds = new Set<string>();
    const sessionOrderRanks = new Map<string, number>();
    const Harness = ({ gitBranches }: { gitBranches: Map<string, string | null> }) => {
      captured.current = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata,
        pinnedSessionIds,
        sessionOrderRanks,
        gitBranches,
        isVSCode: false,
        worktreeSortOrder: 'recent' as const,
      }).buildGroupedSessions;
      return null;
    };

    try {
      await act(async () => root.render(<I18nProvider><Harness gitBranches={new Map()} /></I18nProvider>));
      const initialBuilder = captured.current;
      if (!initialBuilder) throw new Error('grouping callback was not mounted');

      await act(async () => root.render(
        <I18nProvider><Harness gitBranches={new Map([['/unrelated', 'main']])} /></I18nProvider>,
      ));
      expect(captured.current).toBe(initialBuilder);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });

  test('renders a deterministic cycle/orphan fallback tree without duplicate sessions', async () => {
    type GroupingCapture = { buildGroupedSessions?: ReturnType<typeof useSessionGrouping>['buildGroupedSessions'] };
    const state: GroupingCapture = {};
    const Harness = () => {
      state.buildGroupedSessions = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata: new Map(),
        pinnedSessionIds: new Set(),
        sessionOrderRanks: new Map(),
        gitBranches: new Map(),
        isVSCode: false,
        worktreeSortOrder: 'recent' as const,
      }).buildGroupedSessions;
      return null;
    };

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    const buildGroupedSessions = state.buildGroupedSessions;
    if (!buildGroupedSessions) throw new Error('grouping callback was not mounted');

    const groups = buildGroupedSessions(
      [session('a', 'b'), session('b', 'a'), session('orphan', 'missing')],
      '/workspace',
      [],
      null,
      false,
    );
    const rootGroup = groups.find((group) => group.isMain);
    const ids = collectIds(rootGroup?.sessions ?? []);

    expect(ids).toEqual(['orphan', 'a', 'b']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('stable worktree sorts ignore session activity', () => {
    const worktree = (name: string): WorktreeMetadata => ({
      source: 'sdk', name, path: `/workspace/.wt/${name}`, projectDirectory: '/workspace', branch: name, label: name,
    });
    const busy = { ...session('busy'), directory: '/workspace/.wt/zeta', time: { created: 1, updated: 99 } };
    const worktreeOrder = (worktreeSortOrder: 'recent' | 'a-z') => {
      type GroupingHarnessState = { build?: ReturnType<typeof useSessionGrouping>['buildGroupedSessions'] };
      const state: GroupingHarnessState = {};
      const Harness = () => {
        state.build = useSessionGrouping({
          homeDirectory: null,
          worktreeMetadata: new Map(),
          pinnedSessionIds: new Set(),
          sessionOrderRanks: new Map(),
          gitBranches: new Map(),
          isVSCode: false,
          worktreeSortOrder,
        }).buildGroupedSessions;
        return null;
      };
      renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
      if (!state.build) throw new Error('grouping callback was not mounted');
      return state.build([busy], '/workspace', [worktree('zeta'), worktree('alpha')], null, true)
        .filter((group) => group.worktree)
        .map((group) => group.label);
    };

    expect(worktreeOrder('recent')).toEqual(['zeta', 'alpha']);
    expect(worktreeOrder('a-z')).toEqual(['alpha', 'zeta']);
  });

  test('groups a session inside a worktree sub-folder under that worktree', () => {
    const alpha: WorktreeMetadata = {
      source: 'sdk', name: 'alpha', path: '/workspace/.wt/alpha', projectDirectory: '/workspace', branch: 'alpha', label: 'alpha',
    };
    const inSubfolder = { ...session('sub'), directory: '/workspace/.wt/alpha/ai', time: { created: 1, updated: 1 } };
    type GroupingCapture = { buildGroupedSessions?: ReturnType<typeof useSessionGrouping>['buildGroupedSessions'] };
    const state: GroupingCapture = {};
    const Harness = () => {
      state.buildGroupedSessions = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata: new Map(),
        pinnedSessionIds: new Set(),
        sessionOrderRanks: new Map(),
        gitBranches: new Map(),
        isVSCode: false,
        worktreeSortOrder: 'recent' as const,
      }).buildGroupedSessions;
      return null;
    };
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    if (!state.buildGroupedSessions) throw new Error('grouping callback was not mounted');

    const groups = state.buildGroupedSessions([inSubfolder], '/workspace', [alpha], null, true);
    const worktreeGroup = groups.find((group) => group.worktree);

    expect(worktreeGroup?.directory).toBe('/workspace/.wt/alpha');
    expect(collectIds(worktreeGroup?.sessions ?? [])).toEqual(['sub']);
    expect(collectIds(groups.find((group) => group.isMain)?.sessions ?? [])).toEqual([]);
  });

  test('uses the row-local descendant snapshot for archive and hard-delete actions', async () => {
    type ActionsCapture = { handleDeleteSession?: ReturnType<typeof useSessionActions>['handleDeleteSession'] };
    const state: ActionsCapture = {};
    const Harness = () => {
      state.handleDeleteSession = useSessionActions({
        mobileVariant: false,
        allowReselect: false,
        resetSessionSearch: () => undefined,
        descendantIds: ['active-child', 'archived-child'],
        showDeletionDialog: false,
        setDeleteSessionConfirm: () => undefined,
        deleteSessionConfirm: null,
        setEditingId: () => undefined,
        setEditingRowKey: () => undefined,
        editingSessionId: 'root',
        editingOccurrenceKey: 'project:session:root',
        setEditTitle: () => undefined,
        editingId: null,
        editTitle: '',
      }).handleDeleteSession;
      return null;
    };

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    const handleDeleteSession = state.handleDeleteSession;
    if (!handleDeleteSession) throw new Error('session actions callback was not mounted');

    handleDeleteSession(session('root'));
    handleDeleteSession(session('root'), { hardDelete: true });
  });

  test('keeps active unknown-directory sessions in their resolved project root group', () => {
    type GroupingCapture = { buildGroupedSessions?: ReturnType<typeof useSessionGrouping>['buildGroupedSessions'] };
    const state: GroupingCapture = {};
    const restored = { ...session('restored'), directory: '/deleted/worktree', time: { created: 1, updated: 1 } };
    const ownership = createSessionOwnershipIndex(
      [restored],
      [{ id: 'configured-workspace', normalizedPath: '/workspace' }],
      new Map(),
      false,
      [],
      [{ id: 'project', worktree: '/workspace' }],
    );
    const Harness = () => {
      state.buildGroupedSessions = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata: new Map(),
        pinnedSessionIds: new Set(),
        sessionOrderRanks: new Map(),
        gitBranches: new Map(),
        isVSCode: false,
        worktreeSortOrder: 'recent' as const,
        sessionOwners: ownership.bySessionId,
      }).buildGroupedSessions;
      return null;
    };

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    const buildGroupedSessions = state.buildGroupedSessions;
    if (!buildGroupedSessions) throw new Error('grouping callback was not mounted');

    const groups = buildGroupedSessions([restored], '/workspace', [], null, false);

    expect(groups.find((group) => group.isMain)?.sessions.map((node) => node.session.id)).toEqual(['restored']);
    expect(groups.some((group) => group.isArchivedBucket)).toBe(false);
  });

  test('shows subsessions only nested under an active parent, never in the archive or as rows of their own', () => {
    type GroupingCapture = { buildGroupedSessions?: ReturnType<typeof useSessionGrouping>['buildGroupedSessions'] };
    const state: GroupingCapture = {};
    const Harness = () => {
      state.buildGroupedSessions = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata: new Map(),
        pinnedSessionIds: new Set(),
        sessionOrderRanks: new Map(),
        gitBranches: new Map(),
        isVSCode: false,
        worktreeSortOrder: 'recent' as const,
      }).buildGroupedSessions;
      return null;
    };
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    const buildGroupedSessions = state.buildGroupedSessions;
    if (!buildGroupedSessions) throw new Error('grouping callback was not mounted');

    const archived = (value: Session): Session => ({ ...value, time: { ...value.time, archived: 2 } });
    const groups = buildGroupedSessions(
      [
        session('active-parent'),
        session('active-child', 'active-parent'),
        session('active-grandchild', 'active-child'),
        archived(session('archived-child-of-active', 'active-parent')),
        archived(session('archived-parent')),
        archived(session('archived-child', 'archived-parent')),
        session('live-child-of-archived', 'archived-parent'),
        // "Archive all" archives roots only, so whole live subtrees sit under one.
        session('live-grandchild-of-archived', 'live-child-of-archived'),
        session('live-great-grandchild-of-archived', 'live-grandchild-of-archived'),
        session('child-of-unloaded', 'not-loaded'),
      ],
      '/workspace',
      [],
      null,
      false,
    );

    const rootGroup = groups.find((group) => group.isMain);
    const archiveGroup = groups.find((group) => group.isArchivedBucket);
    expect(rootGroup?.sessions.map((node) => node.session.id)).toEqual(['active-parent', 'child-of-unloaded']);
    expect(collectIds(rootGroup?.sessions ?? [])).toEqual(['active-parent', 'active-child', 'active-grandchild', 'child-of-unloaded']);
    expect(collectIds(archiveGroup?.sessions ?? [])).toEqual(['archived-parent']);
  });

  type Grouping = ReturnType<typeof useSessionGrouping>['buildGroupedSessions'];
  const renderGrouping = (args: Partial<Parameters<typeof useSessionGrouping>[0]>): Grouping => {
    const state: { build?: Grouping } = {};
    const Harness = () => {
      state.build = useSessionGrouping({
        homeDirectory: null,
        worktreeMetadata: new Map(),
        pinnedSessionIds: new Set(),
        sessionOrderRanks: new Map(),
        gitBranches: new Map(),
        isVSCode: false,
        worktreeSortOrder: 'recent',
        ...args,
      }).buildGroupedSessions;
      return null;
    };
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    if (!state.build) throw new Error('grouping callback was not mounted');
    return state.build;
  };

  test('keeps a worktree row named while a rebase leaves its HEAD detached', () => {
    const alpha: WorktreeMetadata = {
      source: 'sdk', name: 'alpha', path: '/workspace/.wt/alpha', projectDirectory: '/workspace', branch: '', label: 'alpha',
    };
    const build = renderGrouping({ gitBranches: new Map([['/workspace/.wt/alpha', 'HEAD']]) });

    const worktreeGroup = build([], '/workspace', [alpha], null, true).find((group) => group.worktree);

    expect(worktreeGroup).toMatchObject({ label: 'alpha', branch: null });
  });

  test('lists machine checkout sessions among the project root sessions and a machine worktree as a worktree beside them', () => {
    const island = 'a1b2c3d4e5f6';
    const machineRoot = `/nodes/${island}/home/me/app`;
    const machineWorktree = `/nodes/${island}/home/me/.wt/app-fix`;
    const unmatchedCheckout = `/nodes/${island}/home/me/other`;
    const records = [
      { ...session('local'), directory: '/workspace' },
      { ...session('on-island'), directory: machineRoot, projectID: 'oc-app' },
      { ...session('island-fix'), directory: machineWorktree, projectID: 'oc-app' },
      { ...session('other-project'), directory: unmatchedCheckout, projectID: 'oc-other' },
    ];
    const project = { id: 'workspace', normalizedPath: '/workspace' };
    const machineWorks = machineWorksOf(new Map([[island, {
      id: island, name: 'island', state: 'complete', reach: 'online', route: 'ssh', serverId: null, slots: null, conflicts: 0, chatsRoots: [],
      projects: [
        { directory: machineRoot, path: '/home/me/app', name: 'app', identity: null, hubProjectDirectory: '/closed-clone', hubProjectDirectories: ['/workspace'], worktrees: [machineWorktree, `${machineRoot}/old`], worktreeDetails: [{ directory: machineWorktree, branch: 'fix', title: 'My fix' }], chosenWorktrees: [] },
        { directory: unmatchedCheckout, path: '/home/me/other', name: 'other', identity: null, hubProjectDirectory: null, hubProjectDirectories: [], worktrees: [], chosenWorktrees: [] },
      ],
    }]]), new Set([project.normalizedPath]));
    const ownership = createSessionOwnershipIndex(records, [project], new Map(), false, [], [], [], undefined, machineWorks.ownership);
    const build = renderGrouping({
      sessionOwners: ownership.bySessionId,
      machineWorksByProject: machineWorks.worksByProject,
      machineWorktrees: machineWorks.worktrees,
      machineNames: new Map([[island, 'island']]),
    });

    const groups = build(ownership.sessionsByProject.get(project.id) ?? [], project.normalizedPath, [], null, true);

    expect(groups.map((group) => [group.label, group.machine?.name ?? null, collectIds(group.sessions)])).toEqual([
      ['project root', null, ['local', 'on-island']],
      ['app-fix · Machine: island', 'island', ['island-fix']],
    ]);
    // The checkout's folders and its load failure belong to the project's root group now.
    expect(groups.find((group) => group.directory === machineWorktree)?.worktree).toMatchObject({ projectDirectory: machineRoot, branch: 'fix', title: 'My fix' });
    expect(machineWorks.worktrees.has(`${machineRoot}/old`)).toBe(false);
    expect(groups[0]?.folderScopes).toEqual([{ scopeKey: '/workspace', directory: '/workspace' }, { scopeKey: machineRoot, directory: machineRoot }]);
  });

  test('resolves worktree metadata for a child session living in another registered project worktree', () => {
    const lead = session('lead');
    const foreignChild = { ...session('foreign-child', 'lead'), directory: '/other/.wt/docs' };
    const foreignWorktree: WorktreeMetadata = {
      source: 'sdk', name: 'docs', path: '/other/.wt/docs', projectDirectory: '/other', branch: 'docs/refresh', label: 'docs/refresh',
    };
    const build = renderGrouping({ allWorktreeByPath: new Map([['/other/.wt/docs', { meta: foreignWorktree }]]) });

    const groups = build([lead, foreignChild], '/workspace', [], 'main', true);
    const childNode = groups.find((group) => group.isMain)?.sessions[0]?.children[0];

    expect(childNode?.session.id).toBe('foreign-child');
    expect(childNode?.worktree).toBe(foreignWorktree);
  });

  test('a session in a checkout registered inside a worktree does not take that worktree', () => {
    const lead = session('lead');
    const worker = { ...session('worker', 'lead'), directory: '/wt/feat/tools' };
    const sameWorktree = { ...session('same', 'lead'), directory: '/wt/feat/src' };
    const feat: WorktreeMetadata = { source: 'sdk', name: 'feat', path: '/wt/feat', projectDirectory: '/workspace', branch: 'feat', label: 'feat' };
    const build = renderGrouping({
      sessionOwners: new Map([
        ['lead', { scopeDirectory: '/workspace' }], ['same', { scopeDirectory: '/wt/feat' }], ['worker', { scopeDirectory: '/wt/feat/tools' }],
      ]),
      allWorktreeByPath: new Map([['/wt/feat', { meta: feat }]]),
    });

    const groups = build([lead, worker, sameWorktree], '/workspace', [feat], 'main', true);
    const children = groups.find((group) => group.isMain)?.sessions[0]?.children ?? [];

    expect(Object.fromEntries(children.map((child) => [child.session.id, child.worktree]))).toEqual({ worker: null, same: feat });
  });
});
