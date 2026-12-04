import type { JsonValue } from '@openchamber/sdk';

const AMBIGUOUS_TRANSPORT_FLAG = '__openchamberAmbiguousTransport';
const definiteRejections = new WeakSet<Error>();

export const markDefiniteTransportFailure = <T extends Error>(error: T): T => {
  definiteRejections.add(error);
  return error;
};

export const isDefiniteTransportFailure = (error: Error): boolean => definiteRejections.has(error);

const undeliveredRejections = new WeakSet<Error>();

export const markUndeliveredTransportFailure = <T extends Error>(error: T): T => {
  undeliveredRejections.add(error);
  return markDefiniteTransportFailure(error);
};

export const isUndeliveredTransportFailure = (error: unknown): boolean =>
  error instanceof Error && undeliveredRejections.has(error);

export const markAmbiguousTransportFailure = <T extends Error>(error: T): T => {
  Object.defineProperty(error, AMBIGUOUS_TRANSPORT_FLAG, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return error;
};

export const isAmbiguousTransportFailure = (cause: unknown): boolean => {
  if (!cause || typeof cause !== 'object') return false;
  // SAFETY: cause is narrowed to a non-null object above; the cast only reads the
  // marker property that markAmbiguousTransportFailure defines on the same object.
  return (cause as Record<string, JsonValue>)[AMBIGUOUS_TRANSPORT_FLAG] === true;
};
