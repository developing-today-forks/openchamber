import { afterAll, afterEach, beforeAll, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const workArea = { x: 0, y: 0, width: 1440, height: 1000 };
let displays = [{ workArea }];

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

mock.module('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '' },
  BrowserWindow: class {},
  nativeTheme: {},
  protocol: {},
  screen: {
    getDisplayMatching: (rect) => displays.reduce((best, display) => (
      overlap(display.workArea, rect) > overlap(best.workArea, rect) ? display : best
    )),
    getPrimaryDisplay: () => displays[0],
  },
}));
const {
  buildMainWindowOptions,
  resolveMainWindowBounds,
  resolveRestoredWindowBounds,
  readSettingsRoot,
  readPreferredLocale,
  EARLY_STARTUP_SETTINGS_MAX_BYTES,
  EARLY_STARTUP_PREFERENCES_MAX_BYTES,
} = await import('./early-startup.mjs');
const { readContextWindowState } = await import('./context-window.mjs');

const originalPlatform = process.platform;
const originalDataDir = process.env.OPENCHAMBER_DATA_DIR;
let dataDir;

const setPlatform = (platform) => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
};

const writeSettings = (settings) => {
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings));
};

const mainWindowOptions = () => buildMainWindowOptions({ bounds: null, backgroundColor: '#000000', additionalArguments: [] });

beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-early-startup-'));
  process.env.OPENCHAMBER_DATA_DIR = dataDir;
});

afterEach(() => {
  displays = [{ workArea }];
  setPlatform(originalPlatform);
  fs.rmSync(path.join(dataDir, 'settings.json'), { force: true });
  fs.rmSync(path.join(dataDir, 'preferences.json'), { force: true });
});

const jsonOfExactSize = (record, size) => {
  const base = JSON.stringify({ ...record, _pad: '' });
  const padLength = size - Buffer.byteLength(base);
  if (padLength < 0) throw new Error('record already exceeds the target size');
  return JSON.stringify({ ...record, _pad: 'x'.repeat(padLength) });
};

const writePreferences = (text) => {
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), text);
};

const preferencesWithLocale = (locale) => ({ version: 1, fields: { locale: { value: locale } } });

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.OPENCHAMBER_DATA_DIR;
  else process.env.OPENCHAMBER_DATA_DIR = originalDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// Electron reads a present `frame: undefined` as false, so every case pins a
// boolean: only `true` gives the window the window manager's title bar.
test('Linux with the system title bar setting asks for the window manager frame', () => {
  setPlatform('linux');
  writeSettings({ desktopLinuxNativeFrame: true });
  const options = mainWindowOptions();
  expect(options.frame).toBe(true);
  expect(options.titleBarStyle).toBe('default');
});

test('Linux without the setting keeps the frameless window with the app title bar', () => {
  setPlatform('linux');
  const options = mainWindowOptions();
  expect(options.frame).toBe(false);
  expect(options.titleBarStyle).toBe('hidden');
});

test('Windows stays frameless even when the Linux setting is saved', () => {
  setPlatform('win32');
  writeSettings({ desktopLinuxNativeFrame: true });
  const options = mainWindowOptions();
  expect(options.frame).toBe(false);
  expect(options.titleBarStyle).toBe('hidden');
});

test('macOS keeps the hidden title bar with its traffic lights', () => {
  setPlatform('darwin');
  writeSettings({ desktopLinuxNativeFrame: true });
  const options = mainWindowOptions();
  expect(options.frame).toBe(false);
  expect(options.titleBarStyle).toBe('hidden');
  expect(options.trafficLightPosition).toEqual(expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }));
});

test('loads settings under the early-startup cap', () => {
  writeSettings({ themeMode: 'dark' });
  expect(readSettingsRoot().themeMode).toBe('dark');
});

test('loads settings at exactly the early-startup cap', () => {
  fs.writeFileSync(path.join(dataDir, 'settings.json'), jsonOfExactSize({ themeMode: 'dark' }, EARLY_STARTUP_SETTINGS_MAX_BYTES));
  const root = readSettingsRoot();
  expect(root.themeMode).toBe('dark');
  expect(Buffer.byteLength(JSON.stringify(root))).toBe(EARLY_STARTUP_SETTINGS_MAX_BYTES);
});

test('falls back without modifying settings past the early-startup cap', () => {
  const text = jsonOfExactSize({ themeMode: 'dark' }, EARLY_STARTUP_SETTINGS_MAX_BYTES + 1);
  fs.writeFileSync(path.join(dataDir, 'settings.json'), text);
  expect(readSettingsRoot()).toEqual({});
  expect(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).toBe(text);
});

test('loads preferences under the early-startup cap', () => {
  writePreferences(JSON.stringify(preferencesWithLocale('fr')));
  expect(readPreferredLocale()).toBe('fr');
});

test('loads preferences at exactly the early-startup cap', () => {
  writePreferences(jsonOfExactSize(preferencesWithLocale('fr'), EARLY_STARTUP_PREFERENCES_MAX_BYTES));
  expect(readPreferredLocale()).toBe('fr');
});

test('falls back without modifying preferences past the early-startup cap', () => {
  const text = jsonOfExactSize(preferencesWithLocale('fr'), EARLY_STARTUP_PREFERENCES_MAX_BYTES + 1);
  writePreferences(text);
  expect(readPreferredLocale()).toBe('en');
  expect(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf8')).toBe(text);
});

test('ignores the work-area size an older build saved while maximized', () => {
  writeSettings({
    desktopWindowState: { x: -7, y: -7, width: 1612, height: 1043, maximized: true, fullscreen: false },
  });
  expect(resolveMainWindowBounds()).toEqual({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, maximized: true });
});

test('ignores a display size an older build saved while fullscreen', () => {
  writeSettings({
    desktopWindowState: { x: 0, y: 0, width: 1600, height: 1000, maximized: false, fullscreen: true },
  });
  expect(resolveMainWindowBounds()).toEqual({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, maximized: false });
});

test('restores the windowed size saved while maximized', () => {
  writeSettings({
    desktopWindowState: { x: 120, y: 120, width: 1200, height: 800, maximized: true, fullscreen: false, boundsSource: 'normal' },
  });
  expect(resolveMainWindowBounds()).toEqual({ bounds: { x: 120, y: 120, width: 1200, height: 800 }, maximized: true });
});

test('restores a windowed size that predates the marker', () => {
  writeSettings({
    desktopWindowState: { x: 120, y: 120, width: 1200, height: 800, maximized: false, fullscreen: false },
  });
  expect(resolveMainWindowBounds()).toEqual({ bounds: { x: 120, y: 120, width: 1200, height: 800 }, maximized: false });
});

test('restores a small saved window at the restore floor', () => {
  writeSettings({
    desktopWindowState: { x: 120, y: 120, width: 800, height: 520, maximized: false, fullscreen: false, boundsSource: 'normal' },
  });
  expect(resolveMainWindowBounds()).toEqual({ bounds: { x: 120, y: 120, width: 900, height: 560 }, maximized: false });
});

test('ignores the display size an older build saved for a fullscreen panel window', () => {
  const saved = readContextWindowState({
    owners: [],
    bounds: { x: 0, y: 0, width: 1600, height: 1000, maximized: false, fullscreen: true },
  });
  expect(resolveRestoredWindowBounds(saved.bounds)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
});

test('keeps an older maximized window on its narrow display next to a wider one', () => {
  const portrait = { x: -600, y: 0, width: 600, height: 1000 };
  displays = [{ workArea }, { workArea: portrait }];
  writeSettings({
    desktopWindowState: { x: -600, y: 0, width: 600, height: 1000, maximized: true, fullscreen: false },
  });
  expect(resolveMainWindowBounds().bounds).toEqual({ x: -600, y: 0, width: 800, height: 800 });
});
