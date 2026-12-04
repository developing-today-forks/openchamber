import { afterEach, beforeEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { I18nProvider } from '@/lib/i18n';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { ChildStoreManager } from '@/sync/child-store';
import { SessionMessageLoader } from '@/sync/session-message-loader';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { setSyncRefs } from '@/sync/sync-refs';
import { SyncRuntimeContext, type OpenCodeClient, type SyncRuntime } from '@/sync/sync-runtime-context';
import type { SessionNode } from '../types';
import { SessionNodeItem, type SessionNodeItemProps } from './SessionNodeItem';

const node: SessionNode = {
  session: {
    id: 'ses_open', projectID: 'project-a', title: 'Ship the release',
    directory: '/project-a', cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  },
  children: [],
  worktree: null,
};

const noop = () => undefined;
const rowProps: SessionNodeItemProps = {
  node, projectId: 'project-a', folderOwnerKey: 'project-a', groupDirectory: '/project-a',
  pinnedSessionIds: new Set(), expandedParents: new Set(),
  hasSessionSearchQuery: false, normalizedSessionSearchQuery: '', notifyOnSubtasks: false,
  editingId: null, editingRowKey: null, editTitle: '', openSidebarMenuKey: null,
  setEditingId: noop, setEditingRowKey: noop, setEditTitle: noop,
  handleSaveEdit: noop, handleCancelEdit: noop, toggleParent: noop,
  handleSessionSelect: noop, handleSessionDoubleClick: noop, handleCopySessionId: noop,
  setOpenSidebarMenuKey: noop, createFolderAndStartRename: () => null,
  handleDeleteSession: noop, handleRestoreSession: noop,
  startSessionWorktreeMenuLoad: () => ({ cachedTargets: [], refreshTargets: Promise.resolve([]) }),
  mobileVariant: false, alwaysShowActions: false,
  subtreeContainsEditing: new Set(), menuOpenSessionId: null, nodeStructureKey: '',
};

const childStores = new ChildStoreManager();
// SAFETY: rendering the row reads directory stores only; no SDK call is reached.
setSyncRefs({} as never, childStores, '');
const runtime: SyncRuntime = {
  runtimeKey: 'server-test',
  childStores,
  messageLoader: new SessionMessageLoader(childStores, {
    sdk: { getSessionMessages: async () => ({ items: [], cursor: {} }) },
    runtimeKey: 'server-test',
  }),
  // SAFETY: no row hook calls the SDK in this test.
  sdk: {} as OpenCodeClient,
  currentDirectory: { get: () => '/project-a', subscribe: () => () => undefined },
};

let win: Window;
let root: Root;
let host: HTMLElement;
const descriptors = new Map<string, PropertyDescriptor | undefined>();
const originalProjects = useProjectsStore.getState();
const originalSessionUI = useSessionUIStore.getState();
const originalUI = useUIStore.getState();

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  const globals = {
    window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage,
    Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement,
    HTMLIFrameElement: win.HTMLIFrameElement, Event: win.Event, MouseEvent: win.MouseEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    ResizeObserver: win.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const key of Object.keys(globals)) descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, globals);
  useProjectsStore.setState({ projects: [{ id: 'project-a', path: '/project-a' }] });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useProjectsStore.setState(originalProjects, true);
  useSessionUIStore.setState(originalSessionUI, true);
  useUIStore.setState(originalUI, true);
  await win.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test('a page over the chat takes the selection from the open session, and closing it gives it back', async () => {
  await act(async () => root.render(
    <I18nProvider>
      <SyncRuntimeContext.Provider value={runtime}>
        <SessionNodeItem {...rowProps} />
      </SyncRuntimeContext.Provider>
    </I18nProvider>,
  ));
  const row = () => host.querySelector('[data-session-row]');
  await act(async () => useSessionUIStore.setState({ currentSessionId: 'ses_open' }));
  for (const openPage of [
    () => useUIStore.getState().setRunOverviewKey('run-a'),
    () => useUIStore.getState().setOpenGuestPage('hello-kit'),
    () => useUIStore.getState().setArchivePageOpen(true),
    () => useUIStore.getState().setUsageStatsPageOpen(true),
    () => useUIStore.getState().setScheduledTasksDialogOpen(true),
    () => useUIStore.getState().setSourceBoardOpen(true),
  ]) {
    expect(row()?.getAttribute('aria-current')).toBe('page');
    await act(async () => openPage());
    expect(row()?.getAttribute('aria-current')).toBeNull();
    expect(row()?.className).not.toContain('bg-interactive-selection');
    await act(async () => useUIStore.getState().closeMainSurfaces());
  }
  expect(row()?.getAttribute('aria-current')).toBe('page');
  expect(row()?.className).toContain('bg-interactive-selection');
});
