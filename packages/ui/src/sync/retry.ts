export interface RetryOptions {
  attempts?: number
  delay?: number
  factor?: number
  maxDelay?: number
  retryIf?: (error: RetryFailure) => boolean
}

/** A caught failure parsed once at the catch boundary into the fields the
 * retry decision reads: the lower-cased message text, the HTTP status when
 * the failure carries a numeric one, and whether the failure's cause is an
 * abort (a deliberate cancellation is never transient). */
export interface RetryFailure {
  message: string
  status: number | null
  aborted: boolean
}

const isStatusFailure = (cause: unknown): cause is { status: number } => {
  // SAFETY: the status is read only through this guard; the typeof check
  // rejects any non-numeric value before the status is trusted as a number.
  const status = (cause as { status?: unknown } | null)?.status
  return typeof status === "number"
}

export const parseRetryFailure = (cause: unknown): RetryFailure => ({
  message: String(cause instanceof Error ? cause.message : cause).toLowerCase(),
  status: isStatusFailure(cause) ? cause.status : null,
  aborted: cause instanceof Error && cause.cause instanceof DOMException && cause.cause.name === "AbortError",
})

// external: #2470 Half-open undici connections and normalized SDK transport timeouts are transient read failures.
const TRANSIENT_MESSAGES = [
  "transport failure",
  "load failed",
  "network connection was lost",
  "network request failed",
  "failed to fetch",
  "econnreset",
  "econnrefused",
  "etimedout",
  "socket hang up",
  "opencode api unavailable",
  "503",
  "502",
  "terminated",
  "request timed out",
]

function isTransientFailure(failure: RetryFailure): boolean {
  if (failure.aborted) return false
  if (TRANSIENT_MESSAGES.some((m) => failure.message.includes(m))) return true
  if (failure.status !== null && failure.status >= 500 && failure.status < 600) return true
  return false
}

export async function retry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const {
    attempts = 3,
    delay = 500,
    factor = 2,
    maxDelay = 10000,
    retryIf = isTransientFailure,
  } = options

  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (attempt === attempts - 1 || !retryIf(parseRetryFailure(error))) throw error
      const wait = Math.min(delay * Math.pow(factor, attempt), maxDelay)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  throw lastError
}
