import React from 'react';
import type { SessionNode } from '../types';
import { collectOpenTurnSessionIds, useGlobalSessionStatusStore } from '@/sync/global-session-status';
import { useGlobalBlockingRequestsStore } from '@/sync/global-blocking-requests';
import { useBackgroundShellsStore } from '@/sync/background-shells';
import { useBackgroundImagesStore } from '@/sync/background-images';
import { useWorkflowActivityStore } from '@/sync/workflow-activity';
import { usePrWatchStore } from '@/sync/pr-watch';
import { useExtensionWaitsStore } from '@/sync/extension-waits';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { isSessionUnread } from '@/sync/session-unread';
import { getBtwSessionID } from '@/lib/sessionBtwMetadata';

export type CollapsedActivityState = 'permission' | 'form' | 'failed' | 'active' | 'unread' | null;

const EMPTY_IDS: ReadonlySet<string> = new Set();

const mergeCollapsedActivityStates = (
  current: CollapsedActivityState,
  next: CollapsedActivityState,
): CollapsedActivityState => {
  if (current === 'active' || next === 'active') return 'active';
  if (current === 'unread' || next === 'unread') return 'unread';
  return null;
};

const getSessionNodeActivityState = (
  node: SessionNode,
  activeSessionIds: Set<string>,
  unreadSessionIds: Set<string>,
  includeUnreadSubtasks: boolean,
): CollapsedActivityState => {
  if (activeSessionIds.has(node.session.id)) return 'active';

  let state: CollapsedActivityState = null;
  if (unreadSessionIds.has(node.session.id) && (includeUnreadSubtasks || !node.session.parentID)) state = 'unread';

  for (const child of node.children) {
    state = mergeCollapsedActivityStates(
      state,
      getSessionNodeActivityState(child, activeSessionIds, unreadSessionIds, includeUnreadSubtasks),
    );
    if (state === 'active') return state;
  }

  return state;
};

export const getSessionNodesActivityState = (
  nodes: SessionNode[],
  activeSessionIds: Set<string>,
  unreadSessionIds: Set<string>,
  includeUnreadSubtasks: boolean,
): CollapsedActivityState => {
  let state: CollapsedActivityState = null;
  for (const node of nodes) {
    state = mergeCollapsedActivityStates(
      state,
      getSessionNodeActivityState(node, activeSessionIds, unreadSessionIds, includeUnreadSubtasks),
    );
    if (state === 'active') return state;
  }
  return state;
};

type SessionActivityProps = {
  nodes: readonly SessionNode[];
  // Sessions not present as nodes whose pending requests still count, such as
  // the hidden subagents of timeline rows.
  blockingSessionIds?: readonly string[];
  includeUnreadSubtasks: boolean;
};

const collectActivityIds = (nodes: readonly SessionNode[], includeUnreadSubtasks: boolean) => {
  const active = new Set<string>();
  const unread = new Set<string>();
  const openTurnCandidates = new Set<string>();
  const linkedOwners = new Map<string, string>();
  const visit = (node: SessionNode, isSubtask: boolean): void => {
    const sessionId = node.session.id;
    active.add(sessionId);
    openTurnCandidates.add(sessionId);
    const linkedSessionId = getBtwSessionID(node.session);
    if (linkedSessionId && linkedSessionId !== sessionId) {
      openTurnCandidates.add(linkedSessionId);
      linkedOwners.set(linkedSessionId, sessionId);
    }
    if (!isSubtask || includeUnreadSubtasks) unread.add(sessionId);
    node.children.forEach((child) => visit(child, true));
  };
  nodes.forEach((node) => visit(node, false));
  return { active, unread, openTurnCandidates, linkedOwners };
};

const splitOpenTurnKeys = (keys: readonly string[]): string[] => keys.flatMap((key) => (key ? key.split('\n') : []));

const openTurnKeyWithin = (sessionIds: ReadonlySet<string>, candidates: Iterable<string>, earlierKeys: readonly string[]): string => {
  const earlier = new Set(splitOpenTurnKeys(earlierKeys));
  return [...collectOpenTurnSessionIds(EMPTY_IDS, [candidates])]
    .filter((sessionId) => sessionIds.has(sessionId) && !earlier.has(sessionId))
    .sort()
    .join('\n');
};

export const useCollapsedSessionActivityState = ({
  nodes,
  blockingSessionIds,
  includeUnreadSubtasks,
  enabled = true,
}: SessionActivityProps & { enabled?: boolean }): CollapsedActivityState => {
  const ids = React.useMemo(() => collectActivityIds(enabled ? nodes : [], includeUnreadSubtasks), [enabled, includeUnreadSubtasks, nodes]);
  const blockingIds = React.useMemo(
    () => (blockingSessionIds && blockingSessionIds.length > 0 ? new Set([...ids.active, ...blockingSessionIds]) : ids.active),
    [blockingSessionIds, ids.active],
  );
  const activeOpen = useGlobalSessionStatusStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.activeSessionIds, []) : ''
  ), [enabled, ids.openTurnCandidates]));
  const workflowOpen = useWorkflowActivityStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.runningSessionIds, [activeOpen]) : ''
  ), [activeOpen, enabled, ids.openTurnCandidates]));
  const shellOpen = useBackgroundShellsStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.sessionIds, [activeOpen, workflowOpen]) : ''
  ), [activeOpen, enabled, ids.openTurnCandidates, workflowOpen]));
  const imageOpen = useBackgroundImagesStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.sessionIds, [activeOpen, workflowOpen, shellOpen]) : ''
  ), [activeOpen, enabled, ids.openTurnCandidates, shellOpen, workflowOpen]));
  const prWatchOpen = usePrWatchStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.bySession.keys(), [activeOpen, workflowOpen, shellOpen, imageOpen]) : ''
  ), [activeOpen, enabled, ids.openTurnCandidates, imageOpen, shellOpen, workflowOpen]));
  const extensionWaitOpen = useExtensionWaitsStore(React.useCallback((state) => (
    enabled ? openTurnKeyWithin(ids.openTurnCandidates, state.bySession.keys(), [activeOpen, workflowOpen, shellOpen, imageOpen, prWatchOpen]) : ''
  ), [activeOpen, enabled, ids.openTurnCandidates, imageOpen, prWatchOpen, shellOpen, workflowOpen]));
  const openTurnIds = React.useMemo(
    () => new Set(splitOpenTurnKeys([activeOpen, workflowOpen, shellOpen, imageOpen, prWatchOpen, extensionWaitOpen])
      .map((sessionId) => ids.linkedOwners.get(sessionId) ?? sessionId)),
    [activeOpen, extensionWaitOpen, ids.linkedOwners, imageOpen, prWatchOpen, shellOpen, workflowOpen],
  );
  const running: CollapsedActivityState = openTurnIds.size > 0 ? 'active' : null;
  const outcome = useGlobalSessionsStore(React.useCallback((state): CollapsedActivityState => {
    if (!enabled) return null;
    let unread: CollapsedActivityState = null;
    for (const sessionId of ids.unread) {
      const session = state.entityById.get(sessionId);
      if (session?.outcome === 'failed' && !openTurnIds.has(sessionId)) return 'failed';
      if (isSessionUnread(session)) unread = 'unread';
    }
    return unread;
  }, [enabled, ids.unread, openTurnIds]));
  const blocked = useGlobalBlockingRequestsStore(React.useCallback((state): CollapsedActivityState => {
    if (!enabled) return null;
    let result: CollapsedActivityState = null;
    for (const sessionId of blockingIds) {
      const pending = state.bySession.get(sessionId);
      if (!pending) continue;
      if (pending.permissions.length > 0) return 'permission';
      // A page that waits for the user's answer blocks the agent like a form.
      if (pending.forms.length > 0 || pending.pages.length > 0) result = 'form';
    }
    return result;
  }, [enabled, blockingIds]));
  return blocked ?? (outcome === 'failed' ? 'failed' : null) ?? running ?? outcome;
};
