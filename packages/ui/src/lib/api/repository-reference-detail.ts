import type {
  ChangeRequestContext,
  ChangeRequestRevision,
  ChangeRequestSubmitRequirement,
  ChangeRequestVoteLabel,
  CISummary,
  MergeBypass,
  PullRequestStack,
} from '../source-control/types';
import type { RepositoryReferenceCommit, RepositoryReferenceReviewer, RepositoryReferenceReviewerState } from './repositoryReferenceTypes';
import type { RepositoryReferenceComment } from './repositoryReferenceTypes';
import type { RepositoryReferenceReview } from '../source-control/reviewSummary';

export type RepositoryReferenceDetail = {
  number: number;
  body?: string;
  viewerCanUpdate?: boolean;
  writeAccess?: boolean;
  branchWriteAccess?: boolean;
  threadsUnavailable?: boolean;
  assignees?: RepositoryReferenceReviewer[];
  comments: RepositoryReferenceComment[];
  commentTotal: number;
  /** The item's labels (at most six); GitHub PR detail only, absent elsewhere. */
  labels?: { name: string; color?: string }[];
  /** How many labels the item has in all; `labels` holds at most six (#1427). */
  labelTotal?: number;
  pull: {
    reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
    reviewers: RepositoryReferenceReviewer[];
    reviewerStates?: RepositoryReferenceReviewerState[];
    reviews?: RepositoryReferenceReview[];
    canDismissReviews?: boolean;
    additions: number;
    deletions: number;
    changedFiles: number;
    checks?: CISummary | null;
    commits: RepositoryReferenceCommit[];
    commitTotal: number | null;
    /** How many reviews the PR has in all; GitHub only, absent for GitLab. */
    reviewTotal?: number;
    /** How many review threads the PR has in all; GitHub only, absent for GitLab. */
    threadTotal?: number;
    stack?: PullRequestStack | null;
    mergeBypass?: MergeBypass;
    voteLabels?: ChangeRequestVoteLabel[];
    submitRequirements?: ChangeRequestSubmitRequirement[];
    revisions?: ChangeRequestRevision[];
  } | null;
  references?: ChangeRequestContext['references'];
  discussion?: { canComment: boolean; canClose: boolean; canReopen: boolean };
};
