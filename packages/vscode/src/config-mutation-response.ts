type AppliedResponse = { success: true; message: string } & Record<string, unknown>;

export function buildAppliedResponse(message: string, details?: Record<string, unknown> | null): AppliedResponse {
  const response: AppliedResponse = {
    success: true,
    message,
  };
  if (details && typeof details === 'object') {
    Object.assign(response, details);
  }
  return response;
}
