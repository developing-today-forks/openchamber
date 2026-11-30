export interface RetryOptions {
  attempts?: number
  delay?: number
  factor?: number
  maxDelay?: number
  retryIf?: (error: RetryFailure) => boolean
}

export interface RetryFailure {
  message: string
  status: number | null
  aborted: boolean
}

const readStatus = (cause: unknown): number | null => {
  // SAFETY: the status field is read as unknown here and is only trusted
  // after the Number.isFinite check below.
  const status = (cause as { status?: unknown } | null)?.status
  // SAFETY: Number.isFinite has just rejected every non-numeric value, so
  // the status is a finite number here.
  return Number.isFinite(status) ? (status as number) : null
}

export const parseRetryFailure = (cause: unknown): RetryFailure => ({
  message: String(cause instanceof Error ? cause.message : cause).toLowerCase(),
  status: readStatus(cause),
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
