import fs from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';

// Git still reads command-scoped overrides after global and system config are disabled.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG(?:_|$)/i.test(key)) delete process.env[key];
}

// On Windows `os.devNull` is `\\.\nul`, which Git for Windows refuses with
// `fatal: unable to access '\\.\nul': Invalid argument`. Point it at an empty
// file inside the suite's isolated temp directory instead; POSIX keeps /dev/null.
const emptyGlobalConfig = (): string => {
  if (process.platform !== 'win32') return devNull;
  const configPath = path.join(tmpdir(), 'empty-gitconfig');
  fs.writeFileSync(configPath, '', 'utf8');
  return configPath;
};

process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig();
process.env.GIT_CONFIG_NOSYSTEM = '1';
