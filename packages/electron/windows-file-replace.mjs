import fsp from 'node:fs/promises';
import { z } from 'zod';

const settingsRootSchema = z.looseObject({});

const WINDOWS_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_000, 1_000];

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const isTransientWindowsFileError = (error, platform) => {
  if (platform !== 'win32') return false;
  const code = error?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
};
export const replaceFileWithRetry = async (source, target, options = {}) => {
  const platform = options.platform ?? process.platform;
  const rename = options.rename ?? fsp.rename;
  const wait = options.wait ?? sleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const delay = WINDOWS_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientWindowsFileError(error, platform)) throw error;
      await wait(delay);
    }
  }
};

// Write paths must never rebuild the shared settings file from an empty
// base when the file is malformed: that silently erases every other setting
// (#2410). Only a missing file (fresh install) or one holding nothing but
// whitespace or NUL bytes (a crash before the write reached the disk) reads
// as empty. Anything else is read again, since another program may hold it
// or be mid-write, and then refused before any write, leaving the original
// bytes untouched. The error never quotes the file's contents: settings.json
// can hold credentials.
const malformedSettingsError = (filePath) => Object.assign(
  new Error(`Refusing to rewrite the settings file at ${filePath}: it does not hold a JSON object, so its existing contents are not a valid JSON object. Fix or remove the file and retry; no settings were changed.`),
  { code: 'SETTINGS_FILE_MALFORMED' },
);

export const readJsonObjectForUpdate = async (filePath, options = {}) => {
  const readFile = options.readFile ?? ((target) => fsp.readFile(target, 'utf8'));
  const parse = options.parse ?? JSON.parse;
  const wait = options.wait ?? sleep;

  for (let attempt = 0; ; attempt += 1) {
    let failure;
    try {
      const raw = await readFile(filePath);
      if (/^[\s\0]*$/.test(raw)) return {};
      let value;
      try {
        value = parse(raw);
      } catch {
        value = undefined;
      }
      const parsed = settingsRootSchema.safeParse(value);
      if (parsed.success) return parsed.data;
      failure = malformedSettingsError(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return {};
      failure = error;
    }
    const delay = WINDOWS_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) throw failure;
    await wait(delay);
  }
};
