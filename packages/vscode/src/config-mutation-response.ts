import type { JsonObject } from './opencodeConfig';

export function buildAppliedResponse(message: string, details?: JsonObject | null) {
  const base = {
    success: true,
    message,
  };
  return details && typeof details === 'object' ? { ...base, ...details } : base;
}
