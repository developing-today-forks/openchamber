import type { Session } from "@/lib/opencode/model"
import { resolveGlobalSessionDirectory } from "@/stores/globalSessionStructure"
import { isOperatorChildSession } from "@/lib/sessionOperatorChild"
import { isWorkflowAgentSession } from "@/lib/sessionWorkflowMetadata"

type BlockingRequest = { id: string }

/** The record of a session, or nothing when none is held. */
export type SessionLookup = (sessionID: string) => Session | undefined

export const blockingRequestKey = (sessionID: string, requestID: string): string => `${sessionID}\0${requestID}`

const NO_CHILDREN: readonly Session[] = []

const childrenByParentCache = new WeakMap<readonly Session[], ReadonlyMap<string, readonly Session[]>>()

const readChildrenByParent = (sessions: readonly Session[]): ReadonlyMap<string, readonly Session[]> => {
  const cached = childrenByParentCache.get(sessions)
  if (cached) return cached
  const childrenByParent = new Map<string, Session[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const list = childrenByParent.get(session.parentID)
    if (list) list.push(session)
    else childrenByParent.set(session.parentID, [session])
  }
  childrenByParentCache.set(sessions, childrenByParent)
  return childrenByParent
}

export const readChildSessions = (sessions: readonly Session[], parentId: string): readonly Session[] => (
  readChildrenByParent(sessions).get(parentId) ?? NO_CHILDREN
)

export const computeSubtreeIds = (
  sessions: readonly Session[],
  rootId: string,
  includeChild?: (session: Session) => boolean,
): Set<string> => {
  const childrenByParent = readChildrenByParent(sessions)
  const ids = new Set<string>([rootId])
  const queue = [rootId]
  for (const id of queue) {
    const children = childrenByParent.get(id)
    if (!children) continue
    for (const child of children) {
      if (ids.has(child.id)) continue
      if (includeChild && !includeChild(child)) continue
      ids.add(child.id)
      queue.push(child.id)
    }
  }
  return ids
}

export const isSendDismissableChild = (session: Session): boolean => (
  !isOperatorChildSession(session) && !isWorkflowAgentSession(session)
)

export const computeSendDismissableSubtreeIds = (sessions: readonly Session[], rootId: string): Set<string> => (
  computeSubtreeIds(sessions, rootId, isSendDismissableChild)
)

export function createRequestAncestry(
  rootID: string,
  findSession: (id: string) => Session | undefined,
  includeChild?: (session: Session) => boolean,
) {
  const results = new Map<string, boolean>()
  return {
    clear: () => results.clear(),
    contains: (id: string) => {
      const cached = results.get(id)
      if (cached !== undefined) return cached
      const visited = new Set<string>()
      let cursor: string | undefined = id
      while (cursor && cursor !== rootID && !visited.has(cursor)) {
        visited.add(cursor)
        const session = findSession(cursor)
        if (!session || (includeChild && !includeChild(session))) break
        cursor = session.parentID
      }
      const inside = cursor === rootID
      results.set(id, inside)
      return inside
    },
  }
}

/**
 * That session, then each ancestor above it that runs in the same directory,
 * nearest first. The walk stops before an ancestor in another directory and at
 * a parent `lookup` holds no record of. Alerts about a request open the last
 * one, so the reader lands in the directory the request is answered in.
 */
export const blockingRequestLineage = (sessionID: string, lookup: SessionLookup): string[] => {
  const lineage = [sessionID]
  const asking = lookup(sessionID)
  const directory = asking ? resolveGlobalSessionDirectory(asking) : null
  if (!asking || directory === null) return lineage
  for (
    let parent = asking.parentID ? lookup(asking.parentID) : undefined;
    parent && !lineage.includes(parent.id) && resolveGlobalSessionDirectory(parent) === directory;
    parent = parent.parentID ? lookup(parent.parentID) : undefined
  ) {
    lineage.push(parent.id)
  }
  return lineage
}

/** The request comes from a subagent below the viewed session, at any depth and in any directory, as the dock collects it. */
export const isSubagentRequest = (requestSessionId: string, viewedSessionId: string | null, lookup: SessionLookup): boolean => (
  viewedSessionId !== null
  && requestSessionId !== viewedSessionId
  && createRequestAncestry(viewedSessionId, lookup).contains(requestSessionId)
)

export const areRequestArraysReferentiallyEqual = <T extends BlockingRequest>(left: T[], right: T[]): boolean => {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/** The requests of the named sessions, in that order, each once. */
export function collectScopedBlockingRequests<T extends BlockingRequest>(
  sessionIDs: Iterable<string>,
  requestsBySession: Record<string, T[] | undefined>,
  empty: T[],
): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const id of sessionIDs) {
    const entries = requestsBySession[id]
    if (!entries) continue
    for (const entry of entries) {
      const key = blockingRequestKey(id, entry.id)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(entry)
    }
  }

  return result.length === 0 ? empty : result
}
