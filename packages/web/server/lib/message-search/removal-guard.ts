// The index is the last readable copy of a conversation once OpenCode's own
// database is lost (2026-12-14: after a test truncated the live DB via an
// inherited OPENCODE_DB, a restart came up on a blank database and the walk's
// cleanup purged every indexed session). A walk therefore removes only
// a few sessions at a time, each one confirmed gone by a lookup of its own:
// more than MAX_REMOVALS_PER_WALK, or more than MAX_REMOVAL_FRACTION of the
// index once past REMOVAL_FLOOR, looks like a lost database, not deletions,
// and the walk removes nothing. Explicit `session.deleted` events still apply.
const MAX_REMOVALS_PER_WALK = 50;
const MAX_REMOVAL_FRACTION = 0.05;
const REMOVAL_FLOOR = 3;

/**
 * Why a walk must not remove the sessions it no longer lists, or null when the
 * removal is small enough to be ordinary deletions. An empty list, or a removal
 * that is large in count or share, is what a blank or swapped OpenCode database
 * looks like from here.
 */
export const refuseMassRemoval = ({ listed, indexed, unlisted }: { listed: number; indexed: number; unlisted: number }) => {
  if (unlisted === 0) return null;
  if (listed === 0) return 'OpenCode lists no sessions at all';
  if (unlisted > MAX_REMOVALS_PER_WALK) return `more than ${MAX_REMOVALS_PER_WALK} at once`;
  if (unlisted > REMOVAL_FLOOR && unlisted > indexed * MAX_REMOVAL_FRACTION) return `more than ${MAX_REMOVAL_FRACTION * 100}% of the index at once`;
  return null;
};
