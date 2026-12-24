import { expect, test } from 'bun:test';
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS, customFontStack, isMonoFontOption, isUiFontOption } from './fontOptions';

const fallback = 'ui-monospace, "SFMono-Regular", monospace';

test('a single family is quoted and followed by the fallback', () => {
  expect(customFontStack('Maple Mono NF CN', fallback)).toBe(`"Maple Mono NF CN", ${fallback}`);
});

test('a comma list becomes one quoted family per entry, then the fallback', () => {
  expect(customFontStack('"Cascadia Mono", "Microsoft YaHei"', fallback))
    .toBe(`"Cascadia Mono", "Microsoft YaHei", ${fallback}`);
});

test('empty entries are dropped and characters that could end the value are stripped', () => {
  expect(customFontStack(' Inter , , Geo;rgia{} ', fallback))
    .toBe(`"Inter", "Georgia", ${fallback}`);
});

test('a value with no usable family returns the fallback alone', () => {
  expect(customFontStack('  , ; {} ', fallback)).toBe(fallback);
  expect(customFontStack('', fallback)).toBe(fallback);
});

test('font option guards accept declared ids and custom, and reject inherited Object.prototype names', () => {
  for (const option of UI_FONT_OPTIONS) expect(isUiFontOption(option.id)).toBe(true);
  for (const option of CODE_FONT_OPTIONS) expect(isMonoFontOption(option.id)).toBe(true);
  expect(isUiFontOption('custom')).toBe(true);
  expect(isMonoFontOption('custom')).toBe(true);
  for (const inherited of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
    expect(isUiFontOption(inherited)).toBe(false);
    expect(isMonoFontOption(inherited)).toBe(false);
  }
  expect(isUiFontOption('not-a-font')).toBe(false);
  expect(isMonoFontOption(null)).toBe(false);
});
