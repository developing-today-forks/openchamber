import fs from 'node:fs';

import { errorCodeOf } from '../server/lib/shared/object-guards.js';

// Removes a test-owned temporary directory. On Windows a just-finished test
// can leave a handle open for a moment (a child process exiting, an antivirus
// scan of a fresh file, a delete-pending entry), and Node's native rmSync then
// fails the whole suite with EPERM/EBUSY/ENOTEMPTY even though every test
// passed (seen on the windows-2022 no-replace-rename job, #3182). Windows gets
// a longer retry and then a warning; the leftover sits under the run's own
// temp root, which the next run's sweep removes. POSIX keeps failing loudly.
const WINDOWS_TRANSIENT_CODES: ReadonlySet<ReturnType<typeof errorCodeOf>> = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);

export function removeTestDirectory(directory: string) {
  if (process.platform !== 'win32') {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return;
  }
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    const code = errorCodeOf(error);
    if (!WINDOWS_TRANSIENT_CODES.has(code)) throw error;
    console.warn(`Could not remove test directory ${directory} on Windows (${String(code)}); leaving it for the next run's sweep.`);
  }
}
