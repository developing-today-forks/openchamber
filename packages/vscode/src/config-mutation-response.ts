export function buildAppliedResponse(message: string, details?: Record<string, unknown> | null) {
  const base = {
    success: true,
    message,
  };
  return details && typeof details === 'object' ? { ...base, ...details } : base;
}
