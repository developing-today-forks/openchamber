import type nodeFsPromises from 'node:fs/promises';
import type nodePath from 'node:path';

import { checkProtectedMutationTarget } from '../protected-paths.js';
import { canonicalDirectoryPath } from './canonical-path.js';

type PathModule = typeof nodePath;
type RealPath = Pick<typeof nodeFsPromises, 'realpath'>;
type HomeSource = { homedir: () => string };
type ResolvedTarget = { base: string; resolved: string };
type TargetDeps = { fsPromises: RealPath; path: PathModule; os: HomeSource };

const isMissingPathError = (error: unknown): error is { code: 'ENOENT' } => (
  error !== null && (typeof error === 'object' || typeof error === 'function')
  && 'code' in error && error.code === 'ENOENT'
);

export const isPathWithinRoot = (resolvedPath: string, rootPath: string | null | undefined, path: PathModule, os: HomeSource) => {
  const resolvedRoot = path.resolve(rootPath || os.homedir());
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  return true;
};

export const canonicalizeFinishedPath = async (targetPath: string, fsPromises: RealPath, path: PathModule) => (
  path.join(
    await canonicalDirectoryPath(path.dirname(targetPath), fsPromises, path),
    path.basename(targetPath),
  )
);

const canonicalBasePath = (base: string, fsPromises: RealPath, path: PathModule) => (
  canonicalDirectoryPath(base, fsPromises, path).catch(() => path.resolve(base))
);

export const containedPath = async (resolved: ResolvedTarget, { fsPromises, path, os }: TargetDeps) => {
  const canonicalBase = await canonicalBasePath(resolved.base, fsPromises, path);
  const target = await canonicalizeFinishedPath(resolved.resolved, fsPromises, path);
  return isPathWithinRoot(target, canonicalBase, path, os) ? target : null;
};

const containedChatSessionFolder = async (target: string, chatsRoots: string[], deps: TargetDeps) => {
  const { path, os } = deps;
  for (const base of chatsRoots) {
    if (!isPathWithinRoot(target, base, path, os)) continue;
    const [day, folder, ...nested] = path.relative(base, target).split(path.sep);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day ?? '') && folder?.startsWith('session-') && nested.length === 0) {
      return containedPath({ base, resolved: target }, deps);
    }
  }
  return null;
};

export const containedPathOrChatFolder = async (resolved: ResolvedTarget, chatsRoots: string[], deps: TargetDeps) => (
  await containedPath(resolved, deps) ?? containedChatSessionFolder(resolved.resolved, chatsRoots, deps)
);

export const isProtectedFsMutationTarget = (targetPath: string, mode: 'write' | 'mkdir' = 'write') =>
  checkProtectedMutationTarget(targetPath, { mode }).blocked;

export const containedMkdirPath = async (resolved: ResolvedTarget, chatsRoots: string[], deps: TargetDeps) => {
  const target = deps.path.resolve(resolved.resolved) === deps.path.resolve(resolved.base)
    ? await canonicalBasePath(resolved.base, deps.fsPromises, deps.path)
    : await containedPathOrChatFolder(resolved, chatsRoots, deps);
  return target && !isProtectedFsMutationTarget(target, 'mkdir') ? target : null;
};

export const containedWritePath = async (resolved: ResolvedTarget, { fsPromises, path, os }: TargetDeps) => {
  const canonicalBase = await canonicalBasePath(resolved.base, fsPromises, path);
  const writePath = await fsPromises.realpath(resolved.resolved).catch(async (error) => {
    if (isMissingPathError(error)) {
      return canonicalizeFinishedPath(resolved.resolved, fsPromises, path);
    }
    throw error;
  });
  if (!isPathWithinRoot(writePath, canonicalBase, path, os)) return null;
  if (isProtectedFsMutationTarget(resolved.resolved) || isProtectedFsMutationTarget(writePath)) return null;
  return writePath;
};

export const containedRenamePaths = async (source: ResolvedTarget, destination: ResolvedTarget, deps: TargetDeps) => {
  const [sourcePath, destinationPath] = await Promise.all([
    containedPath(source, deps),
    containedPath(destination, deps),
  ]);
  if (!sourcePath || !destinationPath) return null;
  if (
    isProtectedFsMutationTarget(source.resolved)
    || isProtectedFsMutationTarget(sourcePath)
    || isProtectedFsMutationTarget(destination.resolved)
    || isProtectedFsMutationTarget(destinationPath)
  ) {
    return null;
  }
  return { sourcePath, destinationPath };
};
