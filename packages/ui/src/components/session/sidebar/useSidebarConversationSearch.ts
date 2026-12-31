import type { ContentSearchStatus } from '@/hooks/useConversationSearch';

export function mergeContentSearchStatus(active: ContentSearchStatus, archived: ContentSearchStatus): ContentSearchStatus {
  if (active.kind === 'loading' || archived.kind === 'loading') return { kind: 'loading' };
  if (active.kind !== 'ready') return active;
  if (archived.kind !== 'ready') return archived;
  return {
    kind: 'ready',
    indexing: active.indexing ?? archived.indexing,
    lifecycleComplete: active.lifecycleComplete && archived.lifecycleComplete,
    hasMore: active.hasMore || archived.hasMore,
    pageError: Boolean(active.pageError || archived.pageError),
  };
}
