
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import type { JsonValue } from "@openchamber/sdk"
import { z } from "zod"
import { openchamberNotificationSchema } from "@/lib/notifications/notificationShapes"
import { opencodeClient } from "@/lib/opencode/client"
import { GLOBAL_EVENT_DIRECTORY, hostTurnStart, routeWireEvent, syncEventSessionID, type SyncEvent } from "@/lib/opencode/events"
import { messagingCreatedEvent } from "@/lib/opencode/messaging"
import { createTurnBoundaryOrder, wireEventSchema, type StaleWireEventCheck } from "@/lib/opencode/wire-admission"
import type { Metadata } from "@/lib/opencode/model"
import { getRuntimeUrlResolver } from "@/lib/runtime-url"
import { clearRuntimeUrlAuthToken } from "@/lib/runtime-auth"
import { describeStreamFailure, extractStatus, isAbortError, type StreamFailureDetails } from "./event-pipeline-errors"
import { useAuthSessionStore, waitForAuthSession } from "@/lib/runtime-auth-expiry"
import { type RelayTunnelWebSocket } from "@/lib/relay/tunnel-client"
import { openRuntimeWebSocket } from "@/lib/relay/runtime-socket"
import { isVSCodeRuntime } from "@/lib/desktop"
import { isServerOffline } from "@/lib/server-offline"
import { openchamberSpaceProgressSchema, openchamberSpaceSetupSchema, openchamberSpaceTaskTitleSchema, type SpaceProgress, type SpaceTaskTitle } from "@/lib/spaces/spaces-api"
import { workflowRunSchema } from "@/lib/workflows/model"
import { syncDebug } from "./debug"
import { readUpstreamStream, type UpstreamStream } from "./upstream-stream"
import { countSyncPerformance } from "./performance-diagnostics"
import { createEventFlushClock } from "./event-flush-clock"
import { publishTextOnceShown, urgencyOf } from "./text-urgency"
import { wsFrameSchema } from "./ws-frame-schema"
import { coalesceKey, mergeCoalesced } from "./event-coalescing"
import { globalEventWsQuery, messageStreamHeartbeatIntervalMs } from "./message-stream-heartbeat"
import { acquireEventStreamWsAuthToken } from "./ws-auth-token"

const BACKPRESSURE_MODE_MS = 10_000
const STREAM_YIELD_MS = 8
const DEFAULT_RECONNECT_DELAY_MS = 250
const WS_FALLBACK_WINDOW_MS = 60_000
const WS_PROVEN_OPEN_FAILURES_BEFORE_FALLBACK = 3
const DEFAULT_WS_READY_TIMEOUT_MS = 2_000
const RETRY_BACKOFF_BASE_MS = 250
const RETRY_BACKOFF_CAP_VISIBLE_MS = 5_000
const RETRY_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS = 60_000
const RETRY_BACKOFF_MAX_EXPONENT = 8

type EventPipelineDelivery = {
  onEvent: (directory: string, payload: SyncEvent) => void
  onEvents?: never
} | {
  onEvent?: never
  onEvents: (directory: string, payloads: readonly SyncEvent[]) => void
}

export type EventPipelineInput = {
  sdk: OpenCodeClient
  routeDirectory?: (directory: string, payload: SyncEvent) => string
  isTextShown?: (directory: string, sessionID: string) => boolean
  /** Called after stream reconnects (visibility restore or heartbeat timeout). */
  // `resumed`: the stream replayed from the client's cursor, so nothing was missed and no refetch is due.
  onReconnect?: (details: { replayReset: boolean; resumed: boolean }) => void
  /** Called when the stream disconnects (heartbeat timeout, network error, or transport failure). */
  onDisconnect?: (reason: string) => void
  onTransportSwitch?: () => void
  onUpstreamStream?: (stream: UpstreamStream) => void
  onSpaceProgress?: (details: SpaceProgress) => void
  onSpaceTaskTitle?: (spaceId: string, taskTitle: SpaceTaskTitle | null) => void
  onSpaceSetup?: (spaceId: string) => void
  onStreamActivity?: () => void
  transport?: "auto" | "ws" | "sse"
  heartbeatTimeoutMs?: number
  reconnectDelayMs?: number
  wsReadyTimeoutMs?: number
} & EventPipelineDelivery

export type EventPipeline = {
  cleanup: () => void
  reconnect: (reason?: string) => void
}

const openchamberStatusSchema = z.object({
  type: z.literal("openchamber:session-status"),
  properties: z.object({
    sessionID: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    status: z.enum(["idle", "busy", "retry"]),
    metadata: z.object({ attempt: z.number(), message: z.string(), next: z.number() }).partial().optional(),
    timestamp: z.number().optional(),
    turnStartedAt: z.number().optional(),
  }),
})

const openchamberArchivedSchema = z.object({
  type: z.literal("openchamber:session-archived"),
  properties: z.object({ sessionID: z.string().min(1), archivedAt: z.number().nullable() }),
})

const openchamberMetadataSchema = z.object({
  type: z.literal("openchamber:session-metadata"),
  properties: z.object({ sessionID: z.string().min(1), metadata: z.record(z.string(), z.unknown()) }),
})

const openchamberPageWaitingSchema = z.object({
  type: z.literal("openchamber:page-waiting"),
  properties: z.object({
    sessionID: z.string().min(1),
    directory: z.string().min(1).nullable().catch(null),
    page: z.object({ id: z.string().min(1), title: z.string() }),
  }),
})

const openchamberPageSettledSchema = z.object({
  type: z.literal("openchamber:page-settled"),
  properties: z.object({ sessionID: z.string().min(1), pageID: z.string().min(1) }),
})

const openchamberSessionAssistSchema = z.object({
  type: z.literal("openchamber:session-assist"),
  properties: z.object({
    sessionID: z.string().min(1),
    directory: z.string().min(1).nullable().catch(null),
    pending: z.boolean(),
  }),
})

const openchamberWorkflowRunSchema = z.object({
  type: z.literal("openchamber:workflow-run"),
  properties: z.object({ run: workflowRunSchema }),
})

const openchamberWorkflowRunRemovedSchema = z.object({
  type: z.literal("openchamber:workflow-run-removed"),
  properties: z.object({ runId: z.string().min(1), parentSessionId: z.string().min(1).nullable() }),
})

const payloadTypeSchema = z.object({ type: z.string() })

const OPENCHAMBER_TYPE_PREFIX = "openchamber:"

function translateOpenchamberStatus(payload: JsonValue): SyncEvent | null {
  const parsed = openchamberStatusSchema.safeParse(payload)
  if (!parsed.success) return null
  const { sessionID, sessionId, status, metadata, timestamp, turnStartedAt } = parsed.data.properties
  const id = sessionID ?? sessionId
  if (!id) return null
  const turnStart = status !== "idle" && timestamp !== undefined && turnStartedAt !== undefined
    ? { turnStart: hostTurnStart(turnStartedAt, timestamp) }
    : {}
  if (status === "retry") {
    if (metadata?.attempt === undefined || metadata.message === undefined || metadata.next === undefined) return null
    return {
      type: "session.status",
      properties: { sessionID: id, status: { type: "retry", attempt: metadata.attempt, message: metadata.message, next: metadata.next }, ...turnStart },
    }
  }
  return { type: "session.status", properties: { sessionID: id, status: { type: status }, ...turnStart } }
}

function translateOpenchamberEvent(type: string, payload: JsonValue): SyncEvent | null {
  switch (type) {
    case "openchamber:session-status":
      return translateOpenchamberStatus(payload)
    case "openchamber:session-archived": {
      const parsed = openchamberArchivedSchema.safeParse(payload)
      if (!parsed.success) return null
      const { sessionID, archivedAt } = parsed.data.properties
      return { type: "session.patched", properties: { sessionID, patch: { time: { archived: archivedAt } } } }
    }
    case "openchamber:session-metadata": {
      const parsed = openchamberMetadataSchema.safeParse(payload)
      if (!parsed.success) return null
      const { sessionID } = parsed.data.properties
      // SAFETY: the server serialises this object from JSON, so every value is a JsonValue.
      const value = parsed.data.properties.metadata as Metadata
      return { type: "session.patched", properties: { sessionID, patch: { metadata: value } } }
    }
    case "openchamber:notification": {
      const parsed = openchamberNotificationSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.notification", properties: parsed.data.properties } : null
    }
    case "openchamber:page-waiting": {
      const parsed = openchamberPageWaitingSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.page-waiting", properties: parsed.data.properties } : null
    }
    case "openchamber:page-settled": {
      const parsed = openchamberPageSettledSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.page-settled", properties: parsed.data.properties } : null
    }
    case "openchamber:session-assist": {
      const parsed = openchamberSessionAssistSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.session-assist", properties: parsed.data.properties } : null
    }
    case "openchamber:workflow-run": {
      const parsed = openchamberWorkflowRunSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.workflow-run", properties: parsed.data.properties } : null
    }
    case "openchamber:workflow-run-removed": {
      const parsed = openchamberWorkflowRunRemovedSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.workflow-run-removed", properties: parsed.data.properties } : null
    }
    default:
      return null
  }
}

function translateWirePayload(payload: JsonValue, frameDirectory: string | undefined, isStale?: StaleWireEventCheck): Array<{ directory: string; event: SyncEvent }> {
  if (!wireEventSchema.safeParse(payload).success) return []
  // SAFETY: the discriminator and location were validated above; the rest of
  // the shape is the server's generated contract, narrowed per `type` by the
  // translator.
  const event = payload as OpenCodeEvent
  if (isStale?.(event)) return []
  const routed = routeWireEvent(event)
  if (!frameDirectory) return routed
  return routed.map((entry) => (entry.directory === GLOBAL_EVENT_DIRECTORY ? { ...entry, directory: frameDirectory } : entry))
}

type ClassifiedStreamPayload =
  | { kind: "upstream-stream"; stream: UpstreamStream }
  | { kind: "space-progress"; properties: SpaceProgress }
  | { kind: "space-task-title"; properties: z.infer<typeof openchamberSpaceTaskTitleSchema>["properties"] }
  | { kind: "space-setup"; spaceId: string }
  | { kind: "events"; events: Array<{ directory: string; event: SyncEvent }> }

const NO_EVENTS: ClassifiedStreamPayload = { kind: "events", events: [] }

export function classifyStreamPayload(payload: JsonValue, frameDirectory: string | undefined, isStale?: StaleWireEventCheck): ClassifiedStreamPayload {
  const typed = payloadTypeSchema.safeParse(payload)
  if (!typed.success) return NO_EVENTS
  const { type } = typed.data
  // Messaging events come from OpenCode builds with messaging, which the
  // pinned client's event union does not list; they are global.
  if (type === "messaging.message.created") {
    const created = messagingCreatedEvent.safeParse(payload)
    return created.success
      ? { kind: "events", events: [{ directory: GLOBAL_EVENT_DIRECTORY, event: { type, properties: created.data.data } }] }
      : NO_EVENTS
  }
  if (!type.startsWith(OPENCHAMBER_TYPE_PREFIX)) return { kind: "events", events: translateWirePayload(payload, frameDirectory, isStale) }

  switch (type) {
    case "openchamber:space-stream":
    case "openchamber:node-stream": {
      const stream = readUpstreamStream(payload)
      return stream ? { kind: "upstream-stream", stream } : NO_EVENTS
    }
    case "openchamber:space-progress": {
      const parsed = openchamberSpaceProgressSchema.safeParse(payload)
      return parsed.success ? { kind: "space-progress", properties: parsed.data.properties } : NO_EVENTS
    }
    case "openchamber:space-task-title.updated": {
      const parsed = openchamberSpaceTaskTitleSchema.safeParse(payload)
      return parsed.success ? { kind: "space-task-title", properties: parsed.data.properties } : NO_EVENTS
    }
    case "openchamber:space-setup": {
      const parsed = openchamberSpaceSetupSchema.safeParse(payload)
      return parsed.success ? { kind: "space-setup", spaceId: parsed.data.properties.spaceId } : NO_EVENTS
    }
  }
  const bridged = translateOpenchamberEvent(type, payload)
  if (bridged) return { kind: "events", events: [{ directory: frameDirectory ?? GLOBAL_EVENT_DIRECTORY, event: bridged }] }
  return { kind: "events", events: translateWirePayload(payload, frameDirectory, isStale) }
}

function buildGlobalEventWsUrl(lastEventId?: string): string {
  let baseUrl = "/api"
  try {
    baseUrl = opencodeClient.getBaseUrl()
  } catch {
    baseUrl = "/api"
  }
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
  return getRuntimeUrlResolver().websocket(`${normalizedBase}global/event/ws`, globalEventWsQuery(lastEventId, messageStreamHeartbeatIntervalMs()))
}

function openGlobalEventSocket(lastEventId?: string): RelayTunnelWebSocket {
  const url = buildGlobalEventWsUrl(lastEventId)
  return openRuntimeWebSocket(url)
}

type DirectoryQueue = {
  queue: SyncEvent[]
  // The WebSocket frames each queued event was read from; a coalesced event carries all of them.
  frames: number[][]
  buffer: SyncEvent[]
  coalesced: Map<string, number>
  deltaKeys: Map<string, Set<string>>
  clock: ReturnType<typeof createEventFlushClock>
}

type AttemptAbortReason =
  | "pipeline_stopped"
  | `${"ws" | "sse"}_${string}`
  | null

export function createEventPipeline(input: EventPipelineInput): EventPipeline {
  const {
    sdk,
    onEvent,
    onEvents,
    onReconnect,
    onDisconnect,
    onTransportSwitch,
    onUpstreamStream,
    onSpaceProgress,
    onSpaceTaskTitle,
    onSpaceSetup,
    onStreamActivity,
    routeDirectory,
    isTextShown = () => true,
    transport = "auto",
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    wsReadyTimeoutMs = DEFAULT_WS_READY_TIMEOUT_MS,
  } = input
  const abort = new AbortController()
  let disconnected = false
  let lastEventId: string | undefined
  let wsFallbackUntil = 0
  // The WebSocket frames read so far, numbered from 1. A frame is applied once every event it queued
  // has been delivered. `lastEventId` moves only across the run of applied frames, so a reconnect
  // never skips an event still queued for another directory, nor repeats one already applied.
  let framesRead = 0
  let framesSettled = 0
  const unsettledFrames = new Map<number, { eventId: string | undefined; pending: number }>()

  const settleFrames = () => {
    while (framesSettled < framesRead) {
      const next = framesSettled + 1
      const frame = unsettledFrames.get(next)
      if (frame && frame.pending > 0) return
      unsettledFrames.delete(next)
      framesSettled = next
      if (frame?.eventId) lastEventId = frame.eventId
    }
  }
  let wsEverReady = false
  let wsOpenFailuresSinceReady = 0

  const directories = new Map<string, DirectoryQueue>()
  const stopShownText = publishTextOnceShown(directories, isTextShown)
  const isStaleTurnBoundary = createTurnBoundaryOrder(syncDebug.pipeline.staleTurnBoundary)

  const getOrCreateDir = (directory: string): DirectoryQueue => {
    let d = directories.get(directory)
    if (d) return d
    d = {
      queue: [],
      frames: [],
      buffer: [],
      coalesced: new Map(),
      deltaKeys: new Map(),
      clock: createEventFlushClock(() => flushDir(directory)),
    }
    directories.set(directory, d)
    return d
  }

  const flushDir = (directory: string) => {
    const d = directories.get(directory)
    if (!d) return
    if (d.queue.length === 0) return

    const events = d.queue
    const frames = d.frames
    d.queue = d.buffer
    d.buffer = events
    d.queue.length = 0
    d.frames = []
    d.coalesced.clear()
    d.deltaKeys.clear()

    d.clock.flushed()
    syncDebug.pipeline.flush(events.length)
    for (let index = 0; index < events.length; index += 1) {
      countSyncPerformance("pipelineDeliveredEvents")
    }
    try {
      if (onEvents) {
        onEvents(directory, events)
      } else if (onEvent) {
        for (const payload of events) onEvent(directory, payload)
      }
    } finally {
      // Applied only now: a frame whose events were just delivered may move the cursor. This runs
      // even if delivery threw, so one failed batch cannot freeze the cursor and replay the rest.
      for (const seqs of frames) {
        for (const seq of seqs) {
          const frame = unsettledFrames.get(seq)
          if (frame) frame.pending -= 1
        }
      }
      settleFrames()
    }

    d.buffer.length = 0
  }

  const flushAll = () => {
    for (const directory of directories.keys()) {
      flushDir(directory)
    }
  }

  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  const isHidden = (): boolean =>
    typeof document !== "undefined" && document.visibilityState !== "visible"

  const isPermanentHttpStatus = (status: number): boolean => {
    if (status < 400 || status >= 500) return false
    if (status === 408 || status === 429) return false
    return true
  }

  const waitForRetry = (ms: number) => new Promise<void>((resolve) => {
    if (ms <= 0 || abort.signal.aborted) {
      resolve()
      return
    }

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (typeof globalThis.window !== "undefined") {
        for (const event of ["online", "openchamber:system-resume"]) globalThis.window.removeEventListener(event, onInterrupt)
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityInterrupt)
      }
      abort.signal.removeEventListener("abort", onInterrupt)
      unsubscribeAuthSession()
    }
    const onInterrupt = () => {
      cleanup()
      resolve()
    }
    const onVisibilityInterrupt = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        onInterrupt()
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(onInterrupt, ms)
    if (typeof globalThis.window !== "undefined") {
      for (const event of ["online", "openchamber:system-resume"]) globalThis.window.addEventListener(event, onInterrupt, { once: true })
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityInterrupt)
    }
    abort.signal.addEventListener("abort", onInterrupt, { once: true })
    const unsubscribeAuthSession = useAuthSessionStore.subscribe((store, previous) => {
      if (store.state === "ok" && previous.state !== "ok") onInterrupt()
    })
  })

  const computeRetryDelay = (failures: number): number => {
    if (failures <= 0) return 0
    if (isServerOffline()) return RETRY_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS
    const cap = isHidden() ? RETRY_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS : RETRY_BACKOFF_CAP_VISIBLE_MS
    const exponent = Math.min(failures - 1, RETRY_BACKOFF_MAX_EXPONENT)
    return Math.min(cap, RETRY_BACKOFF_BASE_MS * 2 ** exponent)
  }

  let streamErrorLogged = false
  let attempt: AbortController | undefined
  let lastEventAt = Date.now()
  const silenceLimitMs = () => input.heartbeatTimeoutMs ?? 2 * messageStreamHeartbeatIntervalMs()
  let heartbeat: ReturnType<typeof setTimeout> | undefined
  let activeTransport: "ws" | "sse" = transport === "ws" ? "ws" : "sse"
  let attemptAbortReason: AttemptAbortReason = null
  let consecutiveFailures = 0
  let backpressureUntil = 0

  const notifyDisconnected = (reason: string) => {
    if (disconnected) {
      return
    }
    disconnected = true
    onDisconnect?.(reason)
  }

  const markConnected = (replayReset = false, resumed = false) => {
    disconnected = false
    consecutiveFailures = 0
    onReconnect?.({ replayReset, resumed })
  }

  const enqueueEvent = (directory: string, event: SyncEvent, frame?: number) => {
    countSyncPerformance("pipelineRawEvents")
    const routedDirectory = routeDirectory?.(directory, event) || directory
    const d = getOrCreateDir(routedDirectory)
    if (frame !== undefined) {
      const tracked = unsettledFrames.get(frame)
      if (tracked) tracked.pending += 1
    }

    if (event.type === "message.part.updated") {
      const deltaPrefix = `message.part.delta:${event.properties.part.messageID}:${event.properties.part.id}:`
      const keys = d.deltaKeys.get(deltaPrefix)
      if (keys) for (const key of keys) d.coalesced.delete(key)
      d.deltaKeys.delete(deltaPrefix)
    }

    if (
      event.type === "session.idle"
      || event.type === "session.error"
      || event.type === "session.created"
      || event.type === "session.deleted"
    ) {
      const sessionID = syncEventSessionID(event)
      if (sessionID) {
        d.coalesced.delete(`session.status:${sessionID}`)
        if (event.type === "session.created" || event.type === "session.deleted") {
          d.coalesced.delete(`session.patched:${sessionID}`)
        }
      }
    }

    if (event.type === "session.revert.committed") {
      d.coalesced.delete(`session.patched:${event.properties.sessionID}`)
    }

    const key = coalesceKey(event)
    if (key) {
      const index = d.coalesced.get(key)
      if (index !== undefined) {
        d.queue[index] = mergeCoalesced(d.queue[index], event)
        if (frame !== undefined) d.frames[index].push(frame)
        countSyncPerformance("pipelineCoalescedEvents")
        syncDebug.pipeline.coalesced(event.type, key)
        if (event.type === "message.part.delta") d.clock.schedule(urgencyOf(isTextShown, routedDirectory, event), Date.now() < backpressureUntil)
        return
      }
      d.coalesced.set(key, d.queue.length)
      if (event.type === "message.part.delta") {
        const prefix = `message.part.delta:${event.properties.messageID}:${event.properties.partID}:`
        const keys = d.deltaKeys.get(prefix)
        if (keys) keys.add(key)
        else d.deltaKeys.set(prefix, new Set([key]))
      }
    }

    d.queue.push(event)
    d.frames.push(frame === undefined ? [] : [frame])
    d.clock.schedule(urgencyOf(isTextShown, routedDirectory, event), Date.now() < backpressureUntil)
  }

  const enqueuePayload = (payload: JsonValue | undefined, frameDirectory: string | undefined, frame?: number) => {
    if (payload === undefined) return
    const classified = classifyStreamPayload(payload, frameDirectory, isStaleTurnBoundary)
    if (classified.kind === "upstream-stream") {
      onUpstreamStream?.(classified.stream)
      return
    }
    if (classified.kind === "space-progress") {
      onSpaceProgress?.(classified.properties)
      return
    }
    if (classified.kind === "space-task-title") {
      onSpaceTaskTitle?.(classified.properties.spaceId, classified.properties.taskTitle)
      return
    }
    if (classified.kind === "space-setup") {
      onSpaceSetup?.(classified.spaceId)
      return
    }
    for (const { directory, event } of classified.events) {
      enqueueEvent(directory, event, frame)
    }
  }

  const resetHeartbeat = () => {
    lastEventAt = Date.now()
    if (heartbeat) clearTimeout(heartbeat)
    heartbeat = setTimeout(() => {
      attemptAbortReason = `${activeTransport}_heartbeat_timeout`
      attempt?.abort()
    }, silenceLimitMs())
  }

  const clearHeartbeat = () => {
    if (!heartbeat) return
    clearTimeout(heartbeat)
    heartbeat = undefined
  }

  const noteStreamActivity = () => {
    resetHeartbeat()
    onStreamActivity?.()
  }

  const runSseAttempt = async (signal: AbortSignal) => {
    const events = sdk.event.subscribe({ signal, onActivity: noteStreamActivity })

    let connected = false
    let yielded = Date.now()
    resetHeartbeat()

    for await (const event of events) {
      noteStreamActivity()
      streamErrorLogged = false
      if (!connected) {
        connected = true
        markConnected()
      }

      enqueuePayload(event, undefined)

      if (Date.now() - yielded < STREAM_YIELD_MS) continue
      yielded = Date.now()
      await wait(0)
    }
  }

  const wsOpenFailureFallsBack = (): boolean => {
    if (!wsEverReady) return true
    if (isServerOffline()) return false
    wsOpenFailuresSinceReady += 1
    return wsOpenFailuresSinceReady >= WS_PROVEN_OPEN_FAILURES_BEFORE_FALLBACK
  }

  const runWsAttempt = async (signal: AbortSignal) => {
    await acquireEventStreamWsAuthToken({
      signal,
      shouldFallbackToSse: () => transport === "auto" && wsOpenFailureFallsBack(),
      onFallbackToSse: () => { wsFallbackUntil = Date.now() + WS_FALLBACK_WINDOW_MS },
      extractStatus,
    })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let opened = false
      let readyAt = 0
      const socket: RelayTunnelWebSocket = openGlobalEventSocket(lastEventId)
      let openFailureFallsBack: boolean | undefined
      const setFallbackCode = (error: Error, force = false) => {
        if ((!force && opened) || transport !== "auto") return
        if (!force) {
          openFailureFallsBack ??= wsOpenFailureFallsBack()
          if (!openFailureFallsBack) return
        }
        wsFallbackUntil = Date.now() + WS_FALLBACK_WINDOW_MS
        // SAFETY: error's declared type is Error here, and `code` is the module's own marker property read by the fallback branch below.
        Object.assign(error, { code: "WS_FALLBACK" })
      }

      let readyTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        readyTimer = undefined
        const error = new Error("Message stream WebSocket ready timeout")
        setFallbackCode(error)
        settleReject(error)
        try {
          socket.close()
        } catch {
          // ignore
        }
      }, wsReadyTimeoutMs)
      const cancelReadyTimer = () => {
        clearTimeout(readyTimer)
        readyTimer = undefined
      }
      const cleanup = () => {
        cancelReadyTimer()
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
      }

      const settleResolve = () => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", handleAbort)
        cleanup()
        resolve()
      }

      const settleReject = (error: Error) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", handleAbort)
        cleanup()
        reject(error)
      }

      const handleAbort = () => {
        try {
          socket.close()
        } catch {
          // ignore close failures during abort
        }
        settleResolve()
      }

      signal.addEventListener("abort", handleAbort, { once: true })

      socket.onopen = () => {
        // Don't clear streamErrorLogged here. If the socket immediately closes
        // before sending the ready frame, clearing would cause log spam.
      }

      socket.onmessage = (messageEvent) => {
        noteStreamActivity()
        streamErrorLogged = false

        let raw: unknown
        try {
          raw = JSON.parse(String(messageEvent.data))
        } catch (error) {
          console.warn("[event-pipeline] Failed to parse WS frame", error)
          return
        }
        const parsed = wsFrameSchema.safeParse(raw)
        if (!parsed.success) return
        const frame = parsed.data

        if (frame.type === "ready") {
          if (frame.replayReset === true) lastEventId = undefined
          // With no cursor of its own (it has applied no OpenCode event yet), this client adopts the server's
          // head, so a reconnect resumes from it instead of refetching. It waits until every frame read so far
          // is applied, so an older frame still queued cannot move the cursor back behind the head.
          if (lastEventId === undefined && frame.headEventId && framesSettled === framesRead) {
            lastEventId = frame.headEventId
          }
          opened = true
          wsEverReady = true
          wsOpenFailuresSinceReady = 0
          readyAt = Date.now()
          cancelReadyTimer()
          streamErrorLogged = false
          markConnected(frame.replayReset === true, frame.resumed === true)
          return
        }

        if (frame.type === "error") {
          const error = new Error(frame.message || "Message stream WebSocket error")
          // SAFETY: error is the Error constructed above, and `reason` is the module's own marker property read by the reconnect-reason logging below.
          Object.assign(error, { reason: `ws_error_frame:${frame.message || "unknown"}` })
          setFallbackCode(error)
          settleReject(error)
          try {
            socket.close()
          } catch {
            // ignore
          }
          return
        }

        if (frame.type === "backpressure") {
          backpressureUntil = Date.now() + BACKPRESSURE_MODE_MS
          return
        }

        if (frame.type === "upstream-unavailable") {
          cancelReadyTimer()
          notifyDisconnected("ws_upstream_unavailable")
          return
        }

        // The cursor moves once this event is applied, not on receipt: see settleFrames.
        framesRead += 1
        const seq = framesRead
        unsettledFrames.set(seq, { eventId: frame.eventId, pending: 0 })
        enqueuePayload(frame.payload, frame.directory, seq)
        settleFrames()
      }

      socket.onerror = () => {
        void 0
      }

      socket.onclose = (event) => {
        if (signal.aborted) {
          settleResolve()
          return
        }

        const error = new Error("Global message stream WebSocket closed")
        // SAFETY: error is the Error constructed above, and `reason` is the module's own marker property read by the reconnect-reason logging below.
        Object.assign(error, {
          reason: opened ? `ws_closed:code=${event?.code ?? "?"}` : "ws_closed_before_ready",
        })

        if (!opened) {
          clearRuntimeUrlAuthToken()
        }

        const livedMs = readyAt > 0 ? Date.now() - readyAt : 0
        const unstableAfterReady = opened && livedMs > 0 && livedMs < 2_000
        setFallbackCode(error, unstableAfterReady)
        settleReject(error)
      }
    })
  }

  const resolveTransport = (): "ws" | "sse" => {
    if (typeof WebSocket !== "function" || isVSCodeRuntime()) {
      return "sse"
    }
    if (transport === "ws") {
      return "ws"
    }
    if (transport === "sse") {
      return "sse"
    }
    return wsFallbackUntil > Date.now() ? "sse" : "ws"
  }

  void (async () => {
    while (!abort.signal.aborted) {
      await waitForAuthSession(abort.signal)
      if (abort.signal.aborted) return
      attempt = new AbortController()
      lastEventAt = Date.now()
      attemptAbortReason = null
      let retryDelayMs = reconnectDelayMs
      const currentTransport = resolveTransport()
      activeTransport = currentTransport
      const onAbort = () => {
        attemptAbortReason = "pipeline_stopped"
        attempt?.abort()
      }
      abort.signal.addEventListener("abort", onAbort)

      try {
        if (currentTransport === "ws") {
          await runWsAttempt(attempt.signal)
        } else {
          await runSseAttempt(attempt.signal)
        }
      } catch (error) {
        // SAFETY: the guard above narrows error to a non-null object; this view only reads markers after === or typeof checks.
        const errorRecord = typeof error === "object" && error !== null ? error as StreamFailureDetails : null
        const code = errorRecord?.code
        if (currentTransport === "ws" && code === "WS_FALLBACK") {
          retryDelayMs = 0
          onTransportSwitch?.()
        } else if (!isAbortError(error)) {
          consecutiveFailures += 1
          if (!streamErrorLogged) {
            streamErrorLogged = true
            console.error("[event-pipeline] stream failed", error)
          }
          const reason = describeStreamFailure(errorRecord, currentTransport)
          notifyDisconnected(reason)

          const status = extractStatus(error)
          if (status !== undefined && isPermanentHttpStatus(status)) {
            retryDelayMs = RETRY_BACKOFF_CAP_HIDDEN_OR_OFFLINE_MS
          } else {
            retryDelayMs = computeRetryDelay(consecutiveFailures)
          }
        }
      } finally {
        abort.signal.removeEventListener("abort", onAbort)
        attempt = undefined
        clearHeartbeat()
      }

      if (abort.signal.aborted) return
      if (attemptAbortReason && attemptAbortReason !== "pipeline_stopped") {
        notifyDisconnected(attemptAbortReason)
        retryDelayMs = 0
        attemptAbortReason = null
      }
      if (retryDelayMs > 0) {
        await waitForRetry(retryDelayMs)
      }
    }
  })().finally(flushAll)

  const onVisibility = () => {
    if (typeof document === "undefined") return
    if (document.visibilityState !== "visible") return
    if (Date.now() - lastEventAt < silenceLimitMs()) return
    attempt?.abort()
  }

  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return
    attempt?.abort()
  }

  const onSystemResume = () => {
    attemptAbortReason = `${activeTransport}_system_resume`
    attempt?.abort()
  }

  const onOnline = () => {
    if (!disconnected) return
    attempt?.abort()
  }

  const onOffline = () => {
    attempt?.abort()
  }

  const reconnect = (reason = "manual") => {
    attemptAbortReason = `${activeTransport}_${reason}`
    attempt?.abort()
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pageshow", onPageShow)
  }

  if (typeof globalThis.window !== "undefined") {
    globalThis.window.addEventListener("openchamber:system-resume", onSystemResume)
    globalThis.window.addEventListener("online", onOnline)
    globalThis.window.addEventListener("offline", onOffline)
  }

  const cleanup = () => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pageshow", onPageShow)
    }
    if (typeof globalThis.window !== "undefined") {
      globalThis.window.removeEventListener("openchamber:system-resume", onSystemResume)
      globalThis.window.removeEventListener("online", onOnline)
      globalThis.window.removeEventListener("offline", onOffline)
    }
    stopShownText()
    abort.abort()
    flushAll()
  }

  return { cleanup, reconnect }
}
