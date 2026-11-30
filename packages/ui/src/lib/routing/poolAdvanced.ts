import type { JsonValue } from '@openchamber/sdk';

import { AUTONOMY_LEVELS, type AutonomyLevel, type ModelRoute, type ModelRouteTarget, type ModelRouteTuning } from '@/lib/routing/modelRoutesApi';

/** A target in its object form: a plain `provider/model` string reads as `{ model }`. */
export const targetEntry = (target: ModelRouteTarget): Exclude<ModelRouteTarget, string> =>
  (typeof target === 'string' ? { model: target } : target);

export const targetLabel = (target: ModelRouteTarget): string => targetEntry(target).model;

export const targetUntil = (target: ModelRouteTarget): number | undefined => targetEntry(target).until;

/** The model a budget or weight is keyed by: the target without its `#variant` suffix. */
export const targetReference = (target: ModelRouteTarget): string => targetLabel(target).split('#')[0];

/** A pattern such as `openai/*` names several models, so it cannot carry its own budget or weight. */
export const isConcreteTarget = (target: ModelRouteTarget): boolean => !targetReference(target).includes('*');

/** Blank or non-numeric form input means the setting is unset. */
/** The select's default entry stands for no value, so it clears the field; any other entry is the value. */
export const pickedValue = (picked: string): string | undefined => (picked === '__unset__' ? undefined : picked);

/** The autonomy select's default entry clears the level; each listed level stands for itself. */
export const pickedAutonomy = (picked: string): AutonomyLevel | undefined => AUTONOMY_LEVELS.find((level) => level === picked);

const SELECTIONS: ReadonlyArray<NonNullable<ModelRoute['selection']>> = ['ordered', 'round-robin', 'weighted'];

/** The selection select's default entry clears the mode; each listed mode stands for itself. */
export const pickedSelection = (picked: string): ModelRoute['selection'] => SELECTIONS.find((selection) => selection === picked);

export const parseFormNumber = (value: string): number | undefined => {
  if (value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** Sets or removes one key; an undefined value removes it so OpenCode's default applies again. */
export const withOptional = <T extends object>(record: T | undefined, key: string, value: JsonValue | undefined): T => {
  const next: T = Object.assign({}, record);
  if (value === undefined) Reflect.deleteProperty(next, key);
  else Object.assign(next, { [key]: value });
  return next;
};

/** An object with no keys left is removed entirely rather than saved as `{}`. */
export const pruneEmpty = <T extends object>(record: T): T | undefined => (Object.keys(record).length === 0 ? undefined : record);

export const setRouteField = <K extends keyof ModelRoute>(route: ModelRoute, key: K, value: ModelRoute[K]): ModelRoute => {
  const next = { ...route };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
};

/** Writes one field of a per-target map (budgets or weights), dropping the map when it empties. */
export const setTargetEntry = <T extends object>(
  map: Record<string, T> | undefined,
  reference: string,
  entry: T | undefined,
): Record<string, T> | undefined => {
  const next = { ...(map ?? {}) };
  if (entry === undefined || Object.keys(entry).length === 0) delete next[reference];
  else next[reference] = entry;
  return pruneEmpty(next);
};

const ROUTE_REFERENCE_PREFIX = 'opencode-route/';

/** The route id a target points at when it is another pool, or null for a model. */
export const routeReferenceID = (target: ModelRouteTarget): string | null => {
  const reference = targetReference(target);
  return reference.startsWith(ROUTE_REFERENCE_PREFIX) ? reference.slice(ROUTE_REFERENCE_PREFIX.length) : null;
};

export const routeReference = (routeID: string): string => `${ROUTE_REFERENCE_PREFIX}${routeID}`;

/** An epoch-millisecond instant as the local value a datetime-local input expects. */
export const epochToLocalInput = (epoch: number | undefined): string => {
  if (epoch === undefined) return '';
  const date = new Date(epoch);
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
};

/** The automatic-review settings to save, or null when every field is back at its default. */
export const tuningToSave = (tuning: ModelRouteTuning): ModelRouteTuning | null => pruneEmpty(tuning) ?? null;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a weight key names a target, as the server reads it: the target's
 * reference, or a concrete model that a `*` target matches. Mirrors
 * `keyNamesTarget` in `packages/web/server/lib/routing/model-routes.js`.
 */
export const weightNamesTarget = (key: string, target: ModelRouteTarget): boolean => {
  const reference = targetReference(target);
  if (key === reference) return true;
  if (!reference.includes('*')) return false;
  const [provider, ...pattern] = reference.split('/');
  const [keyProvider, ...model] = key.split('/');
  if (provider !== keyProvider || model.length === 0) return false;
  return new RegExp(`^${pattern.join('/').split('*').map(escapeRegExp).join('.*')}$`).test(model.join('/'));
};

/** Drops the weights of targets the route no longer has, so a removed or edited target cannot block the save. */
export const withoutAbsentWeights = (route: ModelRoute): ModelRoute => {
  if (!route.weights) return route;
  // Matching keys add models only OpenCode can list, so a weight for one of
  // them names no configured target and must stay.
  if (route.include || route.contains || route.match) return route;
  const kept = Object.fromEntries(
    Object.entries(route.weights).filter(([key]) => (route.targets ?? []).some((target) => weightNamesTarget(key, target))),
  );
  return setRouteField(route, 'weights', pruneEmpty(kept));
};

/**
 * The pools in a new order. Pool order is the key order of the map OpenCode
 * reads; its catalog and the model picker follow it, except that OpenCode lists
 * pools with a `levels` list or a `#effort` member after the others.
 */
export const withPoolOrder = (routes: Record<string, ModelRoute>, orderedIds: readonly string[]): Record<string, ModelRoute> => {
  const ordered = orderedIds.filter((id) => Object.hasOwn(routes, id));
  const rest = Object.keys(routes).filter((id) => !ordered.includes(id));
  return Object.fromEntries([...ordered, ...rest].map((id) => [id, routes[id]]));
};

/** The id a typed pool name becomes: trimmed, lowercased, and every run of characters outside `[a-z0-9._-]` folded to one `-`. */
export const sanitizedPoolId = (raw: string): string => raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

/**
 * Whether a pool id is a number written without decoration (`42`, `0`): the
 * shape JavaScript treats as an array index. Such keys enumerate ahead of
 * every other key, in numeric order, so a pool with this id always lists
 * first and the saved order cannot move it. Ids like `007`, `4.2` or `-1`
 * are ordinary string keys and keep their saved place.
 */
export const isIntegerLikePoolId = (id: string): boolean => {
  if (!/^(0|[1-9]\d*)$/.test(id)) return false;
  // Array indices stop below 2^32 - 1; a larger number is an ordinary key.
  return Number(id) < 4_294_967_295;
};
