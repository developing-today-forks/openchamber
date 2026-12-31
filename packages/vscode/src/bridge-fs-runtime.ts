import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { z } from 'zod';
import { GIT_CHECK_IGNORE_TIMEOUT_MS, MAX_FILE_ATTACH_SIZE_BYTES } from './bridge-fs-helpers-runtime';
import type { OpenCodeManager } from './opencode';
import type { BridgeResponse } from './bridge';
import { checkRevertRestorePaths, readUntrackedFolders, removeRevertedFolders, revertRestorePathsSchema, revertedFoldersBodySchema } from '../../web/server/lib/fs/reverted-folders.js';

const revertRestorePathsPayloadSchema = revertRestorePathsSchema.extend({ directory: z.string().trim().min(1) });
const revertedFoldersPayloadSchema = revertedFoldersBodySchema.extend({ directory: z.string().trim().min(1) });

type BridgeMessageInput = {
  id: string;
  type: string;
  payload?: unknown;
};

type FsAttachment = {
  name: string;
  mimeType: string;
  size: number;
  dataUrl: string;
};

type SkippedAttachment = {
  name: string;
  reason: string;
};

type ReadUriAsAttachmentResult =
  | { file: FsAttachment }
  | { skipped: SkippedAttachment };

type DirectoryEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
};

// Byte cap for the api:fs:read handler, matching the web twin
// (MAX_READ_BYTES in packages/web/server/lib/fs/routes.js) and the local-fs
// proxy twin (LOCAL_FS_READ_MAX_BYTES in bridge-localfs-proxy-runtime.ts).
const FS_READ_MAX_BYTES = 16 * 1024 * 1024;

// Decoded size of a base64 payload, judged without decoding it: every
// full group of 4 alphabet characters yields 3 bytes, a trailing group
// of 2 yields 1 and of 3 yields 2; '=' padding and whitespace carry no
// bytes. Exact for well-formed payloads (what the webview produces);
// for malformed ones it can only overestimate, because Buffer.from
// skips characters outside the alphabet — and the decoded bytes are
// re-judged after decoding regardless, mirroring readUriAsAttachment.
const base64DecodedSize = (base64: string): number => {
  const coreLength = base64.replace(/[\s=]/g, '').length;
  const remainder = coreLength % 4;
  return Math.floor(coreLength / 4) * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
};

const searchAbortControllers = new Map<string, AbortController>();

type FsDeps = {
  getOpenCodeConnection: () => Pick<ReturnType<OpenCodeManager['getDebugInfo']>, 'mode' | 'status'> | undefined;
  resolveUserPath: (value: string, baseDirectory: string) => string;
  listDirectoryEntries: (directoryPath: string) => Promise<DirectoryEntry[]>;
  normalizeFsPath: (value: string) => string;
  execGit: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  listGitIgnored: (cwd: string, paths: string[]) => Promise<Set<string>>;
  searchDirectory: (
    directory: string,
    query: string,
    limit: number | undefined,
    includeHidden: boolean,
    respectGitignore: boolean,
    signal?: AbortSignal,
  ) => Promise<Array<{ name: string; path: string; relativePath: string; extension: string | undefined }>>;
  resolveFileReadPath: (inputPath: string) => Promise<
    | { ok: true; resolvedPath: string }
    | { ok: false; status: number; error: string }
  >;
  resolveDirectoryListPath: (inputPath: string, workspaceRoot: string) => Promise<
    | { ok: true; resolvedPath: string }
    | { ok: false; status: number; error: string }
  >;
  resolveDirectoryCreatePath: (inputPath: string, workspaceRoot: string, additionalRoots?: string[]) => Promise<
    | { ok: true; resolvedPath: string }
    | { ok: false; status: number; error: string }
  >;
  resolveRevealPath: (inputPath: string, workspaceRoot: string, additionalRoots?: string[]) => Promise<
    | { ok: true; resolvedPath: string }
    | { ok: false; status: number; error: string }
  >;
  readUriAsAttachment: (uri: vscode.Uri, name: string) => Promise<ReadUriAsAttachmentResult>;
};

const runGitWithinTimeout = async (
  execGit: FsDeps['execGit'],
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number } | null> => {
  if (GIT_CHECK_IGNORE_TIMEOUT_MS <= 0) {
    return execGit(args, cwd);
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execGit(args, cwd),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), GIT_CHECK_IGNORE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
};

export async function handleFsBridgeMessage(
  message: BridgeMessageInput,
  deps: FsDeps,
): Promise<BridgeResponse | null> {
  const { id, type, payload } = message;

  switch (type) {
    case 'api:fs:list': {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
      const { path: targetPath, respectGitignore } = (payload || {}) as { path?: string; respectGitignore?: boolean };
      const target = targetPath || workspaceRoot;

      const resolution = await deps.resolveDirectoryListPath(target, workspaceRoot);
      if (!resolution.ok) {
        return { id, type, success: false, error: resolution.error };
      }
      const resolvedPath = resolution.resolvedPath;

      const entries = await deps.listDirectoryEntries(resolvedPath);
      const normalized = deps.normalizeFsPath(resolvedPath);

      if (!respectGitignore) {
        return { id, type, success: true, data: { entries, directory: normalized, path: normalized } };
      }

      const ignoredNames = await deps.listGitIgnored(resolvedPath, entries.map((entry) => entry.name).filter(Boolean));
      const filteredEntries = entries.filter((entry) => !ignoredNames.has(entry.name));
      return { id, type, success: true, data: { entries: filteredEntries, directory: normalized, path: normalized } };
    }

    case 'api:fs:search': {
      const { directory = '', query = '', limit, includeHidden, respectGitignore } = (payload || {}) as {
        directory?: string;
        query?: string;
        limit?: number;
        includeHidden?: boolean;
        respectGitignore?: boolean;
      };
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
      // Contain the search root to the active workspace before either search
      // path (RelativePattern or the recursive fallback) consumes it. The
      // shared directory resolver canonicalizes both sides, so a root that
      // escapes through an in-workspace symlink is refused, while a symlink
      // whose canonical target stays inside the workspace is allowed and is
      // searched at that target.
      const resolution = await deps.resolveDirectoryListPath(directory || workspaceRoot, workspaceRoot);
      if (!resolution.ok) {
        return { id, type, success: false, error: resolution.error };
      }
      const abort = new AbortController();
      searchAbortControllers.set(id, abort);
      try {
        const files = await deps.searchDirectory(resolution.resolvedPath, query, limit, Boolean(includeHidden), respectGitignore !== false, abort.signal);
        return { id, type, success: true, data: { files } };
      } finally {
        searchAbortControllers.delete(id);
      }
    }

    case 'api:fs:search:abort': {
      // SAFETY: the payload comes from the webview's own searchFilesRequest; an unknown id stops nothing.
      const { requestID = '' } = (payload || {}) as { requestID?: string };
      searchAbortControllers.get(requestID)?.abort();
      return { id, type, success: true };
    }

    case 'api:fs:mkdir': {
      const { path: target, allowOutsideWorkspace } = (payload || {}) as { path?: string; allowOutsideWorkspace?: unknown };
      if (!target) {
        return { id, type, success: false, error: 'Path is required' };
      }
      // The bridge holds no trusted directory grant, so a caller asking to
      // create outside the workspace is refused outright — the same
      // no-grant behaviour as the web route (POST /api/fs/mkdir in
      // packages/web/server/lib/fs/routes.ts).
      if (allowOutsideWorkspace) {
        return { id, type, success: false, error: 'Outside workspace directory creation requires a grant' };
      }
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
      const chatsRoot = path.join(os.homedir(), '.config', 'openchamber', 'chats');
      const resolution = await deps.resolveDirectoryCreatePath(target, workspaceRoot, [chatsRoot]);
      if (!resolution.ok) {
        return { id, type, success: false, error: resolution.error };
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(resolution.resolvedPath));
      return { id, type, success: true, data: { success: true, path: deps.normalizeFsPath(resolution.resolvedPath) } };
    }

    case 'api:fs/home': {
      const home = os.homedir();
      const chatsRoot = path.join(home, '.config', 'openchamber', 'chats');
      const canonicalChatsRoot = await fs.promises.realpath(chatsRoot).catch(() => undefined);
      const data = canonicalChatsRoot
        ? {
          home: deps.normalizeFsPath(home),
          chatsRoot: deps.normalizeFsPath(chatsRoot),
          canonicalChatsRoot: deps.normalizeFsPath(canonicalChatsRoot),
        }
        : {
          home: deps.normalizeFsPath(home),
          chatsRoot: deps.normalizeFsPath(chatsRoot),
        };
      return { id, type, success: true, data };
    }

    case 'api:fs:read': {
      const target = (payload as { path: string })?.path;
      if (!target) {
        return { id, type, success: false, error: 'Path is required' };
      }

      const resolution = await deps.resolveFileReadPath(target);
      if (!resolution.ok) {
        return { id, type, success: false, error: resolution.error };
      }

      try {
        const stats = await fs.promises.stat(resolution.resolvedPath);
        if (stats.size > FS_READ_MAX_BYTES) {
          return { id, type, success: false, error: `File exceeds maximum size of ${FS_READ_MAX_BYTES} bytes` };
        }
        // Read at most one byte past the cap, so a file that grows between
        // the stat and the read is refused from a bounded buffer instead of
        // being buffered whole.
        const handle = await fs.promises.open(resolution.resolvedPath, 'r');
        let content: string;
        try {
          const buffer = Buffer.alloc(FS_READ_MAX_BYTES + 1);
          let bytesRead = 0;
          while (bytesRead < buffer.length) {
            const { bytesRead: chunk } = await handle.read(buffer, bytesRead, buffer.length - bytesRead, null);
            if (chunk === 0) break;
            bytesRead += chunk;
          }
          if (bytesRead > FS_READ_MAX_BYTES) {
            return { id, type, success: false, error: `File exceeds maximum size of ${FS_READ_MAX_BYTES} bytes` };
          }
          content = buffer.toString('utf8', 0, bytesRead);
        } finally {
          await handle.close();
        }
        return { id, type, success: true, data: { content, path: deps.normalizeFsPath(resolution.resolvedPath) } };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to read file';
        return { id, type, success: false, error: message };
      }
    }

    case 'api:fs:stat': {
      const target = (payload as { path: string })?.path;
      if (!target) {
        return { id, type, success: false, error: 'Path is required' };
      }

      const resolution = await deps.resolveFileReadPath(target);
      if (!resolution.ok) {
        return { id, type, success: false, error: resolution.error };
      }

      try {
        const stats = await fs.promises.stat(resolution.resolvedPath);
        if (!stats.isFile()) {
          return { id, type, success: false, error: 'Specified path is not a file' };
        }

        return {
          id,
          type,
          success: true,
          data: {
            path: deps.normalizeFsPath(resolution.resolvedPath),
            isFile: true,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to stat file';
        return { id, type, success: false, error: message };
      }
    }

    case 'api:files/pick': {
      const options = payload as { allowMany?: boolean; extensions?: unknown };
      const allowMany = options?.allowMany !== false;
      const extensions = Array.isArray(options?.extensions)
        ? options.extensions.filter((extension): extension is string => typeof extension === 'string' && extension.length > 0)
        : [];
      const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri;

      const picks = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: allowMany,
        defaultUri,
        openLabel: 'Attach',
        filters: extensions.length > 0 ? { Files: extensions } : undefined,
      });

      if (!picks || picks.length === 0) {
        return { id, type, success: true, data: { files: [], skipped: [] } };
      }

      const files: FsAttachment[] = [];
      const skipped: SkippedAttachment[] = [];
      for (const uri of picks) {
        const result = await deps.readUriAsAttachment(uri, path.basename(uri.fsPath || uri.path || uri.toString()));
        if ('file' in result) {
          files.push(result.file);
        } else {
          skipped.push(result.skipped);
        }
      }

      return { id, type, success: true, data: { files, skipped } };
    }

    case 'api:files/save-image': {
      const rawFileName = (payload as { fileName?: unknown })?.fileName;
      const rawDataUrl = (payload as { dataUrl?: unknown })?.dataUrl;
      const dataUrl = typeof rawDataUrl === 'string' ? rawDataUrl.trim() : '';
      if (!dataUrl.startsWith('data:image/')) {
        return { id, type, success: false, error: 'Invalid image payload' };
      }

      const commaIndex = dataUrl.indexOf(',');
      if (commaIndex === -1) {
        return { id, type, success: false, error: 'Invalid image data URL' };
      }

      // Judge the payload before the dialog and before decoding: the
      // read side refuses attachments over the cap, and an oversized
      // export must not be buffered whole in the extension host just
      // to be written out again. A refused save writes nothing.
      const base64 = dataUrl.slice(commaIndex + 1);
      if (base64DecodedSize(base64) > MAX_FILE_ATTACH_SIZE_BYTES) {
        return { id, type, success: false, error: `File exceeds maximum size of ${MAX_FILE_ATTACH_SIZE_BYTES} bytes` };
      }

      const defaultFileName = typeof rawFileName === 'string' && rawFileName.trim().length > 0
        ? rawFileName.trim()
        : `message-${Date.now()}.png`;

      const saveUri = await vscode.window.showSaveDialog({
        saveLabel: 'Save image',
        defaultUri: vscode.workspace.workspaceFolders?.[0]
          ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, defaultFileName)
          : undefined,
        filters: { Images: ['png'] },
      });

      if (!saveUri) {
        return { id, type, success: true, data: { saved: false, canceled: true } };
      }

      const bytes = Buffer.from(base64, 'base64');
      if (bytes.byteLength > MAX_FILE_ATTACH_SIZE_BYTES) {
        return { id, type, success: false, error: `File exceeds maximum size of ${MAX_FILE_ATTACH_SIZE_BYTES} bytes` };
      }
      await vscode.workspace.fs.writeFile(saveUri, bytes);

      return { id, type, success: true, data: { saved: true, path: saveUri.fsPath || saveUri.toString() } };
    }

    case 'api:files/save-markdown': {
      const rawFileName = (payload as { fileName?: unknown })?.fileName;
      const rawContent = (payload as { content?: unknown })?.content;
      const content = typeof rawContent === 'string' ? rawContent : '';
      if (!content) {
        return { id, type, success: false, error: 'Invalid markdown payload' };
      }

      // The same cap as save-image and the attachment read path,
      // judged on UTF-8 bytes before the dialog and before the
      // payload is buffered for the write. A refused save writes
      // nothing.
      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_ATTACH_SIZE_BYTES) {
        return { id, type, success: false, error: `File exceeds maximum size of ${MAX_FILE_ATTACH_SIZE_BYTES} bytes` };
      }

      const defaultFileName = typeof rawFileName === 'string' && rawFileName.trim().length > 0
        ? rawFileName.trim()
        : `session-${Date.now()}.md`;

      const saveUri = await vscode.window.showSaveDialog({
        saveLabel: 'Export session',
        defaultUri: vscode.workspace.workspaceFolders?.[0]
          ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, defaultFileName)
          : undefined,
        filters: { Markdown: ['md'] },
      });

      if (!saveUri) {
        return { id, type, success: true, data: { saved: false, canceled: true } };
      }

      await vscode.workspace.fs.writeFile(saveUri, Buffer.from(content, 'utf8'));

      return { id, type, success: true, data: { saved: true, path: saveUri.fsPath || saveUri.toString() } };
    }

    case 'api:fs:reverted-folders:check-restore': {
      const input = revertRestorePathsPayloadSchema.safeParse(payload);
      if (!input.success) return { id, type, success: false, error: 'directory and files are required' };
      const connection = deps.getOpenCodeConnection();
      if (connection?.status !== 'connected' || connection.mode === 'external') {
        return { id, type, success: false, error: 'Cannot verify that OpenCode shares this filesystem' };
      }
      const directory = await fs.promises.realpath(input.data.directory);
      const data = await checkRevertRestorePaths(directory, input.data.files, { fsPromises: fs.promises, path });
      return { id, type, success: true, data };
    }

    case 'api:fs:reverted-folders:remove': {
      const input = revertedFoldersPayloadSchema.safeParse(payload);
      if (!input.success) {
        return { id, type, success: false, error: 'directory, files and turns are required' };
      }
      const { directory, ...folders } = input.data;
      const canonical = await fs.promises.realpath(directory).catch(() => null);
      if (!canonical) {
        return { id, type, success: false, error: 'Directory not found' };
      }
      const readGit = async (args: string[]) => {
        const result = await runGitWithinTimeout(deps.execGit, args, canonical).catch(() => null);
        return result?.exitCode === 0 ? result.stdout : null;
      };
      const listUntrackedFolders = () => readUntrackedFolders(readGit);
      const removed = await removeRevertedFolders({ directory: canonical, ...folders }, { fsPromises: fs.promises, path, listUntrackedFolders });
      return { id, type, success: true, data: { removed } };
    }

    case 'api:fs:reveal': {
      const targetPath = (payload as { path?: unknown })?.path;
      const value = typeof targetPath === 'string' ? targetPath.trim() : '';
      if (!value) {
        return { id, type, success: false, error: 'Path is required' };
      }

      try {
        // Reveal is a host-side capability: only a local file path inside
        // the active workspace (or the managed chats root) may be handed to
        // the OS file browser. A non-file URI names no local path to
        // contain, so it is refused rather than passed through.
        let fsPath = value;
        if (value.includes('://')) {
          const uri = vscode.Uri.parse(value);
          if (uri.scheme !== 'file') {
            return { id, type, success: false, error: 'Only local file paths can be revealed' };
          }
          fsPath = uri.fsPath;
        }
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
        const chatsRoot = path.join(os.homedir(), '.config', 'openchamber', 'chats');
        const resolution = await deps.resolveRevealPath(fsPath, workspaceRoot, [chatsRoot]);
        if (!resolution.ok) {
          return { id, type, success: false, error: resolution.error };
        }
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(resolution.resolvedPath));
        return { id, type, success: true, data: { success: true } };
      } catch {
        return { id, type, success: false, error: 'Failed to reveal path' };
      }
    }

    default:
      return null;
  }
}
