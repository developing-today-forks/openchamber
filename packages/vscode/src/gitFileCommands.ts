import * as fs from 'fs';
import * as path from 'path';
import { literalPathspec } from '../../web/server/lib/git/directory-entry.js';
import { readSubmoduleState, resolveGitPathTarget, type GitPathUnavailable, type GitRunner, type GitSubmoduleState } from './gitPathDiff';

// Only a non-negative integer is a valid unified-context count. Anything
// else takes the default of 3: a fractional value reaching git as -U2.5
// (or NaN as -UNaN) is rejected, which made getGitDiff throw (#640).
// Normalizing here mirrors the web git service (#578).
const normalizeContextLines = (contextLines?: number): number => {
  if (contextLines === undefined || !Number.isInteger(contextLines) || contextLines < 0) {
    return 3;
  }
  return contextLines;
};

export async function getGitDiff(
  run: GitRunner,
  directory: string,
  filePath: string,
  staged = false,
  contextLines?: number
): Promise<{ kind: 'diff'; diff: string; submodule: GitSubmoduleState | null } | GitPathUnavailable> {
  const target = await resolveGitPathTarget(run, directory, filePath);
  if (target.kind === 'unavailable') return target;

  const args = ['diff'];
  if (staged) args.push('--cached');
  args.push(`-U${normalizeContextLines(contextLines)}`);
  args.push('--', literalPathspec(target.repoPath));

  const result = await run(args, directory);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || 'Failed to get Git diff');
  }
  const submodule = target.kind === 'submodule' ? await readSubmoduleState(run, directory, target) : null;
  return { kind: 'diff', diff: result.stdout, submodule };
}

async function canonicalizePath(filePath: string): Promise<string> {
  try {
    return await fs.promises.realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export async function revertGitFile(
  run: GitRunner,
  directory: string,
  filePath: string,
  options: { scope?: 'all' | 'working' } = {},
): Promise<void> {
  const scope = options.scope === 'working' ? 'working' : 'all';
  // Validate the repository and the target before anything can delete.
  // Without this, an `ls-files` failure for a directory that is not a
  // repository at all fell through to the recursive `fs.rm` fallback
  // below and deleted ordinary files - or the whole directory for `.`.
  const repoRootResult = await run(['rev-parse', '--show-toplevel'], directory);
  if (repoRootResult.exitCode !== 0) {
    throw new Error(repoRootResult.stderr.trim() || `Not a git repository: ${directory}`);
  }
  const repoRoot = await canonicalizePath(repoRootResult.stdout.trim());
  const directoryRoot = await canonicalizePath(directory);
  // Containment is checked on the canonicalized parent plus the entry
  // name, without following a final symlink. A tracked symlink may
  // legitimately point outside the repository -- its target is data git
  // restores, not a path this function writes through -- while a parent
  // directory that resolves outside the repository still fails the
  // containment check below, and the removal path below deletes the
  // entry at this path, never whatever a symlink there points at.
  const resolvedTarget = path.resolve(directory, filePath);
  const target = path.join(
    await canonicalizePath(path.dirname(resolvedTarget)),
    path.basename(resolvedTarget),
  );
  if (target === repoRoot || target === directoryRoot) {
    throw new Error(`Cannot revert the repository root: ${filePath}`);
  }
  if (!target.startsWith(repoRoot + path.sep)) {
    throw new Error(`Path is outside repository: ${filePath}`);
  }
  const tracked = await run(['ls-files', '--error-unmatch', '--', literalPathspec(filePath)], directory);
  if (tracked.exitCode !== 0) {
    // Only a path git affirmatively lists as untracked may be removed.
    // Any other answer here (the path does not exist, git could not
    // tell) is ambiguous, and an ambiguous answer deletes nothing.
    const untracked = await run(['ls-files', '--others', '--error-unmatch', '--', literalPathspec(filePath)], directory);
    if (untracked.exitCode !== 0) {
      throw new Error(tracked.stderr.trim() || `Cannot confirm untracked status for: ${filePath}`);
    }
    const clean = await run(['clean', '-f', '-d', '--', literalPathspec(filePath)], directory);
    if (clean.exitCode !== 0) {
      await fs.promises.rm(target, { recursive: true, force: true });
    }
    return;
  }

  if (scope === 'all') {
    const unstage = await run(['restore', '--staged', '--', literalPathspec(filePath)], directory);
    if (unstage.exitCode !== 0) {
      await run(['reset', 'HEAD', '--', literalPathspec(filePath)], directory);
    }
  }

  const restore = await run(['restore', '--', literalPathspec(filePath)], directory);
  if (restore.exitCode === 0) {
    return;
  }

  const fallback = await run(['checkout', '--', literalPathspec(filePath)], directory);
  if (fallback.exitCode !== 0) {
    throw new Error(fallback.stderr || restore.stderr || 'Failed to revert git file');
  }
}

export async function stageGitFiles(run: GitRunner, directory: string, filePaths: string[]): Promise<void> {
  const paths = filePaths.filter(Boolean);

  if (paths.length === 0) {
    throw new Error('path is required');
  }
  const result = await run(['add', '--', ...paths.map(literalPathspec)], directory);
  if (result.exitCode === 0) {
    return;
  }

  const isPathspecError =
    /pathspec/.test(result.stderr) && /did not match any files/.test(result.stderr);
  if (!isPathspecError) {
    throw new Error(result.stderr || 'Failed to stage git file');
  }

  for (const filePath of paths) {
    const perPath = await run(['add', '--', literalPathspec(filePath)], directory);
    if (perPath.exitCode === 0) {
      continue;
    }
    const perPathIsPathspecError =
      /pathspec/.test(perPath.stderr) && /did not match any files/.test(perPath.stderr);
    if (!perPathIsPathspecError) {
      throw new Error(perPath.stderr || 'Failed to stage git file');
    }
  }
}

export async function unstageGitFiles(run: GitRunner, directory: string, filePaths: string[]): Promise<void> {
  const paths = filePaths.filter(Boolean);

  if (paths.length === 0) {
    throw new Error('path is required');
  }
  const result = await run(['restore', '--staged', '--', ...paths.map(literalPathspec)], directory);
  if (result.exitCode === 0) {
    return;
  }
  const fallback = await run(['reset', 'HEAD', '--', ...paths.map(literalPathspec)], directory);
  if (fallback.exitCode !== 0) {
    throw new Error(fallback.stderr || result.stderr || 'Failed to unstage git file');
  }
}
