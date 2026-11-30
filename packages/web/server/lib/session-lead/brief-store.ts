import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

export const BRIEF_MAX_LENGTH = 12_000;

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;

const missingFileSchema = z.object({ code: z.literal('ENOENT') });

export const createLeadBriefStore = ({
  dataDir,
  temporaryName = randomUUID,
}: {
  dataDir: string;
  temporaryName?: () => string;
}) => {
  const directory = path.join(dataDir, 'leads');

  const fileOf = (sessionId: string, suffix: string) => {
    if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
    return path.join(directory, `${sessionId}${suffix}`);
  };

  const readFile = async (file: string) => {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (missingFileSchema.safeParse(error).success) return null;
      throw error;
    }
  };

  const writeFile = async (file: string, body: string) => {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });

    let temporary: string | undefined;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      temporary = `${file}.${temporaryName()}.tmp`;
      try {
        handle = await fs.open(temporary, 'wx', 0o600);
        break;
      } catch (error) {
        const alreadyExists = error instanceof Error && 'code' in error && error.code === 'EEXIST';
        if (!alreadyExists || attempt === 9) throw error;
      }
    }
    if (!temporary || !handle) throw new Error('Could not create a unique temporary brief file');

    try {
      await handle.writeFile(body, { encoding: 'utf8' });
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, file);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const pathOf = (sessionId: string) => fileOf(sessionId, '.md');
  const read = (sessionId: string) => readFile(pathOf(sessionId));
  const write = (sessionId: string, body: string) => writeFile(fileOf(sessionId, '.md'), body);

  const readDelivered = (sessionId: string) => readFile(fileOf(sessionId, '.entry.md'));
  const writeDelivered = (sessionId: string, body: string) => writeFile(fileOf(sessionId, '.entry.md'), body);
  const forgetDelivered = async (sessionId: string) => {
    if (!SESSION_ID_PATTERN.test(sessionId)) return;
    await fs.rm(fileOf(sessionId, '.entry.md'), { force: true });
  };

  const remove = async (sessionId: string) => {
    if (!SESSION_ID_PATTERN.test(sessionId)) return;
    await Promise.all([fs.rm(fileOf(sessionId, '.md'), { force: true }), forgetDelivered(sessionId)]);
  };

  return { pathOf, read, write, readDelivered, writeDelivered, forgetDelivered, remove };
};

export type LeadBriefStore = ReturnType<typeof createLeadBriefStore>;
