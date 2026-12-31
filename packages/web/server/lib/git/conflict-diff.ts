import type { SimpleGit } from 'simple-git';
import { literalPathspec } from './directory-entry.js';

type RawGit = Pick<SimpleGit, 'raw'>;

const COMBINED_OR_UNMERGED_PATH_DIFF = /^(?:diff --cc |\* Unmerged path )/m;

// The caller supplies the diff reader so the output cap is enforced on the Git process.
export const readPathDiffShowingConflictAgainstHead = async (readDiff: (args: string[]) => Promise<string>, diffArgs: string[], pathspecs: string[]) => {
  const diff = await readDiff([...diffArgs, ...pathspecs]);
  if (pathspecs.length === 0 || !COMBINED_OR_UNMERGED_PATH_DIFF.test(diff)) return diff;
  return readDiff([...diffArgs.filter((arg) => arg !== '--cached'), 'HEAD', ...pathspecs]);
};

export const assertPathHasNoMergeConflict = async (git: RawGit, repoPath: string) => {
  if ((await git.raw(['ls-files', '--unmerged', '--', literalPathspec(repoPath)])).trim()) {
    throw new Error('Resolve the merge conflict in this file before staging, unstaging or reverting its hunks.');
  }
};
