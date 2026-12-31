import type nodeFsPromises from 'node:fs/promises';
import type nodePath from 'node:path';
import { z } from 'zod';

import { canonicalDirectoryPath } from './canonical-path.js';
import { containedPathOrChatFolder, isPathWithinRoot, isProtectedFsMutationTarget } from './workspace-target.js';
import { checkRevertRestorePaths, removeRevertedFolders, revertRestorePathsSchema, revertedFoldersBodySchema, type UntrackedFolders } from './reverted-folders.js';
import { isRecord, isString } from '../shared/object-guards.js';
import type { Application, Request, Response } from '../shared/http-contracts.js';

type WorkspaceTarget = { ok: true; base: string; resolved: string } | { ok: false; error: string };

export type RemovalRouteDependencies = {
  fsPromises: typeof nodeFsPromises;
  path: typeof nodePath;
  os: { homedir: () => string };
  managedRoots: string[];
  chatsRoots: string[];
  resolveWorkspaceTarget: (req: Request, targetPath: string) => Promise<WorkspaceTarget>;
  resolveProjectDirectory: (req: Request) => Promise<{ directory: string | null; requestedDirectory?: string | null; error?: string | null }>;
  isOsPermissionError: (error: unknown) => error is { code: 'EACCES' | 'EPERM' };
  sendOsPermissionDenied: (res: Response, message: string) => Response;
  openCodeSharesFilesystem: () => boolean;
  listUntrackedFolders: (directory: string) => Promise<UntrackedFolders>;
};

const fsErrorSchema = z.object({ code: z.string().optional(), message: z.string().optional() });

export const registerRemovalRoutes = (app: Application, {
  fsPromises,
  path,
  os,
  managedRoots,
  chatsRoots,
  resolveWorkspaceTarget,
  resolveProjectDirectory,
  isOsPermissionError,
  sendOsPermissionDenied,
  openCodeSharesFilesystem,
  listUntrackedFolders,
}: RemovalRouteDependencies) => {
  app.post('/api/fs/delete', async (req, res) => {
    const targetPath = isRecord(req.body) ? req.body.path : undefined;
    if (!targetPath || !isString(targetPath)) {
      return res.status(400).json({ error: 'Path is required' });
    }

    try {
      const resolved = await resolveWorkspaceTarget(req, targetPath);
      if (!resolved.ok) {
        return res.status(400).json({ error: resolved.error });
      }

      const canonicalBase = await canonicalDirectoryPath(resolved.base, fsPromises, path).catch(() => path.resolve(resolved.base));
      if (
        path.resolve(resolved.resolved) === path.resolve(resolved.base)
        || path.resolve(resolved.resolved) === canonicalBase
      ) {
        return res.status(400).json({ error: 'Cannot delete a workspace or managed root' });
      }

      // A chat's session folder under a chats root that the project contains
      // lexically but a link puts elsewhere falls back to the chats root as
      // the base (containedPathOrChatFolder, #7423).
      const canonicalParent = await fsPromises.realpath(path.dirname(resolved.resolved));
      const deletePath = isPathWithinRoot(canonicalParent, canonicalBase, path, os)
        ? path.join(canonicalParent, path.basename(resolved.resolved))
        : await containedPathOrChatFolder(resolved, chatsRoots, { fsPromises, path, os });
      if (!deletePath || isProtectedFsMutationTarget(resolved.resolved) || isProtectedFsMutationTarget(deletePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const canonicalTarget = await fsPromises.realpath(deletePath).catch(() => deletePath);
      const protectedRoots = [...new Set([resolved.base, ...managedRoots, ...chatsRoots])];
      const canonicalProtectedRoots = await Promise.all(protectedRoots.map((root) => (
        canonicalDirectoryPath(root, fsPromises, path).catch(() => path.resolve(root))
      )));
      // A recursive delete of a directory that contains a protected root
      // (for example a relocated chats root under the config root) would
      // remove that root too.
      if (canonicalProtectedRoots.some((root) => isPathWithinRoot(root, canonicalTarget, path, os))) {
        return res.status(400).json({ error: 'Cannot delete a workspace or managed root' });
      }

      await fsPromises.rm(deletePath, { recursive: true, force: true });
      return res.json({ success: true, path: deletePath });
    } catch (error) {
      const failure = fsErrorSchema.safeParse(error).data;
      if (failure?.code === 'ENOENT') {
        return res.status(404).json({ error: 'File or directory not found' });
      }
      if (isOsPermissionError(error)) {
        return sendOsPermissionDenied(res, 'Access denied');
      }
      console.error('Failed to delete path:', error);
      return res.status(500).json({ error: failure?.message || 'Failed to delete path' });
    }
  });

  app.post('/api/fs/reverted-folders/check-restore', async (req, res) => {
    const input = revertRestorePathsSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'files are required' });
    if (!openCodeSharesFilesystem()) return res.status(501).json({ error: 'Cannot verify that OpenCode shares this filesystem' });
    const project = await resolveProjectDirectory(req);
    if (!project.directory) return res.status(400).json({ error: project.error || 'Directory is required' });

    return res.json(await checkRevertRestorePaths(project.directory, input.data.files, { fsPromises, path }));
  });

  app.post('/api/fs/reverted-folders/remove', async (req, res) => {
    const input = revertedFoldersBodySchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: 'files and turns are required' });
    }
    const project = await resolveProjectDirectory(req);
    if (!project.directory) {
      return res.status(400).json({ error: project.error || 'Directory is required' });
    }
    const removed = await removeRevertedFolders({ directory: project.directory, ...input.data }, { fsPromises, path, listUntrackedFolders });
    return res.json({ removed });
  });
};
