import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeTestEnvironment, provisionIsolatedTestEnv } from '../../../../scripts/lib/test-env-guard.mjs';

// Earliest Bun test entrypoint refusal: abort before any test module loads if
// inherited env points at real live OpenCode/OpenChamber data roots, then
// isolate HOME, XDG roots, and OpenChamber data into a fresh temp directory.
assertSafeTestEnvironment(process.env);
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), `oc-bun-test-${process.pid}-`));
provisionIsolatedTestEnv(isolatedRoot, process.env, { mutate: true });
process.once('exit', () => {
  if (process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES === '1') return;
  try { fs.rmSync(isolatedRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

// happy-dom implements Element.getAnimations(), so Base UI waits for open and
// close animations through MutationObserver and animation frames, which most
// suites do not install. Nothing animates in happy-dom; this flag is Base UI's
// switch for test environments and takes the same path happy-dom 18 took.
Object.assign(globalThis, { BASE_UI_ANIMATIONS_DISABLED: true });
