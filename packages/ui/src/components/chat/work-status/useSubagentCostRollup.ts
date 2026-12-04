import React from 'react';
import type { Session } from '@/lib/opencode/model';
import { useShallow } from 'zustand/react/shallow';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { readSessionCostTree, useDeferredGlobalUpdates } from '@/sync/session-event-router';
import { useAllLiveSessions, useSyncRuntime } from '@/sync/sync-context';
import { computeSubtreeCost, type SessionTree } from './subagentCost';

export type SubagentCostRollup = {
  totalCost: number | null;
  ownCost: number;
  subagentCost: number;
  subagentCount: number;
};

const EMPTY_ROLLUP: SubagentCostRollup = {
  totalCost: null,
  ownCost: 0,
  subagentCost: 0,
  subagentCount: 0,
};

function countDescendants(id: string, tree: SessionTree, visited: Set<string>): number {
  if (visited.has(id)) return 0;
  visited.add(id);
  let count = 0;
  for (const childId of tree.childIdsOf(id) ?? []) {
    // A child that is already visited closes a parent cycle; it is counted at
    // its first visit, not again here.
    if (visited.has(childId)) continue;
    count += 1 + countDescendants(childId, tree, visited);
  }
  return count;
}

export function computeRollup(tree: SessionTree, sessionId: string | null): SubagentCostRollup {
  if (!sessionId || !tree.readSession(sessionId)) return EMPTY_ROLLUP;

  const totalCost = computeSubtreeCost(sessionId, tree);

  // One visited set, seeded with the root, is shared across the per-child
  // walks: a fresh set per child lets a walk climb back through a parent
  // cycle and count the root's own cost as subagent spend.
  const visited = new Set<string>([sessionId]);
  const subagentCost = (tree.childIdsOf(sessionId) ?? [])
    .reduce((sum, childId) => sum + computeSubtreeCost(childId, tree, visited), 0);

  const ownCost = totalCost - subagentCost;
  const subagentCount = countDescendants(sessionId, tree, new Set());

  return { totalCost, ownCost, subagentCost, subagentCount };
}

const NO_SESSIONS: Session[] = [];

export function mergeListedChildSession(live: Session, listed: Session): Session {
  const agent = live.agent ?? listed.agent;
  const model = live.model ?? listed.model;
  const listedTitle = listed.title?.trim();
  const liveTitle = live.title?.trim();
  const useListedTitle = Boolean(listedTitle) && (!liveTitle || (listed.time?.updated ?? 0) > (live.time?.updated ?? 0));
  const title = useListedTitle ? listed.title : live.title;
  if (agent === live.agent && model === live.model && title === live.title) return live;
  return { ...live, agent, model, title };
}

export function useSessionsWithListedChildren(sessionId: string | null): Session[] {
  const liveSessions = useAllLiveSessions();
  const listedChildren = useGlobalSessionsStore(useShallow((state) => {
    const childIds = sessionId ? state.structure.activeChildrenByParentId.get(sessionId) : undefined;
    if (!childIds) return NO_SESSIONS;
    return childIds.flatMap((id) => {
      const child = state.entityById.get(id);
      return child ? [child] : [];
    });
  }));
  return React.useMemo(() => {
    if (listedChildren.length === 0) return liveSessions;
    const listedById = new Map(listedChildren.map((child) => [child.id, child]));
    const merged = liveSessions.map((session) => {
      const listed = listedById.get(session.id);
      if (!listed) return session;
      listedById.delete(session.id);
      return mergeListedChildSession(session, listed);
    });
    return [...merged, ...listedById.values()];
  }, [listedChildren, liveSessions]);
}

type SessionSlices = ReadonlyArray<readonly [string, readonly Session[]]>;

const sameSlices = (left: SessionSlices, right: SessionSlices): boolean => (
  left.length === right.length
  && left.every(([directory, sessions], index) => right[index][0] === directory && right[index][1] === sessions)
);

function useDirectorySessionSlices(): SessionSlices {
  const { childStores } = useSyncRuntime();
  const cacheRef = React.useRef<SessionSlices | null>(null);
  const getSnapshot = React.useCallback(() => {
    const next = Array.from(childStores.children, ([directory, store]) => [directory, store.getState().session] as const);
    const cached = cacheRef.current;
    if (cached && sameSlices(cached, next)) return cached;
    cacheRef.current = next;
    return next;
  }, [childStores]);
  const subscribe = React.useCallback(
    (notify: () => void) => childStores.subscribeAllSelected((state) => state.session, notify),
    [childStores],
  );
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useSessionCostTree(): SessionTree {
  const entityById = useGlobalSessionsStore((state) => state.entityById);
  const structure = useGlobalSessionsStore((state) => state.structure);
  const deferred = useDeferredGlobalUpdates();
  const slices = useDirectorySessionSlices();
  return React.useMemo(
    () => readSessionCostTree({ entityById, structure }, deferred, slices),
    [deferred, entityById, slices, structure],
  );
}

export function useSubagentCostRollup(sessionId: string | null): SubagentCostRollup {
  const tree = useSessionCostTree();
  return React.useMemo(() => computeRollup(tree, sessionId), [tree, sessionId]);
}
