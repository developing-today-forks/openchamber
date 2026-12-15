// Regression fixture for #2105: the root dead-code command must report
// an unused exported class method on an otherwise-used class. Runs knip
// against this fixture with the root runner's issue-type list, so dropping
// classMembers fails this check. Direct and React-ref uses must count while
// the deliberate unused method remains reported.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNIP_ARGS } from '../../scripts/check-dead-code.mjs';
import { resolveBunExecutable } from '../../scripts/lib/bun-executable.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rootPkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8'));
const deadCode = rootPkg.scripts['dead-code'] ?? '';
const includeArg = KNIP_ARGS[KNIP_ARGS.indexOf('--include') + 1] ?? '';
if (!deadCode.includes('scripts/check-dead-code.mjs') || !includeArg.split(',').includes('classMembers')) {
  console.error('FAIL: root dead-code command does not include classMembers');
  process.exit(1);
}

let output = '';
let status = 0;
try {
  output = execFileSync(
    resolveBunExecutable(),
    [...KNIP_ARGS, '--config', 'knip.json'],
    { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
} catch (error) {
  status = error.status ?? 1;
  output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
}

if (status !== 1) {
  console.error(`FAIL: knip exited ${status}, expected 1 (findings present)\n${output}`);
  process.exit(1);
}
if (!output.includes('unusedMethod')) {
  console.error(`FAIL: unusedMethod not reported by the dead-code check\n${output}`);
  process.exit(1);
}
if (/\b(?:usedMethod|usedThroughRef)\b/.test(output)) {
  console.error(`FAIL: usedMethod wrongly reported\n${output}`);
  process.exit(1);
}
console.log('ok: dead-code check reports the unused exported class method (classMembers enabled)');
