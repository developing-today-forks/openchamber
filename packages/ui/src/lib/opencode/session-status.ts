import { z } from "zod"
import type { FormField, FormRequest } from "./model"

export const activeSessionSnapshotSchema = z.record(z.string().min(1), z.object({ type: z.literal("running") }))

const hostPermissionRequestSchema = z.object({
  id: z.string().min(1),
  sessionID: z.string().min(1),
  action: z.string(),
  resources: z.array(z.string()),
  save: z.array(z.string()).optional(),
  message: z.string().optional().catch(undefined),
})
const formOptionSchema = z.object({ value: z.string(), label: z.string(), description: z.string().optional() })
const shownField = {
  key: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  hidden: z.literal(false).optional(),
  when: z.array(z.never()).optional(),
}
const formFieldSchema: z.ZodType<FormField> = z.discriminatedUnion("type", [
  z.object({
    ...shownField,
    type: z.literal("string"),
    format: z.enum(["email", "uri", "date", "date-time"]).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    pattern: z.string().optional(),
    placeholder: z.string().optional(),
    default: z.string().optional(),
    options: z.array(formOptionSchema).optional(),
    custom: z.boolean().optional(),
  }),
  z.object({
    ...shownField,
    type: z.literal("multiselect"),
    options: z.array(formOptionSchema),
    minItems: z.number().optional(),
    maxItems: z.number().optional(),
    custom: z.boolean().optional(),
    default: z.array(z.string()).optional(),
  }),
  z.object({ ...shownField, type: z.literal("boolean"), default: z.boolean().optional() }),
])
const formMetadataSchema: z.ZodType<NonNullable<FormRequest["metadata"]>> = z.object({ kind: z.string() })
const formAnswerableProperties = {
  fields: z.array(formFieldSchema).min(1).optional().catch(undefined),
  metadata: formMetadataSchema.optional().catch(undefined),
}
export const formAnswerableSchema = z.object(formAnswerableProperties)
const hostPageRequestSchema = z.object({
  id: z.string().min(1),
  sessionID: z.string().min(1),
  title: z.string(),
})
const hostFormRequestSchema = hostPageRequestSchema.extend(formAnswerableProperties)

export const hostSessionStatusSnapshotSchema = z.object({
  sessions: z.record(z.string().min(1), z.object({
    status: z.string(),
    lastUpdateAt: z.number(),
    turnStartedAt: z.number().optional(),
  })),
  pending: z.record(z.string().min(1), z.object({
    permissions: z.array(hostPermissionRequestSchema),
    forms: z.array(hostFormRequestSchema),
    pages: z.array(hostPageRequestSchema).optional().default([]),
  })).optional(),
  context: z.record(z.string().min(1), z.discriminatedUnion("state", [
    z.object({ state: z.literal("measured"), tokens: z.number().positive() }),
    z.object({ state: z.literal("compacted") }),
  ])).optional(),
  complete: z.boolean().optional(),
  serverTime: z.number(),
  // A replaced OpenCode still runs the turns busy at its handoff, and the
  // current OpenCode's running list does not name them. Hosts predating the
  // field, and the VS Code shim, omit it.
  openCodeDraining: z.boolean().optional(),
})

export type HostSessionStatusSnapshot = z.infer<typeof hostSessionStatusSnapshotSchema>

// Session-activity v1 envelope (external observability contract, design
// #612): the web server (#524) and the VS Code extension host (#621) both
// answer /api/session-activity with this shape. `type` is the frozen
// per-session phase; every other entry field is additive, and an unknown is
// an explicit null. A payload that does not match is not activity data at
// all — consumers must read it as "no snapshot", never as a session map.
const sessionActivityV1EntrySchema = z.object({
  type: z.enum(["idle", "busy", "cooldown"]),
  lastActivityAt: z.number(),
  status: z.string().nullable(),
  model: z.object({
    modelID: z.string().nullable(),
    providerID: z.string().nullable(),
  }).nullable(),
  toolInFlight: z.null(),
})

export const sessionActivityV1SnapshotSchema = z.object({
  version: z.literal(1),
  serverTime: z.number(),
  watcherReady: z.boolean(),
  sessions: z.record(z.string().min(1), sessionActivityV1EntrySchema),
})

export type SessionActivityV1Entry = z.infer<typeof sessionActivityV1EntrySchema>
