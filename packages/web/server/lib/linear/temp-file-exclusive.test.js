import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { clearLinearAuth, getLinearAuthFilePath, setLinearAuth, setLinearSessionCommentsEnabled } from './auth.js';
import { getLinearMappingFilePath, setStoredLinearMapping } from './mapping.js';
import { postLinearSessionStatus } from './status.js';

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-linear-tmp-exclusive-'));

const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const issueNode = {
  id: 'issue-uuid-1',
  identifier: 'ENG-12',
  title: 'Broken login',
  url: 'https://linear.app/openchamber/issue/ENG-12',
  state: { name: 'In Progress', type: 'started' },
  assignee: null,
  team: { id: 'team-eng', key: 'ENG', name: 'Engineering' },
  description: null,
  comments: { nodes: [] },
};

function stubLinearGraphql() {
  return vi.fn(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.query.includes('query GetLinearIssue')) {
      return jsonResponse({ data: { issue: issueNode } });
    }
    if (body.query.includes('mutation CommentCreate')) {
      return jsonResponse({
        data: { commentCreate: { success: true, comment: { id: 'comment-1' } } },
      });
    }
    throw new Error(`unexpected query: ${body.query}`);
  });
}

// Issue #2760: the Linear writers named their temp file
// `${filePath}.${process.pid}.${Date.now()}.tmp` and created it without
// O_EXCL, so a symlink planted at that predictable path was followed:
// the payload landed in the link's target and the rename replaced the
// store path itself with the link. Each test pins the clock, plants the
// symlink the old name invited, and proves the write lands in a fresh
// temp file of the writer's own instead.
describe('Linear writers never follow a planted temp-path symlink', () => {
  let dataDir;
  let previousDataDir;
  let previousPort;
  let victim;

  const stamp = 1_700_000_000_000;

  beforeEach(() => {
    previousDataDir = process.env.OPENCHAMBER_DATA_DIR;
    previousPort = process.env.OPENCHAMBER_PORT;
    dataDir = makeTempDir();
    process.env.OPENCHAMBER_DATA_DIR = dataDir;
    process.env.OPENCHAMBER_PORT = '3001';
    victim = path.join(dataDir, 'victim.txt');
    fs.writeFileSync(victim, 'do not touch', 'utf8');
    vi.spyOn(Date, 'now').mockReturnValue(stamp);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try {
      clearLinearAuth();
    } catch {
      void 0;
    }
    if (previousDataDir === undefined) {
      delete process.env.OPENCHAMBER_DATA_DIR;
    } else {
      process.env.OPENCHAMBER_DATA_DIR = previousDataDir;
    }
    if (previousPort === undefined) {
      delete process.env.OPENCHAMBER_PORT;
    } else {
      process.env.OPENCHAMBER_PORT = previousPort;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function plantAtPredictableTempPath(storeFile) {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const planted = `${storeFile}.${process.pid}.${stamp}.tmp`;
    fs.symlinkSync(victim, planted);
    return planted;
  }

  function expectStoreLanded(storeFile, planted, expectedText) {
    expect(fs.readFileSync(victim, 'utf8')).toBe('do not touch');
    expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(planted)).toBe(victim);
    expect(fs.lstatSync(storeFile).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(storeFile, 'utf8')).toContain(expectedText);
    const leftovers = fs
      .readdirSync(path.dirname(storeFile))
      .filter((entry) => entry.endsWith('.tmp'))
      .sort();
    expect(leftovers).toEqual([path.basename(planted)]);
  }

  it('auth writer ignores a symlink planted at its old temp path', () => {
    const storeFile = getLinearAuthFilePath();
    const planted = plantAtPredictableTempPath(storeFile);
    setLinearAuth({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60_000,
    });
    expectStoreLanded(storeFile, planted, 'access-1');
  });

  it('settings writer ignores a symlink planted at its old temp path', async () => {
    const storeFile = path.join(path.dirname(getLinearAuthFilePath()), 'settings.json');
    const planted = plantAtPredictableTempPath(storeFile);
    await setLinearSessionCommentsEnabled(true);
    expectStoreLanded(storeFile, planted, 'true');
  });

  it('mapping writer ignores a symlink planted at its old temp path', () => {
    const storeFile = getLinearMappingFilePath();
    const planted = plantAtPredictableTempPath(storeFile);
    setStoredLinearMapping({
      defaultProjectPath: '/Users/ada/openchamber',
      teamProjectPaths: {},
    });
    expectStoreLanded(storeFile, planted, '/Users/ada/openchamber');
  });

  it('status writer ignores a symlink planted at its old temp path', async () => {
    setLinearAuth({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 86_400_000,
      scope: 'read,write,comments:create',
    });
    await setLinearSessionCommentsEnabled(true);
    const storeFile = path.join(path.dirname(getLinearAuthFilePath()), 'linear-session-status.json');
    const planted = plantAtPredictableTempPath(storeFile);
    vi.stubGlobal('fetch', stubLinearGraphql());
    await postLinearSessionStatus({
      kind: 'started',
      sessionId: 'ses_1',
      issueIdentifier: 'ENG-12',
      sessionOrigin: 'https://app.example.com',
    });
    expectStoreLanded(storeFile, planted, 'ENG-12');
  });

  it('creates every temp file with flag wx and mode 0600', async () => {
    const spy = vi.spyOn(fs, 'writeFileSync');
    try {
      setLinearAuth({
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 60_000,
      });
      const tmpCalls = spy.mock.calls.filter(([target]) => String(target).endsWith('.tmp'));
      expect(tmpCalls.length).toBeGreaterThan(0);
      for (const [, , options] of tmpCalls) {
        expect(options).toMatchObject({ mode: 0o600, flag: 'wx' });
      }
    } finally {
      spy.mockRestore();
    }
  });
});
