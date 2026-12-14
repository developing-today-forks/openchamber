import { describe, expect, test } from 'bun:test';

import { mcpxSecretsI18n } from './mcpx-secrets.i18n';

const locales = ['en', 'de', 'fr', 'nl', 'es', 'ja', 'pt-BR', 'uk', 'ko', 'pl', 'zh-CN', 'zh-TW', 'tr', 'ar', 'he'] as const;

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('mcpx secret prompt translations', () => {
  test('provides every key in every supported locale, translated, with the same placeholders', () => {
    const english = mcpxSecretsI18n.en;
    expect(english['mcpx.unavailable.title']).toBe('mcpx is unavailable');
    expect(english['mcpx.unavailable.description']).toBe('OpenChamber is running, but mcpx tools and secret requests may not work.');
    expect(english['mcpx.dashboard.daemonOffline']).toBe('Daemon Offline');
    expect(english['mcpx.dashboard.error.status']).toBe('Failed to connect to mcpx daemon ({status})');
    expect(english['mcpx.dashboard.error.namespaces']).toBe('Failed to load mcpx namespaces ({status})');
    expect(english['mcpx.dashboard.error.types']).toBe('Failed to load types ({status})');
    // SAFETY: `english` is a const literal, so its own keys are exactly `keyof typeof english`.
    const keys = Object.keys(english) as Array<keyof typeof english>;
    for (const locale of locales) {
      expect(Object.keys(mcpxSecretsI18n[locale]).sort()).toEqual([...keys].sort());
      for (const key of keys) {
        const value = mcpxSecretsI18n[locale][key];
        expect(value).toBeTruthy();
        expect(placeholders(value)).toEqual(placeholders(english[key]));
        if (locale !== 'en') expect(value).not.toBe(english[key]);
      }
    }
  });
});
