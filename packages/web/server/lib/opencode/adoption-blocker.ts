/**
 * Why a supervisor stop must stop the managed OpenCode rather than leave it
 * running for the next start to adopt, or null when adoption is safe.
 *
 * A next start on another binary would otherwise hand off from the running
 * OpenCode and co-run two builds against one database while the old one drains,
 * which conflicts with single-runtime database ownership. The binary is
 * compared the way the next start's adopt decision compares it (lifecycle
 * `resolveBinaryIdentity`).
 */
export const describeAdoptionBlocker = ({ running, recordedBinary, resolveNextBinary }: {
  // A managed OpenCode this server started or adopted is running.
  running: boolean;
  // The binary identity in this server's own generation record, if it has one.
  recordedBinary: string | null | undefined;
  resolveNextBinary: () => string | null | undefined;
}): string | null => {
  if (!running) return null;
  if (!recordedBinary) return 'this server holds no record of the OpenCode it runs, so the next start cannot verify it';
  let nextBinary;
  try {
    nextBinary = resolveNextBinary();
  } catch (error) {
    return `the next start's OpenCode binary cannot be resolved: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (nextBinary !== recordedBinary) return `the next start would run another OpenCode binary (${recordedBinary} -> ${String(nextBinary)})`;
  return null;
};
