import { z } from 'zod';
import type { FolderChange, FolderChangesResult, FolderTombstones, MemberTombstones, SessionFolder, SessionFoldersMap, StoredFolderSnapshot } from './contracts.js';

const id = z.string().trim().min(1).max(32_768);
const ids = z.array(id).max(10_000);
const name = z.string().trim().min(1).max(10_000);
const chatPlacement = z.record(z.string(), id.nullable());

export const folderSchema = z.object({
  id: z.string(),
  name: z.string(),
  sessionIds: z.array(z.string()),
  createdAt: z.number().finite(),
  parentId: z.string().nullable().optional(),
  sessionSources: z.record(z.string(), z.string()).optional(),
  mergedFolderIds: z.array(z.string()).optional(),
});

export const machineSessionsSchema = z.object({
  machine: z.object({ name: z.string(), serverId: z.string().nullable() }),
  sessions: z.record(z.string(), z.object({
    title: z.string(),
    pin: z.object({ at: z.number().finite(), list: z.string().nullable() }).nullable(),
  })),
});

/**
 * A record schema that keeps keys as data. z.record assigns parsed
 * entries onto a plain object, so a `__proto__` key invokes the
 * prototype setter and the entry is silently lost before the change
 * is ever applied (#2649). Validate the incoming value in place
 * instead and pass it through untouched.
 *
 * The in-place check must enumerate the value's own entries itself:
 * a z.record parse drops a `__proto__` entry from its output before
 * validating it, so `.success` alone says nothing about that entry
 * and a malformed one sails through (#2738).
 */
// SAFETY: the assertion inside dataRecord names the shape its own
// z.record(z.string(), z.unknown()) parse has just established — value is
// a string-keyed record — so the record's own entries can be enumerated
// and validated in place (a parse output would drop `__proto__`, #2738).
const dataRecord = <Value>(valueSchema: z.ZodType<Value>) => z.custom<Record<string, Value>>((value) => (
  z.record(z.string(), z.unknown()).safeParse(value).success
  && Object.values(value as Record<string, Value>).every((entry) => valueSchema.safeParse(entry).success)
));

const folderChangeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('create'),
    scopeKey: id,
    folder: z.object({ id, name, parentId: id.nullable(), createdAt: z.number().finite() }),
  }),
  z.object({ type: z.literal('rename'), scopeKey: id, folderId: id, name }),
  z.object({ type: z.literal('delete'), scopeKey: id, folderIds: ids.min(1) }),
  z.object({ type: z.literal('assign'), scopeKey: id, folderId: id, sessionIds: ids.min(1), from: chatPlacement.optional() }),
  z.object({ type: z.literal('unassign'), scopeKey: id, sessionIds: ids.min(1), from: chatPlacement.optional() }),
  z.object({ type: z.literal('forget-sessions'), sessionIds: ids.min(1) }),
  z.object({ type: z.literal('forget-scopes'), scopeKeys: ids.min(1) }),
  z.object({
    type: z.literal('import'),
    foldersMap: dataRecord(z.array(folderSchema)),
    deletedFolderIds: dataRecord(z.number().finite()).optional(),
  }),
]);

export const folderChangesBodySchema = z.object({ changes: z.array(folderChangeSchema).min(1).max(1_000) });

export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Read and write scope entries as data. Plain access with a scope key
 * like `__proto__` reaches the inherited prototype instead of a stored
 * entry: assignment invokes the prototype setter (the scope is
 * acknowledged and then silently dropped, #2649), and a read for a
 * scope that was never stored returns Object.prototype rather than
 * undefined.
 */
const getScopeFolders = (foldersMap: SessionFoldersMap, scopeKey: string): SessionFolder[] | undefined => (
  Object.prototype.hasOwnProperty.call(foldersMap, scopeKey) ? foldersMap[scopeKey] : undefined
);

const setScopeFolders = (foldersMap: SessionFoldersMap, scopeKey: string, folders: SessionFolder[]) => {
  Object.defineProperty(foldersMap, scopeKey, { value: folders, writable: true, enumerable: true, configurable: true });
};

/**
 * Tombstone membership is own-property membership. Folder ids are data:
 * an id like `constructor` or `toString` must not read as deleted just
 * because a plain object inherits those names from Object.prototype, and
 * a `__proto__` tombstone must be stored as data instead of invoking the
 * prototype setter (#3307).
 */
const hasTombstone = (tombstones: FolderTombstones, folderId: string): boolean => (
  Object.prototype.hasOwnProperty.call(tombstones, folderId)
);

const setTombstone = (tombstones: FolderTombstones, folderId: string, deletedAt: number) => {
  Object.defineProperty(tombstones, folderId, { value: deletedAt, writable: true, enumerable: true, configurable: true });
};

const sameName = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

export const siblingName = (folder: SessionFolder) => JSON.stringify([folder.parentId ?? null, folder.name.trim().toLowerCase()]);

export const folderAliases = (folders: SessionFolder[]) => {
  const aliases = new Map<string, string>();
  for (const { id: folderId, mergedFolderIds } of folders) {
    for (const alias of mergedFolderIds ?? []) {
      if (alias > folderId && folderId < (aliases.get(alias) ?? alias)) aliases.set(alias, folderId);
    }
  }
  return aliases;
};

export const resolveFolderAlias = (id: string, aliases: ReadonlyMap<string, string>) => {
  let resolved = id;
  for (let next = aliases.get(resolved); next !== undefined && next < resolved; next = aliases.get(resolved)) resolved = next;
  return resolved;
};

export const joinSiblingFolders = (first: SessionFolder, second: SessionFolder, winner = first): SessionFolder => {
  const sessionSources = { ...first.sessionSources, ...second.sessionSources, ...winner.sessionSources };
  const mergedFolderIds = [...new Set([...(first.mergedFolderIds ?? []), ...(second.mergedFolderIds ?? [])])].sort();
  return {
    ...winner,
    sessionIds: [...new Set([...first.sessionIds, ...second.sessionIds])],
    sessionSources: Object.keys(sessionSources).length > 0 ? sessionSources : undefined,
    mergedFolderIds: mergedFolderIds.length > 0 ? mergedFolderIds : undefined,
  };
};

const withoutSessions = (folders: SessionFolder[], sessionIds: Set<string>) => {
  let changed = false;
  const next = folders.map((folder) => {
    const kept = folder.sessionIds.filter((sessionId) => !sessionIds.has(sessionId));
    if (kept.length === folder.sessionIds.length) return folder;
    changed = true;
    return { ...folder, sessionIds: kept };
  });
  return changed ? next : folders;
};

const folderHolding = (folders: SessionFolder[], sessionId: string) => (
  folders.find((folder) => folder.sessionIds.includes(sessionId))?.id ?? null
);

const chatsStillInPlace = (folders: SessionFolder[], sessionIds: string[], from: Record<string, string | null> | undefined) => (
  sessionIds.filter((sessionId) => {
    const expected = from?.[sessionId];
    if (expected === undefined) return true;
    const holding = folderHolding(folders, sessionId);
    return holding === expected || (holding === null && !folders.some((folder) => folder.id === expected));
  })
);

const descendantIds = (folders: SessionFolder[], rootIds: string[]) => {
  const result = new Set(rootIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parentId && result.has(folder.parentId) && !result.has(folder.id)) {
        result.add(folder.id);
        grew = true;
      }
    }
  }
  return result;
};

const recentMemberRemovals = (stored: MemberTombstones | undefined, now: number): MemberTombstones => {
  const removals: MemberTombstones = Object.create(null);
  for (const [scopeKey, members] of Object.entries(stored ?? {})) {
    for (const [memberId, removedAt] of Object.entries(members)) {
      if (now - removedAt <= TOMBSTONE_TTL_MS) (removals[scopeKey] ??= Object.create(null))[memberId] = removedAt;
    }
  }
  return removals;
};

const importFolders = (foldersMap: SessionFoldersMap, deletedFolderIds: FolderTombstones, removedMemberIds: MemberTombstones, incomingMap: SessionFoldersMap, incomingDeletions: FolderTombstones | undefined, now: number) => {
  const membersBefore = Object.entries(foldersMap).map(([scopeKey, folders]) => [scopeKey, folders.flatMap((folder) => folder.sessionIds)] as const);
  for (const [folderId, deletedAt] of Object.entries(incomingDeletions ?? {})) {
    if (now - deletedAt > TOMBSTONE_TTL_MS) continue;
    setTombstone(deletedFolderIds, folderId, Math.max(hasTombstone(deletedFolderIds, folderId) ? (deletedFolderIds[folderId] ?? 0) : 0, deletedAt));
  }
  for (const [scopeKey, incomingFolders] of Object.entries(incomingMap)) {
    const folders = [...(getScopeFolders(foldersMap, scopeKey) ?? [])].filter((folder) => !hasTombstone(deletedFolderIds, folder.id));
    const folderIdsInOtherScopes = new Set(Object.entries(foldersMap)
      .filter(([storedScopeKey]) => storedScopeKey !== scopeKey)
      .flatMap(([, storedFolders]) => storedFolders.map((folder) => folder.id)));
    const filed = new Set([...folders.flatMap((folder) => folder.sessionIds), ...Object.keys(removedMemberIds[scopeKey] ?? {})]);
    const idMap = new Map<string, string>();
    const pending = incomingFolders.filter((folder) => !hasTombstone(deletedFolderIds, folder.id)
      && folder.id && folder.name.trim());
    const incomingIds = new Set(pending.map((folder) => folder.id));
    while (pending.length > 0) {
      const index = Math.max(0, pending.findIndex((folder) => !folder.parentId || !incomingIds.has(folder.parentId) || idMap.has(folder.parentId)));
      const folder = pending.splice(index, 1)[0];
      if (folder === undefined) throw new Error('Pending folder is missing');
      let parentId: string | null = null;
      const mappedParentId = folder.parentId ? idMap.get(folder.parentId) : undefined;
      if (mappedParentId !== undefined) parentId = mappedParentId;
      else if (folder.parentId && !incomingIds.has(folder.parentId) && folders.some((entry) => entry.id === folder.parentId)) parentId = folder.parentId;
      const target = folders.find((entry) => entry.id === folder.id)
        ?? folders.find((entry) => (entry.parentId ?? null) === parentId && sameName(entry.name, folder.name));
      const unfiled = [...new Set(folder.sessionIds)].filter((sessionId) => !filed.has(sessionId));
      for (const sessionId of unfiled) filed.add(sessionId);
      if (target) {
        idMap.set(folder.id, target.id);
        if (unfiled.length > 0) folders[folders.indexOf(target)] = joinSiblingFolders(target, { ...folder, sessionIds: unfiled });
        continue;
      }
      // An import cannot move or overwrite a folder owned by another scope:
      // a colliding incoming id is remapped to a fresh unique id (children
      // follow through idMap, chats stay filed) instead of dropping the
      // folder silently.
      let storedId = folder.id;
      if (folderIdsInOtherScopes.has(storedId)) {
        const taken = new Set([...folderIdsInOtherScopes, ...folders.map((entry) => entry.id), ...incomingFolders.map((entry) => entry.id), ...idMap.values(), ...Object.keys(deletedFolderIds)]);
        storedId = `${folder.id}--imported`;
        let suffix = 1;
        while (taken.has(storedId)) {
          suffix += 1;
          storedId = `${folder.id}--imported-${suffix}`;
        }
      }
      idMap.set(folder.id, storedId);
      folders.push({ id: storedId, name: folder.name.trim(), sessionIds: unfiled, createdAt: folder.createdAt, parentId });
    }
    setScopeFolders(foldersMap, scopeKey, folders);
  }
  for (const [scopeKey, folders] of Object.entries(foldersMap)) {
    const kept = folders.filter((folder) => !hasTombstone(deletedFolderIds, folder.id));
    if (kept.length > 0) setScopeFolders(foldersMap, scopeKey, kept);
    else delete foldersMap[scopeKey];
  }
  for (const [scopeKey, memberIds] of membersBefore) {
    const held = new Set((getScopeFolders(foldersMap, scopeKey) ?? []).flatMap((folder) => folder.sessionIds));
    for (const memberId of memberIds) {
      if (!held.has(memberId)) (removedMemberIds[scopeKey] ??= Object.create(null))[memberId] = now;
    }
  }
};

const hasFiniteRevision = (value: unknown): value is number => Number.isFinite(value);

export const applyFolderChanges = (snapshot: StoredFolderSnapshot, changes: FolderChange[], now: number): FolderChangesResult => {
  const foldersMap = { ...snapshot.foldersMap };
  const deletedFolderIds: FolderTombstones = {};
  for (const [folderId, deletedAt] of Object.entries(snapshot.deletedFolderIds ?? {})) {
    if (now - deletedAt <= TOMBSTONE_TTL_MS) setTombstone(deletedFolderIds, folderId, deletedAt);
  }
  const removedMemberIds = recentMemberRemovals(snapshot.removedMemberIds, now);
  let collapsedFolderIds = snapshot.collapsedFolderIds ?? [];
  const before = JSON.stringify([foldersMap, deletedFolderIds, removedMemberIds]);

  const setScope = (scopeKey: string, folders: SessionFolder[]) => {
    const kept = new Set(folders.flatMap((folder) => folder.sessionIds));
    for (const memberId of (getScopeFolders(foldersMap, scopeKey) ?? []).flatMap((folder) => folder.sessionIds)) {
      if (!kept.has(memberId)) (removedMemberIds[scopeKey] ??= Object.create(null))[memberId] = now;
    }
    if (folders.length > 0) setScopeFolders(foldersMap, scopeKey, folders);
    else delete foldersMap[scopeKey];
  };
  const forgetRemovals = (scopeKey: string, memberIds: Iterable<string>) => {
    const removed = removedMemberIds[scopeKey];
    if (removed === undefined) return;
    for (const memberId of memberIds) delete removed[memberId];
    if (Object.keys(removed).length === 0) delete removedMemberIds[scopeKey];
  };
  const removeFolders = (scopeKey: string, folderIds: string[]) => {
    const folders = getScopeFolders(foldersMap, scopeKey) ?? [];
    const removed = descendantIds(folders, folderIds);
    for (const folderId of removed) setTombstone(deletedFolderIds, folderId, now);
    setScope(scopeKey, folders.filter((folder) => !removed.has(folder.id)));
  };

  for (const change of changes) {
    switch (change.type) {
      case 'create': {
        const folders = getScopeFolders(foldersMap, change.scopeKey) ?? [];
        if (Object.values(foldersMap).some((scopeFolders) => scopeFolders.some((folder) => folder.id === change.folder.id))) break;
        delete deletedFolderIds[change.folder.id];
        const parentId = change.folder.parentId && folders.some((folder) => folder.id === change.folder.parentId)
          ? change.folder.parentId
          : null;
        const { id: folderId, name: folderName, createdAt } = change.folder;
        setScope(change.scopeKey, [...folders, { id: folderId, name: folderName, sessionIds: [], createdAt, parentId }]);
        break;
      }
      case 'rename': {
        const folders = getScopeFolders(foldersMap, change.scopeKey) ?? [];
        if (!folders.some((folder) => folder.id === change.folderId && folder.name !== change.name)) break;
        setScope(change.scopeKey, folders.map((folder) => (folder.id === change.folderId ? { ...folder, name: change.name } : folder)));
        break;
      }
      case 'delete':
        removeFolders(change.scopeKey, change.folderIds);
        break;
      case 'assign': {
        const folders = getScopeFolders(foldersMap, change.scopeKey) ?? [];
        const target = folders.find((folder) => folder.id === change.folderId);
        if (!target) break;
        const moving = new Set(chatsStillInPlace(folders, change.sessionIds, change.from));
        forgetRemovals(change.scopeKey, moving);
        const settled = [...moving].every((sessionId) => target.sessionIds.includes(sessionId))
          && folders.every((folder) => folder === target || !folder.sessionIds.some((sessionId) => moving.has(sessionId)));
        if (settled) break;
        const sources = folders.flatMap((folder) => Object.entries(folder.sessionSources ?? {})
          .filter(([sessionId]) => moving.has(sessionId) && folder.sessionIds.includes(sessionId)));
        setScope(change.scopeKey, withoutSessions(folders, moving).map((folder) => (
          folder.id === change.folderId ? {
            ...folder, sessionIds: [...folder.sessionIds, ...moving],
            sessionSources: sources.length ? { ...folder.sessionSources, ...Object.fromEntries(sources) } : folder.sessionSources,
          } : folder
        )));
        break;
      }
      case 'unassign': {
        const folders = getScopeFolders(foldersMap, change.scopeKey) ?? [];
        setScope(change.scopeKey, withoutSessions(folders, new Set(chatsStillInPlace(folders, change.sessionIds, change.from))));
        break;
      }
      case 'forget-sessions': {
        const forgotten = new Set(change.sessionIds);
        for (const [scopeKey, folders] of Object.entries(foldersMap)) setScope(scopeKey, withoutSessions(folders, forgotten));
        break;
      }
      case 'forget-scopes':
        for (const scopeKey of change.scopeKeys) {
          removeFolders(scopeKey, (getScopeFolders(foldersMap, scopeKey) ?? []).map((folder) => folder.id));
        }
        break;
      case 'import':
        importFolders(foldersMap, deletedFolderIds, removedMemberIds, change.foldersMap, change.deletedFolderIds, now);
        break;
    }
  }

  if (JSON.stringify([foldersMap, deletedFolderIds, removedMemberIds]) === before) return { snapshot, changed: false };
  const known = new Set(Object.values(foldersMap).flatMap((folders) => folders.map((folder) => folder.id)));
  collapsedFolderIds = collapsedFolderIds.filter((folderId) => known.has(folderId));
  const updatedAt = Math.max(now, (hasFiniteRevision(snapshot.updatedAt) ? snapshot.updatedAt : 0) + 1);
  return {
    snapshot: {
      ...snapshot, foldersMap, collapsedFolderIds, deletedFolderIds, removedMemberIds, updatedAt,
      folderOrder: snapshot.folderOrder && Object.fromEntries(Object.entries(snapshot.folderOrder).filter(([scope]) =>
        JSON.stringify((getScopeFolders(snapshot.foldersMap, scope) ?? []).map(({ id: folderId }) => folderId))
        === JSON.stringify((getScopeFolders(foldersMap, scope) ?? []).map(({ id: folderId }) => folderId)),
      )),
    },
    changed: true,
  };
};
