import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lanes, order, textLinks, type Link } from '../server/batchOrder.ts';
import { Refused } from '../server/git.ts';

const pick = (number: number, text = '') => ({ number, title: `Issue ${number}`, text });
const link = (number: number, more: Partial<Link> = {}): Link => ({ number, open: true, why: 'link', ...more });
const after = (...args: Parameters<typeof order>) => Object.fromEntries(order(...args).map(issue =>
  [issue.number, issue.after.map(item => `${item.number} ${item.why}`)]));

test('text links need a line of their own', () => {
  const numbers = (body: string) => textLinks(body).map(({ repo, number }) => `${repo ?? ''}#${number}`);
  assert.deepEqual(numbers('**Depends on**: #106, #108'), ['#106', '#108']);
  assert.deepEqual(numbers('intro\r\n- Blocked by #3 and #4\r\n> depends on: other/repo#5.'), ['#3', '#4', 'other/repo#5']);
  assert.deepEqual(numbers('- [ ] Depends on #12 (the parser), #13'), ['#12', '#13']);
  assert.deepEqual(numbers('This depends on #1.\nDepends on the weather, see #2\nDependson #3'), []);
  assert.deepEqual(numbers('<!--\nDepends on #1\n-->\n```md\nDepends on #2\n```\nDepends on #3'), ['#3']);
  assert.deepEqual(numbers('~~~\nDepends on #2'), []);
});

test('a chain gets one lane each and closed or own links count for nothing', () => {
  const links = new Map([[1, [link(1), link(9, { open: false })]], [2, [link(1), link(1)]], [3, [link(2)]], [4, []]]);
  const issues = order([pick(3), pick(1), pick(4), pick(2)], links, []);
  assert.deepEqual(issues.map(issue => issue.number), [1, 2, 3, 4]);
  assert.deepEqual(issues.map(issue => issue.after.map(item => item.number)), [[], [1], [2], []]);
  assert.deepEqual([...lanes(issues)], [[1, 0], [2, 1], [3, 2], [4, 0]]);
});

test('sub-issues go before their parent unless a link says otherwise', () => {
  const parts = [link(2, { why: 'part' }), link(3, { why: 'part' })];
  assert.deepEqual(after([pick(1), pick(2), pick(3)], new Map([[1, parts]]), []), { 1: ['2 part', '3 part'], 2: [], 3: [] });
  // 3 waits for the parent through 2.
  const reversed = new Map([[1, parts], [2, [link(1)]], [3, [link(2)]]]);
  assert.deepEqual(after([pick(1), pick(2), pick(3)], reversed, []), { 1: [], 2: ['1 link'], 3: ['2 link'] });
  // The same holds for parts left out of the batch.
  assert.deepEqual(after([pick(1)], reversed, []), { 1: [] });
  assert.throws(() => order([pick(1), pick(2)], new Map([[1, parts]]), []),
    /^Error: #1 waits for its sub-issue #3, which is open and not in the batch$/);
  assert.deepEqual(after([pick(1), pick(2)], new Map([[1, [link(2), link(2, { why: 'part' })]]]), []), { 1: ['2 link'], 2: [] });
});

test('a loop and an open outside dependency are refused by name', () => {
  const refusal = (...args: Parameters<typeof order>) => {
    try { order(...args); } catch (error) {
      assert.ok(error instanceof Refused);
      return [error.message, error.add];
    }
  };
  assert.deepEqual(refusal([pick(3), pick(5), pick(6)], new Map([[3, [link(5)]], [5, [link(3)]], [6, [link(3)]]]), []),
    ['These issues wait for each other: #3 → #5 → #3. Remove one of these links on GitHub, or leave one issue out', undefined]);
  const links = new Map([[12, [link(9), link(10), link(8, { open: false }), link(4, { repo: 'other/repo' })]]]);
  assert.deepEqual(refusal([pick(12)], links, [], number => number !== 10), ['#12 depends on other/repo#4, which is open and not '
    + 'in the batch. #12 depends on #9, which is open and not in the batch. #12 depends on #10, which is open and not in the batch', [9]]);
  assert.equal(refusal([pick(12)], new Map([[12, [link(9, { open: false })]]]), []), undefined);
});

test('issues naming the same tracked file run one after another', () => {
  const tracked = ['src/a.py', 'src/b.py'];
  const same = [pick(1, 'Change `src/a.py`'), pick(2, 'see src/a.py.'), pick(3, 'src/a.py and src/b.py'), pick(4, 'src/c.py'), pick(5, 'src/a.pyc')];
  assert.deepEqual(after(same, new Map(), tracked), { 1: [], 2: ['1 files'], 3: ['2 files'], 4: [], 5: [] });
  // A link turns the pair around, and no second edge closes a loop.
  assert.deepEqual(after(same.slice(0, 2), new Map([[1, [link(2)]]]), tracked), { 1: ['2 link'], 2: [] });
  assert.deepEqual(after(same.slice(0, 3), new Map([[1, [link(3)]]]), tracked), { 1: ['3 link'], 2: [], 3: ['2 files'] });
  assert.deepEqual(order(same.slice(0, 2), new Map(), tracked)[1].after, [{ number: 1, why: 'files', files: ['src/a.py'] }]);
});
