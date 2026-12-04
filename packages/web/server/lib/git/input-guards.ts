import { isPlainObject, isString } from '../shared/guards.js';

export const isGitString = (value: unknown): value is string => isString(value);

export const isGitObject = (value: unknown): value is object => isPlainObject(value);

export const isGitArray = (value: unknown): value is unknown[] => Array.isArray(value);

// Every git endpoint judges its numeric parameters the same strict way
// (#463/#464/#465): the value's whole text must be digits, the judgement
// POST /api/git/diffs already applied to `context` and the Web CLI applies
// to its numeric options. Bare parseInt reinterpreted '10junk' as 10 and
// let '-5' through, and Number + isFinite let '2.9' reach git as -U2.9,
// which git rejects.
// Diff context: a non-negative integer, else the 3-line default. Digits
// alone are not enough (#1079): a 309-digit string parses to Infinity and a
// merely huge one asks git for an absurd -U value, so the parsed number
// must be a safe integer, clamped to a generous ceiling — 100k lines of
// context covers a whole-file view of any file these endpoints
// realistically serve. Oversized finite requests clamp instead of falling
// back to 3: the UI's full-context callers ask for 1,000,000 lines
// (FULL_CONTEXT_DIFF_LINES) and must still get a whole-file patch.
const MAX_DIFF_CONTEXT_LINES = 100_000;
export const parseDiffContextLines = <Value>(value: Value) => {
  const text = String(value ?? '');
  if (!/^\d+$/.test(text)) return 3;
  const contextLines = Number(text);
  return Number.isSafeInteger(contextLines) ? Math.min(contextLines, MAX_DIFF_CONTEXT_LINES) : 3;
};

export const GIT_PATH_ERROR_STATUS: ReadonlyMap<unknown, number> = new Map<unknown, number>([
  ['path_not_found', 404], ['nested_repository', 422], ['untracked_directory', 422], ['file_too_large', 413], ['diff_too_large', 413],
]);

interface GitCredentialErrorFields {
  code?: unknown;
  managedSshRecordCommitted?: unknown;
}

const hasCredentialErrorFields = (value: unknown): value is GitCredentialErrorFields => value !== null && value !== undefined;

export const gitCredentialErrorFields = <Value>(value: Value) => hasCredentialErrorFields(value) ? value : undefined;

export const hasGitCredentialErrorCode = <Value>(value: Value, codes: readonly string[]) => {
  const code = gitCredentialErrorFields(value)?.code;
  return codes.some((candidate) => candidate === code);
};

export const credentialDependency = <Value>(value: Value | null | undefined, member: string): Value => {
  if (value === undefined || value === null) {
    throw new TypeError(`Cannot read properties of ${String(value)} (reading '${member}')`);
  }
  return value;
};
