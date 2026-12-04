import {
  mapComment,
  mapFile,
  mapReviewComment,
  requireGitHubComment,
  requireGitHubPullFile,
  requireGitHubReviewComment,
} from './mappers.js';
import { readIssueCommentPages, readPullFilePages, readReviewCommentPages } from './collections.js';
import { readReviewContext } from './review-summaries.js';
import type { Octokit } from '@octokit/rest';

type Identity = Parameters<typeof mapComment>[1];

const settled = <T>(read: PromiseSettledResult<T>): T => {
  if (read.status === 'rejected') throw read.reason;
  return read.value;
};

export const readPullContextParts = async <Checks, Diff>({ octokit, route, number, identity, requestedReviewers, readChecks, readDiff }: {
  octokit: Octokit;
  route: { owner: string; repo: string };
  number: number;
  identity: Identity;
  requestedReviewers: Parameters<typeof readReviewContext>[3];
  readChecks: () => Promise<Checks>;
  readDiff: () => Promise<Diff>;
}) => {
  const [issueComments, reviewComments, files, checks, diff, reviewFields] = await Promise.allSettled([
    readIssueCommentPages(octokit, route, number)
      .then((comments) => comments.map((comment) => mapComment(requireGitHubComment(comment, 'GitHub returned an invalid issue comment'), identity))),
    readReviewCommentPages(octokit, route, number)
      .then((comments) => comments.map((comment) => mapReviewComment(requireGitHubReviewComment(comment), identity))),
    readPullFilePages(octokit, route, number)
      .then((files) => files.map((file) => mapFile(requireGitHubPullFile(file)))),
    readChecks(),
    readDiff(),
    readReviewContext(octokit, route, number, requestedReviewers, identity),
  ]);
  return {
    issueComments: settled(issueComments),
    reviewComments: settled(reviewComments),
    files: settled(files),
    checks: settled(checks),
    diff: settled(diff),
    reviewFields: settled(reviewFields),
  };
};
