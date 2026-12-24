import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { applyTokens, colors, fonts, sizes } from './tokens';

const read = (...path: string[]) => readFileSync(join(import.meta.dirname, ...path), 'utf8');

function luminance(color: string) {
  const [r, g, b] = [1, 3, 5].map(start => {
    const channel = parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(first: string, second: string) {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

it('design doc lists every token', () => {
  const doc = read('..', '..', 'docs', 'design.md');
  for (const value of [...Object.values(colors), ...Object.values(sizes)]) expect(doc).toContain(value);
});

it('text tokens meet 4.5:1 contrast', () => {
  const text = Object.entries(colors).filter(([name]) => /^(text|link|status-|tool-)/.test(name));
  expect(text).toHaveLength(12);
  for (const surface of [colors.page, colors.panel, colors.selected]) {
    for (const [name, color] of text) expect(contrast(color, surface), `${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(colors['on-accent'], colors.accent)).toBeGreaterThanOrEqual(4.5);
});

it('code meets 4.5:1 contrast on every background of a diff', () => {
  const code = Object.entries(colors).filter(([name]) => name.startsWith('code-') || name === 'text');
  expect(code).toHaveLength(6);
  for (const surface of [colors.page, colors.panel, colors.added, colors.removed]) {
    for (const [name, color] of code) expect(contrast(color, surface), `${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  }
  for (const surface of [colors['added-gutter'], colors['removed-gutter']]) expect(contrast(colors['text-secondary'], surface)).toBeGreaterThanOrEqual(4.5);
});

it('solar text meets 4.5:1 contrast', () => {
  for (const name of ['solar-pass', 'solar-run', 'solar-fail', 'solar-asking'] as const) {
    for (const surface of [colors['solar-page'], colors['solar-scene']]) {
      expect(contrast(colors[name], surface), `${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it('styles use tokens only', () => {
  const style = read('style.css');
  expect(style).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  expect(style).toContain('color-scheme: dark');
  // The solar view sets each planet's size and each agent's angle on its element.
  const known = [...Object.keys({ ...colors, ...sizes, ...fonts }), 'size', 'angle'];
  for (const [, name] of style.matchAll(/var\(--([\w-]+)\)/g)) expect(known).toContain(name);
});

it('applies tokens as custom properties', () => {
  const set = new Map<string, string>();
  applyTokens({ style: { setProperty: (name, value) => { set.set(name, value); } } });
  expect(set.get('--page')).toBe(colors.page);
  expect(set.size).toBe(Object.keys({ ...colors, ...sizes, ...fonts }).length);
});
