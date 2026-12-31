import type { JsonValue } from "@openchamber/sdk"
import { z } from "zod"

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)]),
)

export const wsFrameSchema = z.object({
  type: z.enum(["ready", "event", "error", "backpressure", "upstream-unavailable"]),
  replayReset: z.boolean().optional(),
  resumed: z.boolean().optional(),
  // The newest OpenCode id the server has seen, on a ready frame. A client with no cursor adopts it.
  headEventId: z.string().optional(),
  payload: jsonValueSchema.optional(),
  eventId: z.string().optional(),
  directory: z.string().optional(),
  message: z.string().optional(),
})
