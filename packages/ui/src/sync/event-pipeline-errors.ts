export const isAbortError = (cause: unknown): boolean => (
  cause instanceof DOMException && cause.name === "AbortError"
  || typeof cause === "object" && cause !== null && "name" in cause && cause.name === "AbortError"
)

export const extractStatus = (cause: unknown): number | undefined => {
  if (!cause || typeof cause !== "object") return undefined
  // SAFETY: cause is narrowed to a non-null object above; the status field is typeof-checked as a number before the branch returns it.
  const direct = (cause as { status?: unknown }).status
  if (typeof direct === "number") return direct
  // SAFETY: cause is narrowed to a non-null object above; the response field is walk-safe and its status is typeof-checked as a number before use.
  const fromResponse = (cause as { response?: { status?: unknown } }).response?.status
  if (typeof fromResponse === "number") return fromResponse
  // SAFETY: cause is narrowed to a non-null object above; the cause field is walk-safe and its status is typeof-checked as a number before use.
  const fromCause = (cause as { cause?: { status?: unknown } }).cause?.status
  return typeof fromCause === "number" ? fromCause : undefined
}

export type StreamFailureDetails = { code?: unknown; reason?: unknown; message?: unknown }

export const describeStreamFailure = (error: StreamFailureDetails | null, transport: "ws" | "sse"): string => {
  if (error === null) return `${transport}_error:unknown`
  if (typeof error.reason === "string" && error.reason.length > 0) return error.reason
  return typeof error.message === "string" && error.message.length > 0
    ? `${transport}_error:${error.message.slice(0, 80)}`
    : `${transport}_error:unknown`
}
