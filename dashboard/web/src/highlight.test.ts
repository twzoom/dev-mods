import { expect, it } from 'vitest';
import { parsePatch } from '../../diff';
import { languageOf, pieces } from './highlight';

const words = (lines: ReturnType<typeof pieces>[number]) => lines.map(line => line.map(piece => piece.text).join(''));

it('colors both sides of a hunk and never changes a text', () => {
  const hunks = parsePatch('@@ -1,4 +1,4 @@\n def f():\r\n-    return "a<b>"  # <i>old</i>\n+    return 12\n \n\\ No newline at end of file');
  const [lines] = pieces('src/a.py', hunks);
  expect(words(lines)).toEqual(['def f():', '    return "a<b>"  # <i>old</i>', '    return 12', '', ' No newline at end of file']);
  const color = (line: number, text: string) => lines[line].find(piece => piece.text === text)?.color;
  expect([color(0, 'def'), color(0, 'f'), color(1, '"a<b>"'), color(1, '# <i>old</i>'), color(2, '12')]).toEqual(['k', 'f', 's', 'c', 'n']);
});

it('keeps a string over several lines on its own lines', () => {
  const [lines] = pieces('a.ts', parsePatch('@@ -0,0 +1,3 @@\n+const a = `one\n+two ${b} three\n+`;'));
  expect(words(lines)).toEqual(['const a = `one', 'two ${b} three', '`;']);
  expect(lines[1][0]).toEqual({ text: 'two ', color: 's' });
});

it('leaves unknown languages, very long files and very long lines plain', () => {
  const plain = (path: string, patch: string) => pieces(path, parsePatch(patch)).flat(2).every(piece => piece.color === undefined);
  expect(plain('a.py', '@@ -0,0 +1 @@\n+def f(): pass')).toBe(false);
  expect(plain('Makefile', '@@ -0,0 +1 @@\n+def f(): pass')).toBe(true);
  expect(plain('a.py', `@@ -0,0 +1,2001 @@${'\n+def f(): pass'.repeat(2001)}`)).toBe(true);
  expect(plain('a.py', `@@ -0,0 +1 @@\n+x = "${'y'.repeat(1000)}"`)).toBe(true);
  expect([languageOf('a/b.TSX'), languageOf('a.b/c'), languageOf('.toml'), languageOf('x.constructor')]).toEqual(['typescript', undefined, 'ini', undefined]);
});
