import fs from 'fs';
import path from 'path';
import { renameSyncWithRetry, writeFileSyncExclusiveTemp } from '../shared/atomic-rename.js';

// Best-effort only: the temp file is created exclusively with mode 0600, so a
// chmod failure here cannot leave a world-readable file.
const restrictToOwner = (filePath: string) => {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    return;
  }
};

export function writeJsonFile<Document extends object>(filePath: string, payload: Document) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = writeFileSyncExclusiveTemp(
    (target, contents, options) => fs.writeFileSync(target, contents, options),
    filePath,
    JSON.stringify(payload, null, 2),
  );
  restrictToOwner(tmpFile);
  renameSyncWithRetry((from, to) => fs.renameSync(from, to), tmpFile, filePath);
  restrictToOwner(filePath);
}
