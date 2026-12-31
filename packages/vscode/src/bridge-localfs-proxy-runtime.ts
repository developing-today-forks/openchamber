import * as fs from 'fs';
import * as path from 'path';
import { parseFileNameQuery } from '../../web/server/lib/fs/relative-path-query.js';
import { createWorkspaceFileNameIndex } from '../../web/server/lib/fs/workspace-file-names.js';
import { getFsMimeType, normalizeFsPath, resolveFileReadPath, type FsReadPathResolution } from './bridge-fs-helpers-runtime';
import { spawnGit } from './bridge-git-process-runtime';
import { getGitApi } from './gitService';

type ApiProxyResponsePayload = {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
};

const workspaceFileNames = createWorkspaceFileNameIndex({ spawn: spawnGit, resolveGitBinary: async () => (await getGitApi())?.git.path || 'git' });

export const base64EncodeUtf8 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

export const collectHeaders = (headers: Headers) => {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
};

export const buildUnavailableApiResponse = (): ApiProxyResponsePayload => {
  const body = JSON.stringify({ error: 'OpenCode API unavailable' });
  return {
    status: 503,
    headers: { 'content-type': 'application/json' },
    bodyBase64: base64EncodeUtf8(body),
  };
};

export const sanitizeForwardHeaders = (input: Record<string, string> | undefined) => {
  const headers = { ...(input || {}) };
  delete headers['content-length'];
  delete headers['host'];
  delete headers['connection'];
  return headers;
};

// Local-fs proxy read caps (#1027): the bridge answers with the whole file
// base64-encoded inside one JSON payload, so neither read route can stream
// and an uncapped file is held in memory several times over (Buffer, base64
// string, payload copy). The text route is capped tighter because its body
// is ALSO a UTF-8 string copy: 16 MiB of text is already a ~21 MiB payload,
// and no legitimate editor text file approaches it. The raw route serves
// previews and media, so it takes the larger of the two caps.
export const LOCAL_FS_READ_MAX_BYTES = 16 * 1024 * 1024;
export const LOCAL_FS_RAW_MAX_BYTES = 50 * 1024 * 1024;

// During-read bounded file read, mirroring the web server's shared
// standard (packages/web/server/lib/shared/bounded-file-read.js,
// design #1254), which this package cannot import: the cap is
// enforced during the read, judged from the opened handle, so a file
// grown past the cap after the caller's stat — or swapped for a
// non-regular file — is refused having buffered at most the cap + 1
// byte. O_NONBLOCK (POSIX only) keeps open() itself from blocking on
// a FIFO with no writer before the handle stat can reject it.
const readBoundedLocalFile = async (
  filePath: string,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: 'missing' | 'not-regular' | 'too-large' }> => {
  const openFlags = process.platform === 'win32' ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, openFlags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: false, reason: 'missing' };
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, reason: 'not-regular' };
    if (stat.size > maxBytes) return { ok: false, reason: 'too-large' };
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) return { ok: false, reason: 'too-large' };
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  } finally {
    await handle.close();
  }
};

const buildProxyJsonError = (status: number, error: string): ApiProxyResponsePayload => ({
  status,
  headers: { 'content-type': 'application/json' },
  bodyBase64: base64EncodeUtf8(JSON.stringify({ error })),
});

const normalizeFsProxyPath = (pathname: string): '/api/fs/stat' | '/api/fs/read' | '/api/fs/raw' | null => {
  if (pathname === '/api/fs/stat' || pathname === '/fs/stat') return '/api/fs/stat';
  if (pathname === '/api/fs/read' || pathname === '/fs/read') return '/api/fs/read';
  if (pathname === '/api/fs/raw' || pathname === '/fs/raw') return '/api/fs/raw';
  return null;
};

export const tryHandleLocalFsProxy = async (method: string, requestPath: string, requestDirectory: string | null): Promise<ApiProxyResponsePayload | null> => {
  let parsed: URL;
  try {
    parsed = new URL(requestPath, 'https://openchamber.local');
  } catch {
    return buildProxyJsonError(400, 'Invalid request path');
  }

  const readMethod = method === 'GET' || method === 'HEAD';

  if (parsed.pathname === '/api/fs/find-by-name') {
    if (!readMethod) return buildProxyJsonError(405, 'Method not allowed');
    const name = parseFileNameQuery(parsed.searchParams.get('name') ?? '');
    if (!name) return buildProxyJsonError(400, 'A plain file name or a relative path suffix is required');
    const directory = requestDirectory?.trim() ?? '';
    if (!path.isAbsolute(directory)) return buildProxyJsonError(400, 'Active workspace is required');
    const access = await resolveFileReadPath(directory, directory);
    if (!access.ok) return buildProxyJsonError(access.status, access.error);
    const find = parsed.searchParams.get('live') === 'true' ? workspaceFileNames.findLive : workspaceFileNames.find;
    const paths = await find(path.resolve(directory), name);
    if (!paths) return buildProxyJsonError(500, 'Could not list the workspace files');
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      bodyBase64: base64EncodeUtf8(JSON.stringify({ paths })),
    };
  }

  const fsProxyPath = normalizeFsProxyPath(parsed.pathname);
  if (parsed.pathname === '/api/fs/directory-stat' || parsed.pathname === '/api/fs/directory-stats') {
    return buildProxyJsonError(501, 'Directory availability probes are not supported in the VS Code runtime');
  }
  if (/^\/api\/openchamber\/sessions\/[^/]+\/markdown-image-grants$/.test(parsed.pathname)) {
    return buildProxyJsonError(501, 'Markdown image grants are not supported in the VS Code runtime');
  }
  if (!fsProxyPath) {
    return null;
  }

  if (!readMethod) {
    return buildProxyJsonError(405, 'Method not allowed');
  }

  const targetPath = parsed.searchParams.get('path') || '';
  const optional = parsed.searchParams.get('optional') === 'true';
  const resolution: FsReadPathResolution = await resolveFileReadPath(
    targetPath,
    parsed.searchParams.get('directory') || undefined,
  );
  if (!resolution.ok) {
    if (fsProxyPath === '/api/fs/stat' && optional && resolution.status === 404) {
      return {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
        bodyBase64: base64EncodeUtf8(JSON.stringify({ path: targetPath, exists: false })),
      };
    }
    return buildProxyJsonError(resolution.status, resolution.error);
  }

  try {
    const stats = await fs.promises.stat(resolution.resolvedPath);
    if (!stats.isFile()) {
      return buildProxyJsonError(400, 'Specified path is not a file');
    }

    if (fsProxyPath === '/api/fs/stat') {
      return {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
        bodyBase64: base64EncodeUtf8(JSON.stringify({
          path: normalizeFsPath(resolution.resolvedPath),
          isFile: true,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        })),
      };
    }

    const maxBytes = fsProxyPath === '/api/fs/read' ? LOCAL_FS_READ_MAX_BYTES : LOCAL_FS_RAW_MAX_BYTES;
    const tooLarge = () => buildProxyJsonError(413, `File exceeds maximum size of ${maxBytes} bytes`);
    if (stats.size > maxBytes) {
      return tooLarge();
    }

    const bounded = await readBoundedLocalFile(resolution.resolvedPath, maxBytes);
    if (!bounded.ok) {
      if (bounded.reason === 'too-large') {
        return tooLarge();
      }
      if (bounded.reason === 'not-regular') {
        return buildProxyJsonError(400, 'Specified path is not a file');
      }
      // 'missing': the file vanished between the stat and the read.
      return buildProxyJsonError(404, 'File not found');
    }

    if (fsProxyPath === '/api/fs/read') {
      return {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        },
        bodyBase64: base64EncodeUtf8(bounded.buffer.toString('utf8')),
      };
    }

    return {
      status: 200,
      headers: {
        'content-type': getFsMimeType(resolution.resolvedPath),
        'cache-control': 'no-store',
      },
      bodyBase64: bounded.buffer.toString('base64'),
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') {
      if (fsProxyPath === '/api/fs/stat' && optional) {
        return {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          },
          bodyBase64: base64EncodeUtf8(JSON.stringify({ path: targetPath, exists: false })),
        };
      }
      return buildProxyJsonError(404, 'File not found');
    }
    if (fsProxyPath === '/api/fs/stat') {
      return buildProxyJsonError(500, 'Unable to stat file');
    }
    return buildProxyJsonError(500, 'Unable to read file');
  }
};
