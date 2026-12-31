import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getCustomizableShortcutActions } from '@/lib/shortcuts';
import { buildSettingsSearchResults, shortcutSearchItemId } from './search';
import { Window } from 'happy-dom';
import { ensureChatsRootDirectory } from '@/lib/chatDirectories';
import { opencodeClient } from '@/lib/opencode/client';
import type { I18nKey, I18nParams } from '@/lib/i18n/store';
import { acmeTrackerDescriptor, linearLikeTrackerDescriptor } from '@/lib/trackers/descriptor.fixture';
import { acmeDescriptor, githubLikeDescriptor, gitlabLikeDescriptor } from '@/lib/source-control/providers/descriptor.fixture';
import { SETTINGS_ANCHOR_PAGES } from './search';
import { findSettingsSearchAnchor } from './search-notifications';
import type { SettingsRuntimeContext } from './metadata';
import { useConfigStore } from '@/stores/useConfigStore';
import { dict as enDict } from '@/lib/i18n/messages/en';
import { dict as ukDict } from '@/lib/i18n/messages/uk';

const trackers = [linearLikeTrackerDescriptor()];
const sourceControlProviders = [githubLikeDescriptor(), gitlabLikeDescriptor()];

const t = (key: I18nKey, params?: I18nParams): string => (params ? `${key} ${JSON.stringify(params)}` : key);

const runtimeCtx = {
  isVSCode: false,
  isWeb: true,
  isDesktop: false,
  isMobile: false,
  isDesktopLocalOrigin: false,
  isMac: false,
  isWindows: false,
  isLinux: false,
  routingAvailable: false,
  enterpriseMode: false,
  jevBlockedByEnterprise: false, accountsAvailable: false,
  messagingSupported: true,
};

describe('settings search', () => {
  test('indexes live messaging controls only on supported servers and keeps editable config searchable', () => {
    const live = ['model', 'autostart', 'model-url', 'model-path', 'pooling', 'threads', 'gpu-layers', 'server', 'query', 'presets', 'constants', 'variables'];
    const editable = ['remote', 'search', 'delivery', 'session-start'];
    for (const messagingSupported of [false, true]) {
      const results = buildSettingsSearchResults({ query: 'messaging', runtimeCtx: { ...runtimeCtx, messagingSupported }, t, getPageTitle: (page) => page });
      for (const id of live) expect(results.some((result) => result.id === `messaging.${id}`)).toBe(messagingSupported);
      for (const id of editable) expect(results.some((result) => result.id === `messaging.${id}`)).toBe(true);
    }
  });
  test('finds the desktop activity switch on every Notifications page that has it', () => {
    for (const [context, expected] of [
      [runtimeCtx, true],
      [{ ...runtimeCtx, isDesktop: true }, true],
      [{ ...runtimeCtx, isMobile: true }, true],
      [{ ...runtimeCtx, isVSCode: true, isWeb: false }, false],
    ] as const) {
      const results = buildSettingsSearchResults({ query: 'desktop idle', runtimeCtx: context, t, getPageTitle: (page) => page });
      expect(results.some((result) => result.id === 'notifications.desktop-active' && result.page === 'notifications')).toBe(expected);
    }
  });

  test('finds line blame only where the Git page shows it', () => {
    for (const [context, expected] of [
      [runtimeCtx, true],
      [{ ...runtimeCtx, isDesktop: true }, true],
      [{ ...runtimeCtx, isTablet: true }, false],
      [{ ...runtimeCtx, isMobile: true }, false],
      [{ ...runtimeCtx, isVSCode: true, isWeb: false }, false],
    ] as const) {
      const results = buildSettingsSearchResults({ query: 'blame', runtimeCtx: context, t, getPageTitle: (page) => page });
      expect(results.some((result) => result.id === 'git.line-blame')).toBe(expected);
    }
  });

  test('finds subagent error notifications on every Settings surface', () => {
    for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isVSCode: true, isWeb: false }, { ...runtimeCtx, isMobile: true }]) {
      const results = buildSettingsSearchResults({ query: 'subagent errors', runtimeCtx: context, t, getPageTitle: (page) => page });
      expect(results.find((result) => result.id === 'notifications.subagentErrors')?.page).toBe('notifications');
    }
  });

  test('a subagent errors result highlights its row, or Notification delivery while the row is hidden', () => {
    const dom = new Window();
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: dom.document });
    try {
      const container = document.createElement('div');
      container.innerHTML = '<div data-settings-item="notifications.delivery"></div><div data-settings-item="notifications.subagentErrors"></div>';
      const highlighted = () => findSettingsSearchAnchor(container, 'notifications.subagentErrors')?.dataset.settingsItem;
      expect(highlighted()).toBe('notifications.subagentErrors');
      container.lastElementChild?.remove();
      expect(highlighted()).toBe('notifications.delivery');
    } finally {
      if (original) Object.defineProperty(globalThis, 'document', original);
      else Reflect.deleteProperty(globalThis, 'document');
      dom.close();
    }
  });

  test('finds the Machines list only where the policy allows other machines, the desktop included', () => {
    for (const context of [
      runtimeCtx,
      { ...runtimeCtx, isMobile: true },
      { ...runtimeCtx, isDesktop: true, remoteMachines: true },
      { ...runtimeCtx, remoteMachines: false },
      { ...runtimeCtx, isDesktop: true, remoteMachines: false },
      { ...runtimeCtx, isVSCode: true, remoteMachines: true },
    ]) {
      const hubAvailable = !context.isVSCode && (!('remoteMachines' in context) || context.remoteMachines);
      const listAvailable = hubAvailable;
      for (const [query, id, available] of [
        ['machines', 'machines.list', listAvailable],
        ['ssh', 'machines.list', listAvailable],
        ['instance', 'machines.list', listAvailable],
        ['add machine', 'machines.add', listAvailable],
      ] as const) {
        const results = buildSettingsSearchResults({ query, runtimeCtx: context, t, getPageTitle: (page) => page });
        expect(results.some((result) => result.id === id && result.page === 'remote-instances')).toBe(available);
      }
    }
  });

  test('finds no Machines entry while the policy is still unknown, so nothing a policy would allow flickers away and nothing claims a policy', () => {
    const found = buildSettingsSearchResults({ query: 'machines', runtimeCtx: { ...runtimeCtx, policyKnown: false, remoteMachines: false }, t, getPageTitle: (page) => page })
      .filter((result) => result.page === 'remote-instances').map((result) => result.id);
    expect(found).toEqual([]);
  });

  test('finds phone pairing only while the policy leaves devices a way in, and the Machines page only while it has something to show', () => {
    const found = (query: string, context: Partial<SettingsRuntimeContext>) => buildSettingsSearchResults({ query, runtimeCtx: { ...runtimeCtx, ...context }, t, getPageTitle: (page) => page })
      .filter((result) => result.page === 'remote-instances').map((result) => result.id);
    expect(found('pairing', { remoteMachines: false })).toContain('remote-instances.client-auth');
    expect(found('pairing', { remoteMachines: false, devicesBlocked: true })).toEqual([]);
    expect(found('machines', { remoteMachines: false, devicesBlocked: true })).toEqual([]);
    expect(found('machines', { isDesktop: true, remoteMachines: false, devicesBlocked: true })).toEqual([]);
    expect(found('pairing', { remoteMachines: true, devicesBlocked: true })).not.toContain('remote-instances.client-auth');
  });

  test('finds the Chats defaults outside VS Code once the Chats root is known', async () => {
    const homeInfo = spyOn(opencodeClient, 'getFilesystemHomeInfo').mockResolvedValue({ home: '/home/me', chatsRoot: '/home/me/.config/openchamber/chats' });
    try {
      await ensureChatsRootDirectory();
      const ids = (query: string, ctx: typeof runtimeCtx) => buildSettingsSearchResults({ query, runtimeCtx: ctx, t, getPageTitle: (page) => page })
        .map((result) => result.id);
      expect(ids('chats model', runtimeCtx)).toContain('sessions.chats-default-model');
      expect(ids('chats agent', runtimeCtx)).toContain('sessions.chats-default-agent');
      expect(ids('chats model', { ...runtimeCtx, isVSCode: true })).not.toContain('sessions.chats-default-model');
      expect(ids('default model', runtimeCtx)).toContain('sessions.default-model');
    } finally {
      homeInfo.mockRestore();
    }
  });

  test('finds the custom endpoint API format by its localized label wherever the editable endpoint shows', () => {
    const label = ukDict['settings.classification.custom.format.label'];
    const found = (ctx: typeof runtimeCtx) => buildSettingsSearchResults({ query: label, runtimeCtx: ctx, t: (key) => ukDict[key], getPageTitle: (page) => page })
      .some((result) => result.id === 'providers.classification.format' && result.page === 'providers');
    expect(found({ ...runtimeCtx, routingAvailable: true })).toBe(true);
    expect(found(runtimeCtx)).toBe(false);
    expect(found({ ...runtimeCtx, routingAvailable: true, enterpriseMode: true })).toBe(false);
    expect(found({ ...runtimeCtx, routingAvailable: true, isVSCode: true })).toBe(false);
  });

  test('indexes the Gemini model picker only on servers that offer it', () => {
    const ctx = { ...runtimeCtx, geminiModelAvailable: true };
    const found = (runtimeCtx: typeof ctx) => buildSettingsSearchResults({
      query: 'gemini decision 2', runtimeCtx, t: (key) => ukDict[key], getPageTitle: (page) => page,
    }).some((result) => result.id === 'providers.classification.geminiModel');
    expect(found(ctx)).toBe(true);
    expect(found({ ...ctx, geminiModelAvailable: false })).toBe(false);
    expect(found({ ...ctx, enterpriseMode: true })).toBe(false);
  });

  test('uses the subscribed voice settings snapshot when one is supplied', () => {
    const voiceSettings = {
      showMessageTTSButtons: true,
      autoReadAloudEnabled: false,
      voiceProvider: 'openai-compatible' as const,
      dictationEnabled: true,
      sttProvider: 'openai-compatible' as const,
    };
    const endpointIds = (enabled: boolean) => buildSettingsSearchResults({
      query: 'endpoint path',
      runtimeCtx: { ...runtimeCtx, voiceSettings: {
        ...voiceSettings, showMessageTTSButtons: enabled, dictationEnabled: enabled,
      } },
      t,
      getPageTitle: (page) => page,
    }).map((result) => result.id);
    expect(endpointIds(true)).toContain('voice.tts-endpoint-path');
    expect(endpointIds(true)).toContain('voice.stt-endpoint-path');
    expect(endpointIds(false)).toContain('voice.tts-endpoint-path');
    expect(endpointIds(false)).toContain('voice.stt-endpoint-path');
    for (const voiceProvider of ['local', 'say', 'browser'] as const) {
      const results = buildSettingsSearchResults({
        query: 'add language', runtimeCtx: { ...runtimeCtx, voiceSettings: { ...voiceSettings, voiceProvider } },
        t, getPageTitle: (page) => page,
      });
      expect(results.some(item => item.id === 'voice.languages')).toBe(voiceProvider !== 'browser');
      expect(results.some(item => item.id === 'voice.preferences')).toBe(false);
    }
  });

  test('indexes the retention target under its current label and existing anchor', () => {
    const results = buildSettingsSearchResults({ query: 'retention', runtimeCtx, t, getPageTitle: (page) => page });
    const target = results.find((result) => result.id === 'sessions.retention-only-archived');
    expect(target?.page).toBe('sessions');
    expect(target?.title).toBe('settings.layout.sessions.retention.target');
    expect(target?.description).toBeNull();
  });

  test('finds localized endpoint fields only while their controls are visible', () => {
    const initial = useConfigStore.getState();
    try {
      for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isMobile: true }, { ...runtimeCtx, isVSCode: true }]) {
        for (const enabled of [false, true]) {
          for (const custom of [false, true]) {
            useConfigStore.setState({
              voiceProvider: custom ? 'openai-compatible' : 'local',
              sttProvider: custom ? 'openai-compatible' : 'local',
              showMessageTTSButtons: enabled,
              autoReadAloudEnabled: false,
              dictationEnabled: enabled,
            });
            for (const query of ['endpoint path', 'custom endpoint', 'resource path', ukDict['settings.voice.page.field.endpointPath']]) {
              const results = buildSettingsSearchResults({ query, runtimeCtx: context, t: (key) => ukDict[key], getPageTitle: (page) => page });
              const ids = results.map((result) => result.id);
              expect(ids.includes('voice.tts-endpoint-path')).toBe(custom && !context.isVSCode);
              expect(ids.includes('voice.stt-endpoint-path')).toBe(custom && !context.isVSCode);
            }
          }
        }
      }
      useConfigStore.setState({ voiceProvider: 'openai-compatible', showMessageTTSButtons: false, autoReadAloudEnabled: true });
      expect(buildSettingsSearchResults({ query: 'endpoint path', runtimeCtx, t, getPageTitle: (page) => page })
        .some((result) => result.id === 'voice.tts-endpoint-path')).toBe(true);
    } finally {
      useConfigStore.setState(initial);
    }
  });
  test('finds double-paste on every shared Settings surface', () => {
    for (const query of ['double paste', 'ctrl v', 'cmd v']) {
      for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isVSCode: true }, { ...runtimeCtx, isMobile: true }]) {
        const results = buildSettingsSearchResults({ query, runtimeCtx: context, t, getPageTitle: (page) => page });
        expect(results.find((result) => result.id === 'chat.large-text-paste')?.page).toBe('chat');
      }
    }
  });
  test('finds the default for continuing with another model on every surface', () => {
    for (const query of ['another model', 'provider down', 'subagent']) {
      for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isVSCode: true }, { ...runtimeCtx, isMobile: true }]) {
        const results = buildSettingsSearchResults({ query, runtimeCtx: context, t, getPageTitle: (page) => page });
        expect(results.find((result) => result.id === 'sessions.continue-with-model')?.page).toBe('sessions');
      }
    }
  });

  test('Enter-to-send is searchable only outside mobile', () => {
    for (const isMobile of [false, true]) {
      const results = buildSettingsSearchResults({
        query: 'shift enter',
        runtimeCtx: { ...runtimeCtx, isMobile },
        t,
        getPageTitle: (page) => page,
      });

      expect(results.some((result) => result.id === 'chat.enter-to-send')).toBe(!isMobile);
    }
  });

  test('finds the Overview shortcut only when the server enables Overview', () => {
    for (const overviewFeatureAvailable of [false, true]) {
      const results = buildSettingsSearchResults({
        query: 'overview',
        runtimeCtx: { ...runtimeCtx, overviewFeatureAvailable },
        t,
        getPageTitle: (page) => page,
      });

      expect(results.some((result) => result.id === 'shortcuts.action.open_overview'))
        .toBe(overviewFeatureAvailable);
    }
  });

  test('finds the scrollbar preference on every surface', () => {
    for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isVSCode: true }, { ...runtimeCtx, isMobile: true }]) {
      const results = buildSettingsSearchResults({
        query: 'scrollbar',
        runtimeCtx: context,
        t,
        getPageTitle: (page) => page,
      });
      // General's Panels section holds it; VS Code has no such section and keeps it on Appearance.
      const expected = context.isVSCode
        ? { id: 'appearance.scrollbars-vscode', page: 'appearance' }
        : { id: 'appearance.scrollbars', page: 'general' };
      expect(results.find((result) => result.id === expected.id)?.page).toBe(expected.page);
    }
  });

  test('finds the provider logo wherever it can be uploaded', () => {
    for (const context of [runtimeCtx, { ...runtimeCtx, isDesktop: true }, { ...runtimeCtx, isMobile: true }, { ...runtimeCtx, isVSCode: true }]) {
      const results = buildSettingsSearchResults({
        query: 'logo',
        runtimeCtx: context,
        t,
        getPageTitle: (page) => page,
      });
      expect(results.find((result) => result.id === 'providers.logo')?.page).toBe(context.isVSCode ? undefined : 'providers');
    }
  });

  test('finds Linear connect on the integrations page when the server serves Linear', () => {
    const results = buildSettingsSearchResults({
      query: 'linear',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
      trackers,
    });

    expect(results.some((result) => result.id === 'integrations.linear')).toBe(true);
    expect(results.some((result) => result.id === 'integrations.linear.add-workspace')).toBe(true);
    expect(results.some((result) => result.id === 'integrations.linear.mapping')).toBe(true);

    const withoutLinear = buildSettingsSearchResults({ query: 'linear', runtimeCtx, t, getPageTitle: (page) => page, trackers: [] });
    expect(withoutLinear.some((result) => result.id.startsWith('integrations.linear'))).toBe(false);
  });

  test('offers only what a tracker\'s capabilities have, and nothing for a tracker without words of its own', () => {
    const single = linearLikeTrackerDescriptor({
      capabilities: { ...linearLikeTrackerDescriptor().capabilities, multipleAccounts: false, projectMapping: false },
    });
    const results = buildSettingsSearchResults({ query: 'linear', runtimeCtx, t, getPageTitle: (page) => page, trackers: [single, acmeTrackerDescriptor()] });
    expect(results.filter((result) => result.id.startsWith('integrations.linear')).map((result) => result.id)).toEqual(['integrations.linear']);
    const acme = buildSettingsSearchResults({ query: 'acme', runtimeCtx, t, getPageTitle: (page) => page, trackers: [acmeTrackerDescriptor()] });
    expect(acme.some((result) => result.id.startsWith('integrations.acme'))).toBe(false);
  });

  test('finds the session title model setting by title and naming keywords', () => {
    for (const query of ['session title model', 'title agent', 'rename model']) {
      const results = buildSettingsSearchResults({
        query,
        runtimeCtx,
        t,
        getPageTitle: (page) => page,
      });
      expect(results.some((result) => result.id === 'sessions.title-model')).toBe(true);
    }
  });

  test('finds the small model effort setting by thinking and reasoning keywords', () => {
    for (const query of ['small model effort', 'small model thinking', 'small model variant']) {
      const results = buildSettingsSearchResults({
        query,
        runtimeCtx,
        t,
        getPageTitle: (page) => page,
      });
      expect(results.some((result) => result.id === 'sessions.small-model')).toBe(true);
    }
  });

  test('routing.token is a Providers result and providers.classification is unchanged (#1762)', () => {
    const ctx = { ...runtimeCtx, routingAvailable: true };
    const tokenResults = buildSettingsSearchResults({ query: 'typesafe', runtimeCtx: ctx, t, getPageTitle: (page) => page });
    expect(tokenResults.find((result) => result.id === 'routing.token')?.page).toBe('providers');

    const classificationResults = buildSettingsSearchResults({ query: 'classification', runtimeCtx: ctx, t, getPageTitle: (page) => page });
    expect(classificationResults.find((result) => result.id === 'providers.classification')?.page).toBe('providers');
  });

  test('finds the chat input history scope setting', () => {
    const results = buildSettingsSearchResults({
      query: 'input history scope',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
    });

    expect(results.some((result) => result.id === 'chat.input-history-scope')).toBe(true);
  });

  test('finds the chat input history limit setting by recall keywords', () => {
    const results = buildSettingsSearchResults({
      query: 'remember prompts',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
    });

    expect(results.some((result) => result.id === 'chat.input-history-limit')).toBe(true);
  });

  test('finds how sessions enter In work everywhere but VS Code, which has only Track', () => {
    for (const isVSCode of [false, true]) {
      const results = buildSettingsSearchResults({ query: 'every message', runtimeCtx: { ...runtimeCtx, isVSCode }, t, getPageTitle: (page) => page });
      expect(results.find((result) => result.id === 'sessions.work-entry')?.page).toBe(isVSCode ? undefined : 'sessions');
    }
  });

  test('hides Linear connect in VS Code', () => {
    const results = buildSettingsSearchResults({
      query: 'linear',
      runtimeCtx: { ...runtimeCtx, isVSCode: true },
      t,
      getPageTitle: (page) => page,
      trackers,
    });

    expect(results.some((result) => result.id === 'integrations.linear')).toBe(false);
    expect(results.some((result) => result.id === 'integrations.linear.add-workspace')).toBe(false);
    expect(results.some((result) => result.id === 'integrations.linear.mapping')).toBe(false);
  });

  test('keeps repository controls out of Settings search and indexes account connection controls', () => {
    const results = buildSettingsSearchResults({
      query: 'source control account',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
    });

    expect(results.some((result) => result.id === 'git.source-control-account')).toBe(false);
    expect(results.some((result) => result.id.includes('github.com#'))).toBe(false);

    const connectResults = buildSettingsSearchResults({
      query: 'connect account',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
      sourceControlProviders,
    });
    expect(connectResults.some((result) => result.id === 'integrations.source-control.github.connect')).toBe(true);
    expect(connectResults.some((result) => result.id === 'integrations.source-control.gitlab.connect')).toBe(true);
  });

  test('builds a card and a connect entry for every served source-control provider, named by its label', () => {
    const results = buildSettingsSearchResults({
      query: 'acme',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
      sourceControlProviders: [...sourceControlProviders, acmeDescriptor()],
    });
    expect(results.map((result) => result.id)).toEqual([
      'integrations.source-control.acme',
      'integrations.source-control.acme.connect',
    ]);
    expect(results[0]?.title).toBe('Acme Forge');
    expect(results[0]?.description).toContain('"provider":"Acme Forge"');
    expect(results[1]?.title).toContain('"provider":"Acme Forge"');

    const byNoun = buildSettingsSearchResults({ query: 'merge request', runtimeCtx, t, getPageTitle: (page) => page, sourceControlProviders });
    expect(byNoun.some((result) => result.id === 'integrations.source-control.gitlab')).toBe(true);
    expect(byNoun.some((result) => result.id === 'integrations.source-control.github')).toBe(false);

    const unserved = buildSettingsSearchResults({ query: 'gitlab', runtimeCtx, t, getPageTitle: (page) => page });
    expect(unserved.some((result) => result.id.startsWith('integrations.source-control.'))).toBe(false);
  });

  test('server-served integration entries never enter the new-badge anchor map', () => {
    const providerResults = buildSettingsSearchResults({
      query: 'acme',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
      sourceControlProviders: [...sourceControlProviders, acmeDescriptor()],
    });
    const providerIds = providerResults.map((result) => result.id);
    expect(providerIds).toEqual([
      'integrations.source-control.acme',
      'integrations.source-control.acme.connect',
    ]);

    const trackerResults = buildSettingsSearchResults({
      query: 'linear',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
      trackers,
    });
    const trackerIds = trackerResults.map((result) => result.id)
      .filter((id) => id.startsWith('integrations.linear'));
    expect(trackerIds.length).toBeGreaterThan(0);

    for (const id of [...providerIds, ...trackerIds]) {
      expect(SETTINGS_ANCHOR_PAGES.has(id)).toBe(false);
    }
  });

  test('keeps repository transport and provider controls out of VS Code Settings search', () => {
    const vscodeCtx = { ...runtimeCtx, isVSCode: true, isWeb: false };
    const transportResults = buildSettingsSearchResults({
      query: 'transport',
      runtimeCtx: vscodeCtx,
      t,
      getPageTitle: (page) => page,
    });
    const accountResults = buildSettingsSearchResults({
      query: 'account',
      runtimeCtx: vscodeCtx,
      t,
      getPageTitle: (page) => page,
      sourceControlProviders,
    });

    expect(transportResults.some((result) => result.id === 'git.repository-transport')).toBe(false);
    expect(accountResults.some((result) => result.id.startsWith('integrations.source-control.'))).toBe(false);
  });

  test('finds guest extension panels on the integrations page', () => {
    const results = buildSettingsSearchResults({
      query: 'gitlab',
      runtimeCtx,
      t,
      getPageTitle: (page) => page,
    });
    expect(results.some((result) => result.id === 'integrations.guests')).toBe(true);
  });

  test('hides guest extension panels in VS Code', () => {
    const results = buildSettingsSearchResults({
      query: 'clickup',
      runtimeCtx: { ...runtimeCtx, isVSCode: true },
      t,
      getPageTitle: (page) => page,
    });
    expect(results.some((result) => result.id === 'integrations.guests')).toBe(false);
  });

  test('finds session recap and next-message suggestion outside VS Code while keeping new-session starters on every surface', () => {
    for (const [context, assistAvailable] of [
      [runtimeCtx, true],
      [{ ...runtimeCtx, isDesktop: true }, true],
      [{ ...runtimeCtx, isMobile: true }, true],
      [{ ...runtimeCtx, isVSCode: true, isWeb: false }, false],
    ] as const) {
      const recapIds = buildSettingsSearchResults({ query: 'recap', runtimeCtx: context, t, getPageTitle: (page) => page })
        .filter((result) => result.page === 'chat')
        .map((result) => result.id);
      const suggestionIds = buildSettingsSearchResults({ query: 'follow up', runtimeCtx: context, t, getPageTitle: (page) => page })
        .filter((result) => result.page === 'chat')
        .map((result) => result.id);
      const starterIds = buildSettingsSearchResults({ query: 'starters', runtimeCtx: context, t, getPageTitle: (page) => page })
        .map((result) => result.id);

      expect(recapIds.includes('chat.session-recap')).toBe(assistAvailable);
      expect(suggestionIds.includes('chat.session-suggestion')).toBe(assistAvailable);
      expect(starterIds.includes('chat.draft-starters-visible')).toBe(true);
    }
  });

  test('finds the Session assistance section by recap and suggestion only where those controls exist', () => {
    for (const [context, assistAvailable] of [
      [runtimeCtx, true],
      [{ ...runtimeCtx, isDesktop: true }, true],
      [{ ...runtimeCtx, isMobile: true }, true],
      [{ ...runtimeCtx, isVSCode: true, isWeb: false }, false],
    ] as const) {
      const ids = (query: string) => buildSettingsSearchResults({ query, runtimeCtx: context, t: (key) => enDict[key], getPageTitle: (page) => page })
        .map((result) => result.id);

      expect(ids('assistance')).toContain('chat.session-assistance');
      for (const query of ['assistance recap', 'assistance suggestion']) {
        expect(ids(query).includes('chat.session-assistance')).toBe(assistAvailable);
      }
      for (const id of ['chat.session-recap', 'chat.session-suggestion']) {
        expect([...ids('recap'), ...ids('suggestion')].includes(id)).toBe(assistAvailable);
      }
    }
  });

  test('finds the project visibility switches everywhere but VS Code, whose project page has none', () => {
    for (const isVSCode of [false, true]) {
      const results = buildSettingsSearchResults({
        query: 'visibility',
        runtimeCtx: { ...runtimeCtx, isVSCode },
        t,
        getPageTitle: (page) => page,
      });
      const found = results.filter((result) => result.id.startsWith('projects.sidebar.')).map((result) => result.id).sort();
      expect({ isVSCode, found }).toEqual({ isVSCode, found: isVSCode ? [] : ['projects.sidebar.all', 'projects.sidebar.work'] });
    }
  });
});

describe('settings search anchors', () => {
  const componentsDir = join(__dirname, '..', '..', 'components');
  const settingsViewPath = join(componentsDir, 'views', 'SettingsView.tsx');
  const shortcutsPagePath = join(componentsDir, 'sections', 'openchamber', 'KeyboardShortcutsSettings.tsx');

  /** Every component source under components/, keyed by absolute path. */
  const readComponentSources = (): Map<string, string> => {
    const sources = new Map<string, string>();
    const collect = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory()) collect(entryPath);
        else if (entry.name.endsWith('.tsx')) sources.set(entryPath, readFileSync(entryPath, 'utf-8'));
      }
    };
    collect(componentsDir);
    return sources;
  };

  /** Resolves a relative import specifier to the module file on disk. */
  const resolveModuleFile = (fromFile: string, specifier: string): string | null => {
    const base = resolve(dirname(fromFile), specifier);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  };

  /**
   * The ids of every entry in search.ts: the literal ids plus the shortcut ids
   * generated from the shortcut schema, which the index builds through
   * shortcutSearchItemId. Also returns every `id:` field so the test can refuse
   * an entry whose id it cannot see.
   */
  const readSearchIndex = () => {
    const source = readFileSync(join(__dirname, 'search.ts'), 'utf-8');
    const literalIds = Array.from(
      source.matchAll(/id: '([^']+)',\s*page: '[^']+'/g),
      (match) => match[1],
    );
    const shortcutIds = getCustomizableShortcutActions()
      .filter((action) => action.category !== 'desktop')
      .map((action) => shortcutSearchItemId(action.id));
    const idFields = Array.from(
      source.matchAll(/\bid:\s*([^,\n]+),/g),
      (match) => match[1].trim(),
    );
    return { ids: [...literalIds, ...shortcutIds], idFields };
  };

  /**
   * A search result is revealed by finding [data-settings-item="<id>"] on the
   * page, so every entry needs an anchor in a component (#325). Most are
   * literal settingsItem/data-settings-item props; the helpers below read the
   * anchors components build at render time from the sources that own them, so
   * removing a construction fails the test instead of shipping a result that
   * highlights nothing.
   */
  const collectLiteralAnchors = (sources: Map<string, string>): Set<string> => {
    const anchors = new Set<string>();
    for (const source of sources.values()) {
      for (const match of source.matchAll(/(?:settingsItem|data-settings-item)=\{?["']([^"']+)["']/g)) {
        anchors.add(match[1]);
      }
      // settingsItem={cond ? 'a' : 'b'} — both branches anchor a control.
      for (const match of source.matchAll(/(?:settingsItem|data-settings-item)=\{([^}]*)\}/g)) {
        if (!match[1].includes('?')) continue;
        for (const literal of match[1].matchAll(/'([^']+)'/g)) anchors.add(literal[1]);
      }
    }
    return anchors;
  };

  /**
   * settingsItem={`prefix.${definition.field}`} over an imported catalog: one
   * anchor per catalog entry, read from the entry ids in that module.
   */
  const collectCatalogAnchors = (sources: Map<string, string>): Set<string> => {
    const anchors = new Set<string>();
    for (const [filePath, source] of sources) {
      const imports = new Map<string, string>();
      for (const match of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(\.[^']+)'/g)) {
        for (const name of match[1].split(',')) {
          const imported = name.trim().replace(/^type\s+/, '');
          if (imported) imports.set(imported, match[2]);
        }
      }
      for (const template of source.matchAll(/(?:settingsItem|data-settings-item)=\{`([^`$]+)\$\{([\w.]+)\}`\}/g)) {
        const prefix = template[1];
        const accessor = template[2];
        const field = accessor.split('.').pop();
        if (!field) continue;
        for (const map of source.matchAll(/([A-Z][A-Z0-9_]*)\.map\(/g)) {
          const specifier = imports.get(map[1]);
          if (!specifier) continue;
          const modulePath = resolveModuleFile(filePath, specifier);
          if (!modulePath) continue;
          const moduleSource = readFileSync(modulePath, 'utf-8');
          for (const value of moduleSource.matchAll(new RegExp(`\\b${field}: '([^']+)'`, 'g'))) {
            anchors.add(`${prefix}${value[1]}`);
          }
        }
      }
    }
    return anchors;
  };

  /**
   * The Shortcuts page renders one row per customizable in-app action through
   * shortcutSearchItemId(action.id); that call is the anchor for every
   * generated shortcut id.
   */
  const collectShortcutAnchors = (sources: Map<string, string>): Set<string> => {
    const anchors = new Set<string>();
    const page = sources.get(shortcutsPagePath);
    if (!page || !/settingsItem=\{shortcutSearchItemId\(action\.id\)\}/.test(page)) return anchors;
    for (const action of getCustomizableShortcutActions()) {
      if (action.category !== 'desktop') anchors.add(shortcutSearchItemId(action.id));
    }
    return anchors;
  };

  /**
   * prepareSettingsSearchTarget can open a result on a different anchor (the
   * Git identity picker lives in the Add extension dialog), so the redirect
   * target is the id that must be anchored.
   */
  const collectRedirects = (sources: Map<string, string>): Map<string, string> => {
    const redirects = new Map<string, string>();
    const settingsView = sources.get(settingsViewPath);
    if (!settingsView) return redirects;
    for (const match of settingsView.matchAll(/if \(result\.id === '([^']+)'\)\s*\{\s*return '([^']+)';/g)) {
      redirects.set(match[1], match[2]);
    }
    return redirects;
  };

  test('every search entry id has a settings-item anchor in the component sources', () => {
    const sources = readComponentSources();
    const anchors = new Set<string>([
      ...collectLiteralAnchors(sources),
      ...collectCatalogAnchors(sources),
      ...collectShortcutAnchors(sources),
    ]);
    const redirects = collectRedirects(sources);

    const { ids, idFields } = readSearchIndex();
    // Entries generated per source-control provider or tracker the server
    // serves, each with the component construction that anchors the same id.
    const generatedIdAnchors = new Map<string, { file: string; anchor: string }>([
      ['`${id}.connect`', { file: 'SourceControlProviderCard.tsx', anchor: 'data-settings-item={`${settingsItem}.connect`}' }],
      ['`${id}.add-workspace`', { file: 'TrackerSettings.tsx', anchor: 'data-settings-item={`${settingsItem}.add-workspace`}' }],
      ['`${id}.mapping`', { file: 'TrackerProjectMapping.tsx', anchor: 'settingsItem={`integrations.${providerId}.mapping`}' }],
    ]);
    // Every `id:` field is a literal, the one shortcut construction or a
    // generated entry above. A new entry that builds its id another way would
    // slip past the anchor scan, so it has to be taught here first.
    const unseenIdFields = idFields.filter(
      (field) => field !== 'shortcutSearchItemId(action.id)' && !generatedIdAnchors.has(field) && !/^'[^']+'$/.test(field),
    );
    expect(unseenIdFields).toEqual([]);
    const unanchoredGenerated = [...generatedIdAnchors].filter(([, { file, anchor }]) => {
      const source = [...sources.entries()].find(([filePath]) => filePath.endsWith(`/${file}`))?.[1] ?? '';
      return !source.includes(anchor);
    }).map(([field]) => field);
    expect(unanchoredGenerated).toEqual([]);
    // Every literal id plus one generated entry per in-app shortcut; a lower
    // count means the scan stopped seeing entries, not that the index shrank.
    expect(ids.length).toBeGreaterThan(250);

    const unanchored = ids.filter((id) => {
      if (anchors.has(id)) return false;
      const redirect = redirects.get(id);
      return !redirect || !anchors.has(redirect);
    });
    expect(unanchored).toEqual([]);
  });

  test('routing.token is pinned to Providers and its preparation opens the Classification gate (#1762)', () => {
    const searchSource = readFileSync(join(__dirname, 'search.ts'), 'utf-8');
    const entry = searchSource.match(/id: 'routing\.token',\s*page: '([^']+)'/);
    expect(entry?.[1]).toBe('providers');

    const sources = readComponentSources();
    const settingsView = sources.get(settingsViewPath) ?? '';
    // The token field renders only behind the Classification gate, so
    // prepareSettingsSearchTarget must request that sub-page for
    // routing.token itself — the global anchor test above cannot see a
    // wrong-page entry whose anchor exists on another page.
    expect(/result\.id === 'routing\.token'[\s\S]{0,240}setSettingsProvidersClassificationRequested\(true\)/.test(settingsView)).toBe(true);

    const classificationPage = [...sources.entries()]
      .find(([filePath]) => filePath.endsWith('ClassificationProvidersPage.tsx'))?.[1] ?? '';
    expect(classificationPage).toContain('settingsItem="routing.token"');
  });

  test('providers.custom is pinned to Providers and its preparation enters custom-create mode (#1765)', () => {
    const searchSource = readFileSync(join(__dirname, 'search.ts'), 'utf-8');
    const entry = searchSource.match(/id: 'providers\.custom',\s*page: '([^']+)'/);
    expect(entry?.[1]).toBe('providers');

    const sources = readComponentSources();
    const settingsView = sources.get(settingsViewPath) ?? '';
    // The anchored field renders only inside CustomProviderForm, which
    // the Providers page shows only in custom-create mode, so
    // prepareSettingsSearchTarget must request that mode for
    // providers.custom itself - the global anchor test above cannot see
    // an entry whose anchor exists but renders in a flow state its
    // result never enters.
    expect(/result\.id === 'providers\.custom'[\s\S]{0,240}setSettingsProvidersCustomRequested\(true\)/.test(settingsView)).toBe(true);

    const providersPage = [...sources.entries()]
      // The suffix must name the providers directory as well: plain
      // 'ProvidersPage.tsx' also matches ClassificationProvidersPage.tsx,
      // and which of the two the find returns depends on readdir order,
      // so the assertion passed or failed with the filesystem (#13655).
      .find(([filePath]) => /[\\/]providers[\\/]ProvidersPage\.tsx$/.test(filePath))?.[1] ?? '';
    // The page consumes the request by preselecting the custom candidate
    // in add mode (custom-create mode), then clears the one-shot flag.
    expect(/customRequested[\s\S]{0,400}setCandidateProviderId\(CUSTOM_PROVIDER_ID\)/.test(providersPage)).toBe(true);
    expect(providersPage).toContain('setCustomRequested(false)');

    const customForm = [...sources.entries()]
      .find(([filePath]) => filePath.endsWith('CustomProviderForm.tsx'))?.[1] ?? '';
    expect(customForm).toContain('settingsItem="providers.custom"');
  });
});
