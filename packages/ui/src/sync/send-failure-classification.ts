
import { isAmbiguousTransportFailure, isDefiniteTransportFailure } from "@/lib/relay/transport-error"

export function getErrorStatus(cause: unknown): number | null {
  if (!cause || typeof cause !== "object") return null
  // SAFETY: `cause` is a non-null object here; both probes read optional
  // properties an SDK/fetch rejection may carry and validate them below.
  const direct = (cause as { status?: unknown }).status
  if (typeof direct === "number") return direct
  // SAFETY: same non-null object, optional property probe validated below.
  const response = (cause as { response?: { status?: unknown } }).response
  return typeof response?.status === "number" ? response.status : null
}

export function isAmbiguousSendFailure(cause: unknown): boolean {
  if (cause instanceof Error && isDefiniteTransportFailure(cause)) return false
  if (isAmbiguousTransportFailure(cause)) return true

  const status = getErrorStatus(cause)
  if (status === 503 || status === 504 || status === 408) return true
  if (cause instanceof TypeError) return true
  if (cause instanceof DOMException && (cause.name === "AbortError" || cause.name === "TimeoutError")) return true

  const message = cause instanceof Error
    ? cause.message.toLowerCase()
    : typeof cause === "string"
      ? cause.toLowerCase()
      : ""

  return message.includes("timeout")
    || message.includes("timed out")
    || message.includes("failed to fetch")
    || message.includes("networkerror")
    || message.includes("network error")
    || message.includes("gateway timeout")
    || message.includes("econnreset")
    || message.includes("socket hang up")
}
