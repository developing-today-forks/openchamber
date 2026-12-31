import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CdpClient, createPageTarget, launchChrome, reservePort, resolveChrome, wait } from './cdp.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI_SRC = path.join(repo, 'packages/ui/src');
const COMPOSER_SLOT = path.join(UI_SRC, 'components/chat/column/ComposerSlot.tsx');
const CURRENT_MODEL_INDICATOR = path.join(UI_SRC, 'components/chat/CurrentModelIndicator.tsx');
// What ComposerSlot and CurrentModelIndicator may load for real: the two
// components' own markup and classes are what this measures.
const REAL_IMPORTS = new Set(['react', '@/lib/utils', '@/lib/i18n', '../CurrentModelIndicator', '@/components/ui', '@/components/ui/button', '@/components/icon/Icon', '@/components/ui/dropdown-menu', '@/lib/opencode/modelRef', '@/hooks/useActivityRow', '../composer/state/activityRow', './usePhoneLayout']);

/**
 * On desktop the composer slot drew the line naming the current model beside
 * the chat input instead of above it: the slot is a flex row, so the line was
 * squeezed into a sliver and its text wrapped a character or two per line down
 * the side of the window. The floating slot grew to that column's height, so
 * the composer sat in the middle of the window over the transcript. This
 * renders the real ComposerSlot and CurrentModelIndicator with the UI
 * stylesheet in a chat column, floating, expanded and on a phone, and reads
 * where the line and the input land. The input is a stand-in with the real
 * form's root classes (renderComposerForm.tsx); the session and config hooks
 * are stubbed to one answered turn.
 */

async function createComposerSlotFixture() {
  mkdirSync(path.join(repo, 'tmp'), { recursive: true });
  const fixture = mkdtempSync(path.join(repo, 'tmp/composer-slot-model-line-'));
  writeFileSync(path.join(fixture, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/fixture.tsx"></script></body></html>');
  writeFileSync(path.join(fixture, 'stub.tsx'), `
    import React from 'react';
    const nothing = () => null;
    const config = { currentProviderId: 'github-copilot', currentModelId: 'claude-sonnet-5.5', providers: [] };
    const messages = [{ id: 'msg_1', role: 'assistant', providerID: 'github-copilot', modelID: 'claude-sonnet-5.5' }];
    export const useConfigStore = Object.assign((selector) => selector(config), { getState: () => config });
    export const selectProvidersForDirectory = (state) => state.providers;
    export const useSelectionStore = { getState: () => ({}) };
    export const useSessionMessages = () => messages;
    export const useSessionStatus = () => ({ type: 'idle' });
    export const useSession = () => undefined;
    export const getRuntimeKey = () => 'fixture';
    export const MODEL_ROUTE_PROVIDER_ID = 'opencode-route';
    export const POOL_PICK_TIMINGS = [];
    export const poolPickMenuFor = () => ({ kind: 'none' });
    export const applyPoolPick = async () => {};
    export const isPinnedMember = () => false;
    export const isOperatorChildSession = () => false;
    export const resolveGlobalSessionDirectory = () => null;
    export const useGlobalSessionsStore = () => undefined;
    export const useProjectsStore = () => [];
    export const useProjectFolderMissing = () => false;
    export const useSelectedNestedSessionFolder = () => undefined;
    export const isSessionDirectoryAdmitted = () => true;
    export const abortCurrentOperation = async () => {};
    export const useSessionUIStore = () => ({});
    export const registerFloatingPanelClearanceReader = () => {};
    export const StatusRowContainer = nothing;
    export const PermissionDock = nothing;
    export const FormDock = nothing;
    export const MessageSelectionBar = nothing;
    export const ReadOnlyPromptBanner = nothing;
    export const DictationStatusControls = nothing;
    export const buttonVariants = () => '';
    export const ComposerPromptReadOnlyContext = React.createContext(false);
    export const ComposerRecordingSlotContext = React.createContext(null);
    export const useSlotComposerRecording = () => null;
    export const useSlotHasComposerRecording = () => false;
    export const ChatInput = () => {
      const expanded = window.fixtureExpanded;
      return (
        <form data-fixture-input className={'relative w-full pt-0 pb-4' + (expanded ? ' flex h-full min-h-0 flex-col pt-4' : '')}>
          <div className={'chat-input-column relative overflow-visible' + (expanded ? ' flex flex-1 min-h-0 flex-col' : '')}>
            <div style={{ minHeight: 120 }} className={expanded ? 'flex-1' : ''} />
          </div>
        </form>
      );
    };
    export { nothing as ConnectionNoticeHost, nothing as BackgroundConversation, nothing as VoiceDestination, nothing as SessionDocks, nothing as ReadOnlySessionRows, nothing as FolderGoneMoveButton, nothing as PauseClock };
    export const useChatActionUnavailable = () => false;
    export const useFolderGone = () => false;
    export const useSessionAwaitsDelete = () => false;
    export const useChatColumnActions = () => ({ pinned: false });
    export const ShownSessionProvider = ({ children }) => children;
    export const SessionActivity = ({ children }) => children;
    export const ZoneClosingContext = React.createContext(false);
    export const ConversationContext = React.createContext({ detached: false, instance: null });
    export { nothing as composerRadius, nothing as nodeIdOfLocation, nothing as useNodeMark, nothing as usePromptSession, nothing as readShownSessionId };
    export default nothing;
  `);
  writeFileSync(path.join(fixture, 'fixture.tsx'), `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { ComposerSlot } from '@/components/chat/column/ComposerSlot';
    import { I18nContext } from '@/lib/i18n/react-context';
    import { formatTemplate } from '@/lib/i18n/format';
    import { dict } from '@/lib/i18n/messages/en';
    import '@/index.css';

    const i18n = { locale: 'en', direction: 'ltr', locales: ['en'], setLocale() {}, label: (value) => value, t: (key, params) => formatTemplate(dict[key], params) };
    const root = createRoot(document.getElementById('root'));
    const noop = () => {};
    let revision = 0;
    window.renderSlot = ({ mobile, expanded }) => {
      window.fixtureExpanded = expanded;
      flushSync(() => root.render(
        <I18nContext.Provider key={++revision} value={i18n}>
          <div data-fixture-chat className="relative flex min-w-0 flex-1 flex-col bg-background" style={{ height: '100vh' }}>
            {expanded ? null : <div className="flex-1" />}
            <ComposerSlot
              attachComposerSlot={noop} floatingComposer={!expanded} isDesktopExpandedInput={expanded}
              draftLayoutVisible={false} useCompactDraftLayout={false} draftPresentationExiting={false}
              showRiders={false} showScrollToBottom={false} sessionIsWorking={false} onResumeToLatest={noop}
              userOwnsScroll={false} onStatusOverlayNode={noop} promptReadOnly={false} messageSelectionActive={false}
              currentSessionId="ses_fixture" directory="/repo" isMobile={mobile} permissionCount={0}
              spaceArchiveName={null} sessionStatusType="idle" active scrollToBottomOnSend={noop} resumeToLatestInstant={noop}
            />
          </div>
        </I18nContext.Provider>
      ));
    };
    window.measureSlot = () => {
      const box = (element) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
      };
      const chat = document.querySelector('[data-fixture-chat]');
      const slot = document.querySelector('[data-composer-slot]');
      const input = document.querySelector('[data-fixture-input]');
      const inputColumn = input.querySelector('.chat-input-column');
      const line = slot.querySelector('[data-current-model-indicator]');
      let lineBoxes = 0;
      let label = null;
      if (line) {
        const text = line.querySelector('span');
        const range = document.createRange();
        range.selectNodeContents(text);
        lineBoxes = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
        label = text.textContent;
      }
      return { chat: box(chat), slot: box(slot), input: box(input), inputColumn: box(inputColumn), line: box(line), lineBoxes, label };
    };
  `);
  const stub = path.join(fixture, 'stub.tsx');
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: false, root: fixture, logLevel: 'error',
    // Concurrent browser suites must not invalidate each other's optimized deps.
    cacheDir: path.join(fixture, '.vite'),
    css: { postcss: repo },
    plugins: [{
      name: 'composer-slot-fixture-stubs',
      enforce: 'pre',
      resolveId(source, importer) {
        if (!importer) return null;
        const from = path.resolve(importer.split('?')[0]);
        if (from !== COMPOSER_SLOT && from !== CURRENT_MODEL_INDICATOR) return null;
        // The '@' alias has already rewritten the specifier to a path by now.
        const specifier = source.startsWith(UI_SRC) ? `@${source.slice(UI_SRC.length)}` : source;
        if (REAL_IMPORTS.has(specifier) || specifier.startsWith('react/') || specifier.startsWith('@/lib/i18n')) return null;
        return stub;
      },
    }],
    resolve: {
      alias: {
        '@openchamber/sdk/schemas': path.join(repo, 'packages/sdk/src/schemas.ts'),
        '@openchamber/sdk': path.join(repo, 'packages/sdk/src/index.ts'),
        '@': UI_SRC,
      },
    },
    // Vite reads port 0 as its default 5173 and walks up from there; take a free one.
    server: { host: '127.0.0.1', port: await reservePort(), strictPort: true, fs: { allow: [repo, fixture] } },
  });
  try {
    await server.listen();
  } catch (error) {
    await server.close();
    rmSync(fixture, { recursive: true, force: true });
    throw error;
  }
  return {
    url: server.resolvedUrls.local[0], fixture,
    async close() {
      await server.close();
      // Chrome's helpers can still be writing into the profile inside the fixture as the main process exits.
      rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

async function assertComposerLayout(client, url) {
  const evaluate = async (expression) => {
    const result = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    return result.result.value;
  };
  const until = async (expression) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await wait(50);
    }
    assert.fail(`Timed out waiting for ${expression}; page errors: ${JSON.stringify(pageErrors)}`);
  };
  const pageErrors = [];
  client.on('Runtime.exceptionThrown', ({ exceptionDetails }) => pageErrors.push(exceptionDetails.exception?.description ?? exceptionDetails.text));
  client.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type === 'error') pageErrors.push(args.map((arg) => arg.value ?? arg.description).join(' '));
  });
  await client.send('Runtime.enable');
  const render = async (options) => {
    await evaluate(`window.renderSlot(${JSON.stringify(options)})`);
    await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    return evaluate('window.measureSlot()');
  };

  await client.send('Page.enable');
  for (const width of [1280, 900]) {
    await client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await client.send('Page.navigate', { url });
    await until('typeof window.renderSlot === "function"');

    const floating = await render({ mobile: false, expanded: false });
    const where = `floating at ${width}px: ${JSON.stringify(floating)}`;
    assert.ok(floating.line, `the current model line renders, ${where}`);
    assert.equal(floating.label, 'Current model: github-copilot/claude-sonnet-5.5', `the line names the model, ${where}`);
    assert.equal(floating.lineBoxes, 1, `the model line reads on one line, ${where}`);
    assert.ok(floating.line.bottom <= floating.input.top + 0.5, `the model line sits above the input, not beside it, ${where}`);
    assert.ok(floating.line.left >= floating.inputColumn.left - 0.5 && floating.line.right <= floating.inputColumn.right + 0.5, `the model line stays inside the input column, ${where}`);
    assert.ok(Math.abs(floating.slot.bottom - floating.chat.bottom) <= 0.5, `the composer stays at the bottom of the chat, ${where}`);
    assert.ok(floating.slot.height <= floating.line.height + floating.input.height + 1, `the composer is only as tall as the line and the input, ${where}`);
    assert.ok(floating.slot.height < floating.chat.height / 2, `the composer does not cover the transcript, ${where}`);

    const expanded = await render({ mobile: false, expanded: true });
    const expandedWhere = `expanded at ${width}px: ${JSON.stringify(expanded)}`;
    assert.equal(expanded.lineBoxes, 1, `the model line reads on one line, ${expandedWhere}`);
    assert.ok(expanded.line.bottom <= expanded.input.top + 0.5, `the model line sits above the input, ${expandedWhere}`);
    assert.ok(expanded.input.bottom <= expanded.slot.bottom + 0.5, `the expanded input ends inside the composer, ${expandedWhere}`);
    assert.ok(expanded.slot.height > expanded.chat.height * 0.9, `the expanded composer fills the chat, ${expandedWhere}`);
  }

  await client.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await client.send('Page.navigate', { url });
  await until('typeof window.renderSlot === "function"');
  const mobile = await render({ mobile: true, expanded: false });
  const mobileWhere = `on a phone: ${JSON.stringify(mobile)}`;
  assert.equal(mobile.line, null, `the phone composer draws the model line inside the input, not in the slot, ${mobileWhere}`);
  assert.ok(Math.abs(mobile.input.width - mobile.slot.width) <= 0.5, `the phone input spans the composer, ${mobileWhere}`);
  assert.ok(Math.abs(mobile.slot.bottom - mobile.chat.bottom) <= 0.5, `the phone composer stays at the bottom, ${mobileWhere}`);
}

let chrome;
try {
  chrome = resolveChrome(process.env.OPENCHAMBER_TEST_CHROME);
} catch (error) {
  if (process.env.OPENCHAMBER_TEST_CHROME) throw error;
}
test('the desktop composer draws the current model line above the input at the bottom of the chat, not as a column beside it', {
  skip: !chrome && 'Set OPENCHAMBER_TEST_CHROME to run the browser regression', timeout: 240_000,
}, async () => {
  const fixture = await createComposerSlotFixture();
  let browser;
  let client;
  try {
    const port = await reservePort();
    browser = launchChrome({ chrome, port, profileDir: path.join(fixture.fixture, 'profile'), headless: true, extraArgs: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const target = await createPageTarget(port);
    client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await assertComposerLayout(client, fixture.url);
  } finally {
    client?.close();
    if (browser && browser.exitCode === null) {
      const exited = once(browser, 'exit');
      browser.kill('SIGTERM');
      await Promise.race([exited, wait(3_000)]);
      if (browser.exitCode === null) browser.kill('SIGKILL');
    }
    await fixture.close();
  }
});
