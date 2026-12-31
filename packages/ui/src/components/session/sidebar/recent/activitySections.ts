import type { Session } from '@/lib/opencode/model';
import { isChatDirectoryPath } from '@/lib/chatDirectories';
import { normalizePath } from '@/lib/pathNormalization';
import type { WorktreeMetadata } from '@/types/worktree';
import type { RowPlace, SessionNode } from '../types';
import { findPrefixWorktreeEntry, isInsideWorktreeCheckout } from '../worktreeIndex';
import type { SidebarSessionLocation } from './sessionLocation';

type SidebarActivityItem = {
  node: SessionNode;
  projectId: string | null;
  groupDirectory: string | null;
  secondaryMeta: { projectLabel?: string | null; branchLabel?: string | null; machineName?: string | null; place?: RowPlace | null } | null;
  getSecondaryMeta?: (sessionId: string) => SidebarActivityItem['secondaryMeta'];
};

// The timeline and In work filter their own lists with the sidebar's rule:
// an exact `ses_` id, otherwise a case-insensitive title match.
const matchesSidebarSessionQuery = (session: Session, query: string): boolean => {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return true;
  if (normalizedQuery.startsWith('ses_')) return session.id.toLowerCase() === normalizedQuery;
  const title = typeof session.title === 'string' ? session.title.toLowerCase() : '';
  return title.includes(query);
};

/**
 * The part of a tree a search shows: a matching session with everything under
 * it, otherwise only the branches that lead to a match, as project groups
 * filter theirs. Null when nothing in the tree matches.
 */
export const pruneSessionTreeForSidebarQuery = (node: SessionNode, query: string): SessionNode | null => {
  if (matchesSidebarSessionQuery(node.session, query)) return node;
  const children = node.children.flatMap((child) => {
    const pruned = pruneSessionTreeForSidebarQuery(child, query);
    return pruned ? [pruned] : [];
  });
  return children.length > 0 ? { ...node, children } : null;
};

/** Sessions in a tree that answer the query themselves, ancestors kept only as context excluded. */
export const countSessionTreeQueryMatches = (node: SessionNode, query: string): number => (
  (matchesSidebarSessionQuery(node.session, query) ? 1 : 0)
  + node.children.reduce((total, child) => total + countSessionTreeQueryMatches(child, query), 0)
);

/**
 * The Pinned or In work sessions a search lists, with the matches each one
 * counts. Tree (`'tree'`) looks through the whole session tree, since its
 * one-line rows open to the match and search lists these sessions nowhere
 * else. List (`'session'`) matches the session
 * itself, as its project lists do, since its flat rows cannot show the
 * subsession that matched.
 */
export const matchZoneSessionsForSidebarQuery = (
  zone: readonly Session[],
  getTree: (session: Session) => SessionNode,
  query: string,
  scope: 'tree' | 'session',
) => {
  const matchCountById = new Map<string, number>();
  if (!query) return { sessions: [...zone], matchCountById };
  const sessions = zone.filter((session) => {
    const matches = scope === 'tree'
      ? countSessionTreeQueryMatches(getTree(session), query)
      : Number(matchesSidebarSessionQuery(session, query));
    if (matches > 0) matchCountById.set(session.id, matches);
    return matches > 0;
  });
  return { sessions, matchCountById };
};

export const collectActiveZoneLocationSessions = (
  roots: readonly Session[],
  childrenMap: ReadonlyMap<string, readonly Session[]>,
): Session[] => {
  const result: Session[] = [];
  const seen = new Set<string>();
  const visit = (entry: Session): void => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    if (!isChatDirectoryPath(entry.directory)) result.push(entry);
    for (const child of childrenMap.get(entry.id) ?? []) {
      if (!child.time?.archived) visit(child);
    }
  };
  for (const root of roots) visit(root);
  return result;
};

export const resolveWorktreeFromIndex = (
  session: Session,
  worktreeMetadata: ReadonlyMap<string, WorktreeMetadata>,
  allWorktreeByPath: ReadonlyMap<string, { meta: WorktreeMetadata }>,
  ownerBySessionId: ReadonlyMap<string, { scopeDirectory: string }>,
): WorktreeMetadata | null => {
  const meta = worktreeMetadata.get(session.id);
  if (meta) return meta;
  const directory = normalizePath(session.directory ?? null);
  const worktree = directory ? findPrefixWorktreeEntry(directory, allWorktreeByPath)?.meta ?? null : null;
  return worktree && isInsideWorktreeCheckout(worktree, ownerBySessionId.get(session.id)?.scopeDirectory) ? worktree : null;
};

const toSecondaryMeta = (location: SidebarSessionLocation | null): SidebarActivityItem['secondaryMeta'] => ({
  projectLabel: location?.projectLabel ?? null,
  branchLabel: location?.branchLabel ?? null,
  machineName: location?.machineName ?? null,
  place: location?.place ?? null,
});

// Timeline lists every non-archived root project session as one flat zone.
// Ordering, membership, and branch/project metadata are resolved by the
// caller; this projection only applies the search filter and shapes rows.
export const deriveTimelineActivityItems = ({
  sessions,
  getSessionLocation,
  getSessionNode,
  query = '',
}: {
  sessions: readonly Session[];
  getSessionLocation: (sessionId: string) => SidebarSessionLocation | null;
  getSessionNode: (session: Session) => SessionNode;
  query?: string;
}): SidebarActivityItem[] => {
  const getSecondaryMeta = (sessionId: string): SidebarActivityItem['secondaryMeta'] => {
    const location = getSessionLocation(sessionId);
    return location ? toSecondaryMeta(location) : null;
  };
  return sessions.flatMap((session) => {
    if (!matchesSidebarSessionQuery(session, query)) return [];
    const location = getSessionLocation(session.id);
    return [{
      node: getSessionNode(session),
      projectId: location?.projectId ?? null,
      groupDirectory: location?.groupDirectory ?? session.directory ?? null,
      secondaryMeta: toSecondaryMeta(location),
      getSecondaryMeta,
    }];
  });
};
