export function buildAppliedResponse(message: string, details?: Record<string, unknown> | null) {
  const response: { success: boolean; message: string } & Record<string, unknown> = {
    success: true,
    message,
  };
  if (details && typeof details === 'object') Object.assign(response, details);
  return response;
}
