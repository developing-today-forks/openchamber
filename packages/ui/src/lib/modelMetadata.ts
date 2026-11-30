import type { ModelMetadata } from '@/types';

type LiveModelLimit = NonNullable<ModelMetadata['limit']>;

// The live provider payload is only partly contract-shaped at this boundary:
// callers hand over provider model objects whose `limit` block is not
// guaranteed, so it stays unparsed here and is validated numerically at read
// time in getNumericLimit. Tightening `limit` to LiveModelLimit first
// requires restating ModelPickerList's local ProviderModel alias, which
// carries the same loose record shape.
type LiveProviderModel = {
  id?: string;
  name?: string;
  limit?: unknown;
};

const getNumericLimit = (model: LiveProviderModel, key: 'context' | 'output') => {
  const limit = model.limit;
  if (!limit || typeof limit !== 'object') return undefined;
  // SAFETY: limit is a non-null object here, and the per-key read below is
  // validated with a typeof number check before use, so a limit block that
  // does not match LiveModelLimit yields undefined rather than a bad value.
  const value = (limit as LiveModelLimit)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

export const mergeModelMetadataWithLiveModel = (
  providerId: string,
  model: LiveProviderModel,
  metadata?: ModelMetadata,
): ModelMetadata | undefined => {
  const liveContextLimit = getNumericLimit(model, 'context');
  const liveOutputLimit = getNumericLimit(model, 'output');
  const contextLimit = liveContextLimit ?? metadata?.limit?.context;
  const outputLimit = liveOutputLimit ?? metadata?.limit?.output;

  if (contextLimit === undefined && outputLimit === undefined) return metadata;

  const limit: NonNullable<ModelMetadata['limit']> = { ...metadata?.limit };
  if (contextLimit !== undefined) limit.context = contextLimit;
  if (outputLimit !== undefined) limit.output = outputLimit;
  return {
    ...(metadata ?? {
      id: typeof model.id === 'string' ? model.id : '',
      providerId,
      name: typeof model.name === 'string' ? model.name : undefined,
    }),
    limit,
  };
};
