import crypto from 'node:crypto';
import type fs from 'node:fs/promises';
import type pathModule from 'node:path';

import { OpenChamberControlError } from '../openchamber-control/error.js';
import { hasErrorCode } from './contracts.js';
import { parseWorkflowScript } from './script.js';
import type { WorkflowScript } from './script.js';

// Byte limit constants
const MAX_SCRIPT_BYTES = 5 * 1024 * 1024; // 5 MiB per file
const MAX_LIST_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB total for list operation
const MAX_FILES = 500;

const SAVED_DIRECTORY = ['.openchamber', 'workflows'];
const SAVED_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

type SavedWorkflowFile = { name: string; script: string } & ({ parsed: WorkflowScript } | { error: string });

export const savedFingerprint = (script: string) => crypto.createHash('sha256').update(script).digest('hex');

export const createSavedWorkflows = ({ fsPromises, path }: {
  fsPromises: Pick<typeof fs, 'readFile' | 'readdir' | 'stat'>;
  path: Pick<typeof pathModule, 'join'>;
}) => {
  const folderOf = (directory: string) => path.join(directory, ...SAVED_DIRECTORY);
  const pathOf = (directory: string, name: string) => path.join(folderOf(directory), `${name}.js`);

  const read = async (directory: string, name: string) => {
    if (!SAVED_NAME.test(name)) throw new OpenChamberControlError('name is a saved workflow name such as audit-routes', 400);
    const filePath = path.join(folderOf(directory), `${name}.js`);
    const stats = await fsPromises.stat(filePath);
    if (stats.size > MAX_SCRIPT_BYTES) {
      throw new OpenChamberControlError(`Script file ${name} exceeds maximum allowed size of ${MAX_SCRIPT_BYTES} bytes`, 413);
    }
    return await fsPromises.readFile(filePath, 'utf8');
  };

  const list = async (directory: string): Promise<SavedWorkflowFile[]> => {
    const folder = folderOf(directory);
    const names = await fsPromises.readdir(folder).catch(() => []);
    const files: SavedWorkflowFile[] = [];
    let totalBytes = 0;
    let fileCount = 0;

    for (const file of names.filter((name) => name.endsWith('.js')).sort()) {
      if (files.length >= MAX_FILES) {
        console.warn(`list: stopped after ${MAX_FILES} files to avoid excessive count`);
        break;
      }
      const filePath = path.join(folder, file);
      const stats = await fsPromises.stat(filePath);
      const fileSize = stats.size;
      if (totalBytes + fileSize > MAX_LIST_TOTAL_BYTES) {
        console.warn(`list: total bytes ${totalBytes + fileSize} exceeds ${MAX_LIST_TOTAL_BYTES}, stopping further file processing`);
        break;
      }
      totalBytes += fileSize;
      const name = file.slice(0, -3);
      if (!SAVED_NAME.test(name)) continue;
      const script = await fsPromises.readFile(filePath, 'utf8').catch(() => null);
      if (script === null) continue;
      try {
        files.push({ name, script, parsed: parseWorkflowScript(script) });
      } catch (error) {
        files.push({ name, script: null, error: error instanceof Error ? error.message : String(error) });
      }
      fileCount++;
    }

    return files;
  };

  return { pathOf, read, list };
};
