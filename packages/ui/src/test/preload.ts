// First, so that happy-dom loads through it.
import './happyDomTimers';
import './localeSlices';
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
import { afterEach } from 'bun:test';
import { resetMiniChatWindowForTests } from '@/lib/miniChatWindow';

Object.assign(globalThis, { BASE_UI_ANIMATIONS_DISABLED: true });

// A test that marks the window as Mini Chat would otherwise decide how every
// later file reads it, because Bun keeps one module instance for the whole run.
afterEach(() => {
  resetMiniChatWindowForTests();
});

// happy-dom reads `disabled` from the element's own attribute only, so a field
// inside a disabled <fieldset> still validates and still lands in FormData.
// Browsers treat it as disabled (HTML: "actually disabled"); match them so
// forms that park inactive panels in a disabled fieldset submit in tests too.
import { HTMLButtonElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement } from 'happy-dom';

for (const control of [HTMLButtonElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement]) {
  const own = Object.getOwnPropertyDescriptor(control.prototype, 'disabled');
  if (!own?.get || !own.set) continue;
  const ownGet = own.get;
  Object.defineProperty(control.prototype, 'disabled', {
    ...own,
    get(this: Element) {
      if (ownGet.call(this)) return true;
      const fieldset = this.closest('fieldset[disabled]');
      return fieldset !== null && !fieldset.querySelector(':scope > legend')?.contains(this);
    },
  });
}
