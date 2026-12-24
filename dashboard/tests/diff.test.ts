import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineMap, offered, parsePatch, placeOf } from '../diff.ts';

test('only lines of GitHub\'s patch take a comment', () => {
  const hunks = parsePatch(['@@ -1,3 +1,4 @@ class Bed:', ' name\r', '-old', '+--- new', '+@@ -9 +9 @@', ' end\u2028still', '@@ -20 +21 @@', '-last',
    '\\ No newline at end of file', '+last', '\\ No newline at end of file'].join('\n'));
  assert.deepEqual(hunks.map(hunk => hunk.head), ['@@ -1,3 +1,4 @@ class Bed:', '@@ -20 +21 @@']);
  assert.deepEqual(hunks[0].lines[0], { sign: ' ', old: 1, new: 1, text: 'name\r' });
  assert.deepEqual([...offered(hunks)], [['RIGHT:1', 'name\r'], ['LEFT:2', 'old'], ['RIGHT:2', '--- new'], ['RIGHT:3', '@@ -9 +9 @@'],
    ['RIGHT:4', 'end\u2028still'], ['LEFT:20', 'last'], ['RIGHT:21', 'last']]);
  assert.equal(placeOf(hunks[1].lines[1]), undefined);
  assert.deepEqual([...offered(parsePatch('@@ -0,0 +1,2 @@\n+one\n+')).keys()], ['RIGHT:1', 'RIGHT:2']);
  assert.deepEqual([...offered(parsePatch('@@ -1,2 +0,0 @@\n-one\n-')).keys()], ['LEFT:1', 'LEFT:2']);
  assert.deepEqual(parsePatch(''), []);
});

const map = (before: string, after: string) => Object.fromEntries(lineMap([...before].join('\n'), [...after].join('\n')));

test('a line is followed only where there is no doubt', () => {
  assert.deepEqual(map('abc', 'abc'), { 1: 1, 2: 2, 3: 3 });
  assert.deepEqual(map('abc', 'xaybc'), { 1: 2, 2: 4, 3: 5 });
  assert.deepEqual(map('abc', 'aXc'), { 1: 1, 3: 3 });
  // The one brace of the old file can be either of the new ones, wherever it stands.
  assert.deepEqual(map('a}', 'a}b}'), { 1: 1 });
  assert.deepEqual(map('a}', 'x}y}'), {});
  assert.deepEqual(map('a}b', 'a}}b'), { 1: 1, 3: 4 });
  assert.deepEqual(map('a}}b', 'a}b'), { 1: 1, 4: 3 });
  assert.deepEqual(map('ab', 'ba'), {});
  assert.deepEqual(map('', 'ab'), {});
});

/** Every longest common subsequence, for comparison. */
function certain(a: string, b: string) {
  const all: Map<number, number>[] = [];
  let best = 0;
  const go = (i: number, j: number, kept: [number, number][]) => {
    if (kept.length > best) { best = kept.length; all.length = 0; }
    if (kept.length === best) all.push(new Map(kept));
    for (let x = i; x < a.length; x++) for (let y = j; y < b.length; y++) if (a[x] === b[y]) go(x + 1, y + 1, [...kept, [x + 1, y + 1]]);
  };
  go(0, 0, []);
  return Object.fromEntries([...all[0]].filter(([line, to]) => all.every(kept => kept.get(line) === to)));
}

test('what is certain matches every possible comparison', () => {
  let seed = 7;
  const pick = (count: number) => { seed = seed * 48271 % 2147483647; return seed % count; };
  const word = () => Array.from({ length: 1 + pick(6) }, () => 'abc'[pick(3)]).join('');
  for (let round = 0; round < 400; round++) {
    const [a, b] = [word(), word()];
    assert.deepEqual(map(a, b), certain(a, b), `${a} ${b}`);
  }
});

test('long files are compared quickly, and too different ones not at all', () => {
  const lines = Array.from({ length: 60_000 }, (_, index) => `line ${index}`);
  const moved = lineMap(lines.join('\n'), ['new', ...lines.slice(0, 500), 'more', ...lines.slice(501)].join('\n'));
  assert.equal(moved.get(1), 2);
  assert.equal(moved.get(501), undefined);
  assert.equal(moved.get(60_000), 60_001);
  assert.equal(lineMap(lines.join('\n'), lines.map(line => `${line}!`).join('\n')).size, 0);
});
