import type { StoreApi } from "zustand"
import { type SessionMaterializationReason } from "./event-reducer"
import { ChildStoreManager, type DirectoryStore } from "./child-store"
import { runBackgroundNetworkTask } from "@/lib/background-network"
import { retry } from "./retry"
import { hasPromptInFlight } from "./prompts-in-flight"
import { stripSessionDiffSnapshots } from "./sanitize"
import { upsertSessionRecord } from "./session-records"
import { syncDebug } from "./debug"
import { opencodeClient } from "@/lib/opencode/client"
import { serverCapabilities } from "@/lib/opencode/server-capabilities"
import { isDirectoryOffline } from "@/lib/locations/liveness"
import { upstreamKeyOf, upstreamRootDirectory, type UpstreamKey } from "@/lib/locations/location"
import { resolveGlobalSessionDirectory, useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"
import type { SyncEvent } from "@/lib/opencode/events"
import { applyGlobalSessionStatusEvents, buildActiveListReconcileEvents, reconcileGlobalSessionStatusWithActive, useGlobalSessionStatusStore, watchGlobalSessionStatusWrites } from "./global-session-status"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { getImperativeSessionMessageLoader, type SessionMessageLoader } from "./session-message-loader"
import { type EventRoutingIndex, setIndexedSessionDirectory, setIndexedSessionMessages, ingestDirectoryStateIntoRoutingIndex } from "./event-routing-index"
import { getActiveSessionCandidateIds, resyncDirectorySessionStatuses, retireStatusPolls } from "./session-status-recovery"
import { markRecordedInterruptedTurn } from "./interrupted-turn-recovery"
import { resyncBlockingRequestsForDirectory } from "./blocking-request-recovery"
import { indexedBlockingRequestDirectories, indexedBlockingRequestSessionIds } from "./global-blocking-requests"
import { getReconnectRequestSessionIds } from "./reconnect-recovery"
import { isCatalogRuntimeCurrent } from "./sync-catalog-refresh"
import { followUpstreamStream } from "./upstream-stream-follow"
import type { UpstreamStream } from "./upstream-stream"

const RECONNECT_MESSAGE_LIMIT = 30

export const createUpstreamStreamHandler = (
  runtimeKey: string,
  childStores: ChildStoreManager,
  messageLoader: Pick<SessionMessageLoader, "markHistoryStale">,
  resync: (directory: string, reason: SessionMaterializationReason) => void,
) => (stream: UpstreamStream): void => {
  followUpstreamStream(stream, runtimeKey)
  const owner: UpstreamKey = stream.kind === "node" ? `node:${stream.nodeId}` : `space:${stream.spaceId}`
  if (stream.status === "connected" || stream.status === "gap" || stream.status === "disconnected") {
    const capabilityDirectory = upstreamRootDirectory(owner)
    if (capabilityDirectory) serverCapabilities.invalidateLocation(capabilityDirectory)
  }
  if (stream.status !== "gap" && !(stream.status === "connected" && stream.wasReady)) return
  retireStatusPolls(owner)
  void reconcileActivityAfterGap(childStores, owner)
  messageLoader.markHistoryStale(dir => upstreamKeyOf(dir) === owner)
  for (const dir of childStores.children.keys()) {
    if (upstreamKeyOf(dir) === owner) resync(dir, "stream-reconnect")
  }
}

export async function resyncDirectoryAfterReconnect(
  directory: string,
  store: StoreApi<DirectoryStore>,
  routingIndex: EventRoutingIndex,
  reason: SessionMaterializationReason,
  isStale: () => boolean,
) {
  if (isStale()) return
  const current = store.getState()
  const candidateSessionIds = getActiveSessionCandidateIds(directory, current)
  const requestSessionIds = isDirectoryOffline(directory)
    ? candidateSessionIds
    : getReconnectRequestSessionIds(current, candidateSessionIds, indexedBlockingRequestSessionIds(directory))
  if (requestSessionIds.length === 0) return true

  let succeeded = candidateSessionIds.length === 0
    || await resyncDirectorySessionStatuses(directory, store, candidateSessionIds, "authoritative", isStale) !== null
  if (isStale()) return

  if (reason !== "stream-replayed") await Promise.all(candidateSessionIds.map(async (sessionId) => {
    syncDebug.recovery.materializing({ reason, directory, sessionID: sessionId })
    const loader = getImperativeSessionMessageLoader()
    const [session] = await Promise.all([
      retry(() => opencodeClient.getSession(sessionId, directory)).catch(() => null),
      loader?.refreshTail({ directory, sessionID: sessionId }, RECONNECT_MESSAGE_LIMIT) ?? Promise.resolve(),
    ])
    if (isStale()) return
    if (!session || loader?.getSnapshot({ directory, sessionID: sessionId }).status === "error") succeeded = false
    markRecordedInterruptedTurn(store, sessionId)
    if (!session) return

    const nextSession = stripSessionDiffSnapshots(session)
    if (!nextSession.time?.archived || store.getState().session.some((item) => item.id === nextSession.id)) {
      store.setState((state: DirectoryStore) => {
        const sessions = upsertSessionRecord(state.session, nextSession)
        let sessionTotal = state.sessionTotal

        if (sessions === state.session) {
          return state
        }
        if (!state.session.some((item) => item.id === nextSession.id) && !nextSession.parentID) sessionTotal += 1

        return {
          session: sessions,
          sessionTotal,
        }
      })
    }

    setIndexedSessionDirectory(routingIndex, nextSession.id, directory)
    setIndexedSessionMessages(routingIndex, sessionId, directory, store.getState().message[sessionId] ?? [])
  }))

  if (isStale()) return
  const blockingRequestsSucceeded = (await resyncBlockingRequestsForDirectory(directory, store, requestSessionIds)).succeeded

  if (isStale()) return
  ingestDirectoryStateIntoRoutingIndex(routingIndex, directory, store.getState())
  return succeeded && blockingRequestsSucceeded
}

type CatalogRuntime = Parameters<typeof isCatalogRuntimeCurrent>[0]

/**
 * The sessions OpenCode's running list says are running, or null when the
 * list cannot settle anything: a read failed, the runtime changed meanwhile,
 * or a replaced OpenCode is still draining (it runs the turns busy at its
 * handoff, which this list does not name). The host's list never covers a
 * session inside an isolated space.
 */
async function settlingActiveSessionIds(
  activeRead: ReturnType<typeof opencodeClient.getActiveSessionStatuses>,
  runtime: CatalogRuntime,
): Promise<ReadonlySet<string> | null> {
  const active = await activeRead
  if (!active || !isCatalogRuntimeCurrent(runtime)) return null
  // Read the handoff state after the active list: a drain may have started
  // while OpenCode was answering, and that makes its missing entries inconclusive.
  const host = await opencodeClient.getHostSessionStatusSnapshot()
  if (!host || host.openCodeDraining === true || !isCatalogRuntimeCurrent(runtime)) return null
  return new Set(Object.keys(active))
}

const currentCatalogRuntime = (): CatalogRuntime => ({ key: getRuntimeKey(), sdk: opencodeClient.getSdkClient() })

export const readSettlingActiveSessionIds = (): Promise<ReadonlySet<string> | null> => {
  const runtime = currentCatalogRuntime()
  return settlingActiveSessionIds(opencodeClient.getActiveSessionStatuses(), runtime)
}

/** Sessions the host's active list speaks for (see `reconcileGlobalSessionStatusWithActive`). */
export const isCoveredByHostActiveList = (sessionId: string, directory: string): boolean => (
  upstreamKeyOf(directory) === "host" && !hasPromptInFlight(sessionId)
)

const raiseSessionsActiveAfterGap = (active: ReadonlySet<string>, writtenDuringRead: ReadonlySet<string>): void => {
  const { statusById } = useGlobalSessionStatusStore.getState()
  const { entityById } = useGlobalSessionsStore.getState()
  const raised = new Map<string, SyncEvent[]>()
  for (const sessionID of active) {
    if (statusById.has(sessionID) || writtenDuringRead.has(sessionID)) continue
    const session = entityById.get(sessionID)
    const directory = session ? resolveGlobalSessionDirectory(session) : null
    if (!directory || !isCoveredByHostActiveList(sessionID, directory)) continue
    raised.set(directory, [...(raised.get(directory) ?? []), { type: "session.status", properties: { sessionID, status: { type: "busy" } } }])
  }
  for (const [directory, events] of raised) applyGlobalSessionStatusEvents(directory, events)
}

export function recoverDirectoriesAfterGap(childStores: ChildStoreManager, resync: (directory: string) => void): void {
  for (const directory of indexedBlockingRequestDirectories()) childStores.ensureChild(directory, { bootstrap: false })
  for (const directory of childStores.children.keys()) resync(directory)
  void reconcileActivityAfterGap(childStores)
}

/**
 * A deferred store that looked idle before a stream gap may own a session
 * that started a turn, or asked a permission or form, during it. OpenCode's
 * active-session list is global, so one read finds those stores without
 * reading any directory, settles the cross-directory status of sessions
 * whose end fell into the gap (on the second read that misses them, see
 * `reconcileGlobalSessionStatusWithActive`), and raises sessions that began
 * during it. A failed read leaves all of them as before.
 */
export async function reconcileActivityAfterGap(childStores: ChildStoreManager, owner: UpstreamKey = "host"): Promise<void> {
  const runtime = currentCatalogRuntime()
  const writes = watchGlobalSessionStatusWrites()
  try {
    let active: Awaited<ReturnType<typeof opencodeClient.getActiveSessionStatuses>>
    if (owner === "host") {
      const activeRead = opencodeClient.getActiveSessionStatuses()
      const settlingRead = settlingActiveSessionIds(activeRead, runtime)
      await reconcileGlobalSessionStatusWithActive(() => settlingRead, isCoveredByHostActiveList)
      const settling = await settlingRead
      if (settling && isCatalogRuntimeCurrent(runtime)) raiseSessionsActiveAfterGap(settling, writes.touched)
      active = await activeRead
    } else {
      active = await opencodeClient.getActiveSessionStatuses(upstreamRootDirectory(owner))
    }
    if (!active || !isCatalogRuntimeCurrent(runtime)) return
    const activeSessionIds = new Set(Object.keys(active))
    if (owner !== "host") {
      const events = buildActiveListReconcileEvents(activeSessionIds, {
        skip: (sessionId) => writes.touched.has(sessionId) || hasPromptInFlight(sessionId),
        covers: (directory) => upstreamKeyOf(directory) === owner,
        resolveDirectory: (sessionId) => {
          const session = useGlobalSessionsStore.getState().entityById.get(sessionId)
          return session ? resolveGlobalSessionDirectory(session) : null
        },
      })
      for (const [directory, payloads] of events) applyGlobalSessionStatusEvents(directory, payloads)
      return
    }
    const refreshing = childStores.refreshStaleDirectoriesWithActiveSessions(activeSessionIds)
    await Promise.all([...childStores.children].map(async ([directory, store]) => {
      if (refreshing.has(directory) || store.getState().status !== "complete") return
      const recovering = new Set(getActiveSessionCandidateIds(directory, store.getState()))
      const sessionIds = store.getState().session
        .map((session) => session.id)
        .filter((sessionId) => activeSessionIds.has(sessionId) && !recovering.has(sessionId))
      if (sessionIds.length === 0) return
      await runBackgroundNetworkTask(() => resyncBlockingRequestsForDirectory(directory, store, sessionIds), "active-session")
    }))
  } finally {
    writes.stop()
  }
}
