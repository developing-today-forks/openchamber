import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLeadBriefStore } from './brief-store.js';

const temporaryDirectories = [];
const dataDir = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lead-brief-store-test-'));
  temporaryDirectories.push(directory);
  return directory;
};
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('lead brief store temp files', () => {
  it('never writes through a symlink planted at the predictable temp path', async () => {
    const directory = await dataDir();
    const briefs = createLeadBriefStore({ dataDir: directory });
    const leads = path.join(directory, 'leads');
    await fs.mkdir(leads, { recursive: true });
    const victim = path.join(directory, 'victim.txt');
    await fs.writeFile(victim, 'do not touch', 'utf8');
    // The writer used to name its temp file <brief>.<pid>.<Date.now()>.tmp,
    // predictable enough to plant in advance; pin the clock and plant the
    // symlink that prediction enables.
    const stamp = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const planted = path.join(leads, `ses_lead.md.${process.pid}.${stamp}.tmp`);
      await fs.symlink(victim, planted);
      await briefs.write('ses_lead', '# Brief');
      expect(await fs.readFile(victim, 'utf8')).toBe('do not touch');
      expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(planted)).toBe(victim);
      expect(await briefs.read('ses_lead')).toBe('# Brief');
      expect((await fs.readdir(leads)).sort()).toEqual(['ses_lead.md', path.basename(planted)].sort());
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps concurrent writes whole and leaves no temp files behind', async () => {
    const directory = await dataDir();
    const briefs = createLeadBriefStore({ dataDir: directory });
    const bodies = Array.from({ length: 8 }, (_, index) => `brief ${index}`);
    await Promise.all(bodies.map((body) => briefs.write('ses_lead', body)));
    expect(bodies).toContain(await briefs.read('ses_lead'));
    const delivered = Array.from({ length: 8 }, (_, index) => `entry ${index}`);
    await Promise.all(delivered.map((body) => briefs.writeDelivered('ses_lead', body)));
    expect(delivered).toContain(await briefs.readDelivered('ses_lead'));
    const entries = await fs.readdir(path.join(directory, 'leads'));
    expect(entries.filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
    expect(entries.sort()).toEqual(['ses_lead.entry.md', 'ses_lead.md']);
  });
});
