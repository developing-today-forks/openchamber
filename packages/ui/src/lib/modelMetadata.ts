import type { ModelMetadata } from '@/types';

type LiveProviderModelLimit = {
  context?: number;
  output?: number;
};

type LiveProviderModel = {
  id?: string;
  name?: string;
  limit?: LiveProviderModelLimit;
};

const getNumericLimit = (limit: LiveProviderModelLimit | undefined, key: 'context' | 'output') => {
  if (!limit) return undefined;
  const value = limit[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

export const mergeModelMetadataWithLiveModel = (
  providerId: string,
  model: LiveProviderModel,
  metadata?: ModelMetadata,
): ModelMetadata | undefined => {
  const liveContextLimit = getNumericLimit(model.limit, 'context');
  const liveOutputLimit = getNumericLimit(model.limit, 'output');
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
