// Containment gate for the desktop_read_file IPC handler (#2717).
//
// The handler used to validate the renderer-supplied path lexically:
// path.resolve, then home/tmp prefix, denied-segment, and basename
// checks computed from the unresolved path. fsp.stat / fsp.readFile
// follow symlinks, so a symlink planted in tmp pointing at
// ~/.aws/credentials passed every check (for a tmp-resident path the
// home-relative segment was empty, so the denied list was skipped
// entirely) and the credential file was read.
//
// This gate canonicalizes first: the requested path and the home/tmp
// roots are resolved with realpath (macOS /tmp -> /private/tmp is why
// the roots must be canonicalized too), and all three checks —
// home/tmp prefix, denied segments, basename block — run on the
// canonical path. A path that cannot be canonicalized falls back to
// its lexical form, preserving the previous behaviour for missing
// files (the caller's stat then fails as before); any existing file,
// symlink or not, is judged by where it actually lives.

import path from 'node:path';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const resolveOpenedFilePath = (fd, { packaged = false } = {}) => {
  if (packaged) {
    const packagedPath = path.join(process.resourcesPath, 'native', 'opened_file_path.node');
    if (existsSync(packagedPath)) return require(packagedPath).openedFilePath(fd);
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const electronDir = path.basename(moduleDir) === 'electron' ? moduleDir : path.resolve(moduleDir, '..');
  const nativePath = path.join(electronDir, 'native', 'opened-file-path', 'build', 'Release', 'opened_file_path.node');
  return require(nativePath).openedFilePath(fd);
};

const DESKTOP_READ_FILE_DENIED_SEGMENTS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.config/gh',
  '.config/openchamber/credentials',
];

const canonicalize = async (realpath, target) => {
  const absolutePath = path.resolve(target);
  try {
    return await realpath(absolutePath);
  } catch {
    const missingParts = [];
    let current = absolutePath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return absolutePath;
      missingParts.unshift(path.basename(current));
      current = parent;
      try {
        const canonicalParent = await realpath(current);
        return path.join(canonicalParent, ...missingParts);
      } catch {
        // Walk to the nearest existing parent; this preserves canonical roots
        // such as macOS /var -> /private/var for a missing final component.
      }
    }
  }
};

const comparableOpenedPath = (value) => {
  if (process.platform !== 'win32') return path.resolve(value);
  let normalized = path.win32.normalize(value);
  if (normalized.startsWith('\\\\?\\UNC\\')) normalized = `\\\\${normalized.slice(8)}`;
  else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4);
  return normalized.replace(/^([a-z]):/i, (_, drive) => `${drive.toUpperCase()}:`);
};

const hasDeniedPathSegment = (relativePath, deniedSegment) => {
  const pathParts = relativePath.split('/').filter(Boolean).map((part) => part.toLowerCase());
  const deniedParts = deniedSegment.split('/').map((part) => part.toLowerCase());
  return pathParts.some((_, start) =>
    deniedParts.every((part, offset) => pathParts[start + offset] === part),
  );
};

export async function resolveDesktopReadFilePath(rawPath, { home = '', tmp = '', realpath } = {}) {
  if (!rawPath) throw new Error('Path is required');
  if (typeof realpath !== 'function') throw new Error('realpath resolver is required');
  const filePath = await canonicalize(realpath, path.resolve(rawPath));
  const canonicalHome = home ? await canonicalize(realpath, home) : '';
  const canonicalTmp = tmp ? await canonicalize(realpath, tmp) : '';
  const underHome =
    canonicalHome && (filePath === canonicalHome || filePath.startsWith(canonicalHome + path.sep));
  const underTmp =
    canonicalTmp && (filePath === canonicalTmp || filePath.startsWith(canonicalTmp + path.sep));
  if (!underHome && !underTmp) {
    throw new Error('File is outside the allowed workspace');
  }
  const relativePaths = [];
  if (underHome) {
    relativePaths.push(filePath.slice(canonicalHome.length + 1).split(path.sep).join('/'));
  }
  if (underTmp) {
    relativePaths.push(filePath.slice(canonicalTmp.length + 1).split(path.sep).join('/'));
  }
  if (
    DESKTOP_READ_FILE_DENIED_SEGMENTS.some(
      (segment) => relativePaths.some((relativePath) => hasDeniedPathSegment(relativePath, segment)),
    )
  ) {
    throw new Error('Access to this path is not allowed');
  }
  const basename = path.basename(filePath).toLowerCase();
  if (
    basename === '.env' ||
    basename.startsWith('.env.') ||
    basename.endsWith('.pem') ||
    basename.endsWith('.key')
  ) {
    throw new Error('Access to this path is not allowed');
  }
  return filePath;
}

export async function readDesktopFile(rawPath, {
  home = '',
  tmp = '',
  realpath,
  open = (filePath, flags) => fsp.open(filePath, flags),
  packaged = false,
  devNativeRoot = '',
  realpathHandle = (fd) => resolveOpenedFilePath(fd, { packaged, devNativeRoot }),
  maxBytes = 50 * 1024 * 1024,
} = {}) {
  const filePath = await resolveDesktopReadFilePath(rawPath, { home, tmp, realpath });
  const handle = await open(filePath, 'r');
  try {
    const openedStats = await handle.stat();
    // Resolve the opened handle itself. Looking up the renderer path again
    // cannot prove containment: that pathname can change between lookups.
    let openedPath;
    try {
      openedPath = await realpathHandle(handle.fd);
    } catch {
      throw new Error('Unable to verify the opened file path');
    }
    const samePath = comparableOpenedPath(openedPath) === comparableOpenedPath(filePath);
    if (!samePath) {
      throw new Error('File changed while it was being opened');
    }
    if (openedStats.size > maxBytes) {
      throw new Error('File is too large. Maximum size is 50MB.');
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > maxBytes) {
      throw new Error('File is too large. Maximum size is 50MB.');
    }
    return { filePath, bytes };
  } finally {
    await handle.close();
  }
}
