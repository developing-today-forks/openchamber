import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CAPTURED_STDOUT_BYTES, cloneGitRepository, gitNetworkArgs, isAllowedInstallHost, isGitAuthFailure, resolveInstallAddresses, runGit, runGitNetwork } from './clone.js';
import { checkGuestUpdate } from './updates.js';

// Git identity profiles live in the data dir, with a legacy copy under the
// home directory: point both at a throwaway folder so the tests never write
// into the real ~/.config/openchamber.
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-clone-network-home-'));
const savedEnv = { HOME: process.env.HOME, OPENCHAMBER_DATA_DIR: process.env.OPENCHAMBER_DATA_DIR };
process.env.HOME = isolatedHome;
process.env.OPENCHAMBER_DATA_DIR = path.join(isolatedHome, 'data');
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// A stand-in git that behaves like a schannel-only Git for Windows whose system
// config asks for OpenSSL (issue #4040): refuses unless a backend it has is set.
const fakeGit = (script) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-fake-git-'));
  dirs.push(dir);
  const file = path.join(dir, 'git');
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { gitBinary: file, calls: path.join(dir, 'calls') };
};

describe.skipIf(process.platform === 'win32')('runGitNetwork', () => {
  it('retries once on a backend the git build supports', async () => {
    const { gitBinary, calls } = fakeGit(`echo "$*" >> "$(dirname "$0")/calls"
case "$*" in *http.sslBackend=schannel*) exit 0;; esac
echo "fatal: Unsupported SSL backend 'openssl'. Supported SSL backends:" >&2
echo "	schannel" >&2
exit 128`);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await runGitNetwork(['clone', '--', 'https://example.com/r.git', 'dest'], { gitBinary });

    expect(result.ok).toBe(true);
    const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1].startsWith('-c http.sslBackend=schannel clone')).toBe(true);
  });

  it('does not retry other failures and logs what git said', async () => {
    const { gitBinary, calls } = fakeGit(`echo "$*" >> "$(dirname "$0")/calls"
echo "fatal: repository not found" >&2
exit 128`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await runGitNetwork(['clone', '--', 'https://example.com/r.git', 'dest'], { gitBinary });

    expect(result.ok).toBe(false);
    expect(fs.readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(String(warn.mock.calls[0]?.[1])).toContain('repository not found');
  });
});

describe.skipIf(process.platform === 'win32')('runGit timeout', () => {
  // A stand-in git that never finishes and records the signal it receives.
  const hangingGit = (onTerm) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-hang-git-'));
    dirs.push(dir);
    const marker = path.join(dir, 'signal');
    const file = path.join(dir, 'git');
    fs.writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'SIGTERM'); ${onTerm} });
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    return { gitBinary: file, marker };
  };

  it('sends SIGTERM first so git can clean up after itself', async () => {
    const { gitBinary, marker } = hangingGit('process.exit(1);');
    const started = Date.now();

    const result = await runGit(['fetch'], { gitBinary, timeoutMs: 1000 });

    expect(result.ok).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('SIGTERM');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('falls back to SIGKILL when the child ignores SIGTERM', async () => {
    vi.useFakeTimers();
    const child = new EventEmitter();
    child.kill = vi.fn((signal) => {
      if (signal === 'SIGKILL') child.emit('close', null);
      return true;
    });
    const spawnImpl = vi.fn(() => child);
    try {
      const pending = runGit(['fetch'], { timeoutMs: 1000, spawnImpl });
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
      await vi.advanceTimersByTimeAsync(2999);
      expect(child.kill).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(await pending).toEqual({ ok: false, stderr: '' });
      expect(spawnImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(process.platform === 'win32')('runGit stderr tail UTF-8 alignment (#1811)', () => {
  it('a tail cut inside a multi-byte character drops the split half instead of decoding U+FFFD', async () => {
    // 903 a + one 2-byte character + 4095 b = 5000 bytes; the 4096 tail cut
    // lands on the character's continuation byte.
    const { gitBinary } = fakeGit("head -c 903 /dev/zero | tr '\\0' 'a' >&2; printf '\\303\\251' >&2; head -c 4095 /dev/zero | tr '\\0' 'b' >&2; exit 1");
    const result = await runGit(['clone', 'src', 'dest'], { gitBinary });
    expect(result.ok).toBe(false);
    expect(result.stderr).toBe('b'.repeat(4095));
    expect(result.stderr?.startsWith('�')).toBe(false);
  });

  it('ASCII and under-cap tails are unchanged', async () => {
    const ascii = fakeGit("printf 'fatal: nope' >&2; exit 1");
    const asciiResult = await runGit(['clone', 'src', 'dest'], { gitBinary: ascii.gitBinary });
    expect(asciiResult.stderr).toBe('fatal: nope');

    const small = fakeGit("printf '\\303\\251clair' >&2; exit 1");
    const smallResult = await runGit(['clone', 'src', 'dest'], { gitBinary: small.gitBinary });
    expect(smallResult.stderr).toBe('éclair');
  });
});

describe.skipIf(process.platform === 'win32')('runGit captured stdout cap', () => {
  it('returns captured stdout under the cap whole', async () => {
    const { gitBinary } = fakeGit(`printf 'hello'`);
    const result = await runGit(['show', 'FETCH_HEAD:package.json'], { gitBinary, capture: true, maxCapturedStdoutBytes: 1024 });
    expect(result).toEqual({ ok: true, stdout: 'hello' });
  });

  it('resolves output-too-large over the cap with no stdout', async () => {
    const { gitBinary } = fakeGit(`head -c 10000 /dev/zero | tr '\\0' 'x'`);
    const result = await runGit(['show', 'FETCH_HEAD:package.json'], { gitBinary, capture: true, maxCapturedStdoutBytes: 1024 });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('output-too-large');
    expect(result.stdout).toBeUndefined();
  });

  it('does not buffer stdout when capture is off, however large', async () => {
    const { gitBinary } = fakeGit(`head -c 10000 /dev/zero | tr '\\0' 'x'`);
    const result = await runGit(['clone', 'src', 'dest'], { gitBinary, maxCapturedStdoutBytes: 1024 });
    expect(result).toEqual({ ok: true, stdout: '' });
  });

  it('documents a default cap in the skills-catalog size class', () => {
    expect(MAX_CAPTURED_STDOUT_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe('isGitAuthFailure', () => {
  it.each([
    "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/o/r/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    'remote: HTTP Basic: Access denied',
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
  ])('recognises a refused login: %s', (stderr) => {
    expect(isGitAuthFailure(stderr)).toBe(true);
  });

  it('leaves other failures alone', () => {
    expect(isGitAuthFailure('fatal: unable to access: Could not resolve host: example.com')).toBe(false);
    expect(isGitAuthFailure(undefined)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('cloneGitRepository', () => {
  beforeEach(() => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  it('allows a private host and pins the single checked DNS answer into the clone', async () => {
    // Oracle: the child must receive the checked address even if another lookup would return metadata.
    const lookup = vi.fn()
      .mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])
      .mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const { gitBinary, calls } = fakeGit('echo "$*" >> "$(dirname "$0")/calls"');

    expect(await cloneGitRepository('https://gitlab.internal:8443/org/panel.git', 'dest', { gitBinary, lookup })).toEqual({ ok: true });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('gitlab.internal', { all: true });
    expect(fs.readFileSync(calls, 'utf8')).toContain('http.curloptResolve=gitlab.internal:8443:10.0.0.5');
  });

  it('refuses link-local DNS answers before spawning git', async () => {
    const { gitBinary, calls } = fakeGit('echo "$*" >> "$(dirname "$0")/calls"');
    const lookup = async () => [{ address: '169.254.169.254', family: 4 }];

    expect(await cloneGitRepository('https://metadata.test/repo.git', 'dest', { gitBinary, lookup })).toEqual({ ok: false, code: 'clone-failed' });
    expect(fs.existsSync(calls)).toBe(false);
  });

  it('answers clone-auth-failed when the host refuses the login', async () => {
    const { gitBinary } = fakeGit(`echo "fatal: Authentication failed for 'https://example.com/r.git/'" >&2
exit 128`);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await cloneGitRepository('https://example.com/r.git', 'dest', { gitBinary });

    expect(result).toEqual({ ok: false, code: 'clone-auth-failed' });
  });

  it('keeps clone-failed for other failures', async () => {
    const { gitBinary } = fakeGit(`echo "fatal: repository not found" >&2
exit 128`);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await cloneGitRepository('https://example.com/r.git', 'dest', { gitBinary });

    expect(result).toEqual({ ok: false, code: 'clone-failed' });
  });

  describe('with a Git identity that signs in with a connected account', () => {
    const token = 'account-private-token';
    const source = 'https://github.com/acme/private-extension.git';
    const account = { provider: 'github', instance: 'github.com', accountId: 'github-account' };
    const gitAccounts = () => ({
      readAccount: vi.fn(async () => ({ credentialId: 'github-account', credentialRevision: 1, providerUserId: 'github.com#42' })),
      credentialResolver: {
        resolve: vi.fn(async ({ endpoint }) => ({
          mode: 'managed', transport: 'https', username: 'x-access-token', password: token, allowedEndpoint: endpoint,
        })),
      },
    });
    // Asks the helpers it was configured with for the login, the way git does when the host answers 401.
    const loginRecordingGit = () => fakeGit(`echo "$*" >> "$(dirname "$0")/calls"
printf '%s' "$GIT_CONFIG_NOSYSTEM:$GIT_CONFIG_GLOBAL" > "$(dirname "$0")/config-env"
helper=""
for arg in "$@"; do case "$arg" in credential.helper=!*) helper="\${arg#credential.helper=!}";; esac; done
[ -n "$helper" ] || exit 128
printf 'protocol=https\\nhost=github.com\\npath=acme/private-extension.git\\n\\n' | sh -c "$helper get" > "$(dirname "$0")/login"`);

    it('clones over HTTPS with that account, without putting its token on the command line', async () => {
      const { createProfile } = await import('../git/identity-storage.js');
      createProfile({ id: 'work-account', name: 'Work', userName: 'Work', userEmail: 'work@example.com', transport: 'account', account });
      const { gitBinary, calls } = loginRecordingGit();
      const accounts = gitAccounts();

      const result = await cloneGitRepository(source, 'dest', { gitBinary, gitIdentityId: 'work-account', gitAccounts: accounts });

      expect(result).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(path.dirname(gitBinary), 'login'), 'utf8')).toBe(`username=x-access-token\npassword=${token}\n\n`);
      expect(fs.readFileSync(calls, 'utf8')).not.toContain(token);
      expect(accounts.readAccount).toHaveBeenCalledWith(account);
      // No system or user Git config: a server-side insteadOf, helper or proxy must not see the login.
      expect(fs.readFileSync(path.join(path.dirname(gitBinary), 'config-env'), 'utf8')).toBe('1:/dev/null');
    });

    it('fails instead of falling back to the server login when no account can be read', async () => {
      const { createProfile } = await import('../git/identity-storage.js');
      createProfile({ id: 'gone-account', name: 'Gone', userName: 'Gone', userEmail: 'gone@example.com', transport: 'account', account });
      const { gitBinary, calls } = loginRecordingGit();
      const accounts = gitAccounts();
      accounts.readAccount.mockResolvedValue(null);

      const result = await cloneGitRepository(source, 'dest', { gitBinary, gitIdentityId: 'gone-account', gitAccounts: accounts });

      expect(result).toEqual({ ok: false, code: 'clone-failed' });
      expect(fs.existsSync(calls)).toBe(false);
    });

    it('authenticates the partial update fetch and the lazy manifest fetch separately', async () => {
      const { createProfile } = await import('../git/identity-storage.js');
      createProfile({ id: 'update-account', name: 'Update', userName: 'Update', userEmail: 'update@example.com', transport: 'account', account });
      const manifest = JSON.stringify({ name: 'fixture', version: '1.1.0',
        openchamber: { apiVersion: 1, contributes: { panel: { id: 'fixture', name: 'Fixture', icon: 'window', entry: 'panel/index.html' } } } });
      const { gitBinary } = fakeGit(`
helper=""
operation=""
for arg in "$@"; do
  case "$arg" in
    init|remote|fetch|ls-tree|cat-file) operation="$arg";;
    credential.helper=!*) helper="\${arg#credential.helper=!}";;
  esac
done
case "$operation" in
  init|remote) exit 0;;
  ls-tree) printf '100644 blob abc123\\tpackage.json\\n'; exit 0;;
  fetch|cat-file) ;;
  *) exit 128;;
esac
[ -n "$helper" ] || exit 128
login=$(printf 'protocol=https\\nhost=github.com\\npath=acme/private-extension.git\\n\\n' | sh -c "$helper get")
printf '%s\\n' "$login" | grep -q '^password=${token}$' || exit 128
if [ "$operation" = cat-file ]; then printf '%s' '${manifest}'; fi`);

      const result = await checkGuestUpdate({
        guest: { version: '1.0.0', packageRoot: '/extensions/fixture' },
        origin: { url: source, gitIdentityId: 'update-account' },
        gitBinary, gitAccounts: gitAccounts(),
      });

      expect(result).toEqual({ available: true, version: '1.1.0', requested: [] });
    });
  });
});

describe('isAllowedInstallHost IPv6 link-local range (#1517)', () => {
  it.each(['fe80::1', 'fe81::1', 'fe9f::1', 'feaf::1', 'febf::1', 'fe80:0:0:0:0:0:0:1', '::'])(
    'refuses the full fe80::/10 link-local range and the unspecified address: %s',
    (host) => {
      expect(isAllowedInstallHost(host)).toBe(false);
    },
  );

  it('allows public, private-network and loopback hosts', () => {
    expect(isAllowedInstallHost('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
    expect(isAllowedInstallHost('93.184.216.34')).toBe(true);
    expect(isAllowedInstallHost('example.com')).toBe(true);
    expect(isAllowedInstallHost('10.0.0.1')).toBe(true);
    expect(isAllowedInstallHost('fd12:3456::1')).toBe(true);
    expect(isAllowedInstallHost('::1')).toBe(true);
  });
});

describe('resolveInstallAddresses / gitNetworkArgs IPv6 link-local range (#1517)', () => {
  it('refuses an in-range literal without resolving it', async () => {
    expect(await resolveInstallAddresses('fe90::1')).toBeNull();
  });

  it('fails closed when a DNS answer lands in fe80::/10', async () => {
    const lookup = async () => [{ address: 'fe90::1', family: 6 }];
    expect(await resolveInstallAddresses('example.com', lookup)).toBeNull();
    expect(await gitNetworkArgs('https://example.com/org/panel.git', lookup)).toBeNull();
  });

  it('fails closed when any one of several DNS answers is in range', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: 'febf::1', family: 6 }];
    expect(await resolveInstallAddresses('example.com', lookup)).toBeNull();
    expect(await gitNetworkArgs('https://example.com/org/panel.git', lookup)).toBeNull();
  });

  it('keeps an allowed DNS answer', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    expect(await resolveInstallAddresses('example.com', lookup)).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('pins all checked IPv4 and IPv6 answers and forbids redirects', async () => {
    const lookup = async () => [{ address: '93.184.216.34' }, { address: '2606:2800:220:1:248:1893:25c8:1946' }];
    expect(await gitNetworkArgs('https://example.com/org/panel.git', lookup)).toEqual([
      '-c', 'http.followRedirects=false',
      '-c', 'http.curloptResolve=example.com:443:93.184.216.34,2606:2800:220:1:248:1893:25c8:1946',
    ]);
  });

  it('still pins an allowed DNS answer into curloptResolve', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    expect(await gitNetworkArgs('https://example.com/org/panel.git', lookup)).toEqual([
      '-c', 'http.followRedirects=false',
      '-c', 'http.curloptResolve=example.com:443:93.184.216.34',
    ]);
  });
});
