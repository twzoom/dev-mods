import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parsePatch } from '../../diff';
import { Dashboard } from './App';
import { inOrder, isBehind, newerText, ReviewScreen, strays, summaryKey, type Shown } from './Review';
import { gap, type Box, type ReviewActs } from './ReviewFile';
import type { Pr, Repo, ReviewFile, ReviewMark, ReviewNote, ReviewView, Session, State, WorkIssue } from './state';

const patch = '@@ -1,2 +1,3 @@ class Bed:\n name = "<b>beans</b>"\n-old = 1\n+new = 2\n+last = 3';
const file = (path: string, more: Partial<ReviewFile> = {}): ReviewFile => ({ path, status: 'modified', additions: 2, deletions: 1, patch, ...more });
const note = (id: string, more: Partial<ReviewNote> = {}): ReviewNote => ({ id, rev: 1, body: `Comment ${id}`, path: 'src/beds.py', side: 'RIGHT', line: 2, text: 'new = 2', ...more });
const pr: Pr = { number: 8, title: 'Add the schedule', branch: 'issue/6-x', base: 'main', url: 'https://github.com/example/garden/pull/8', head: 'abc', author: 'me', review: '',
  checks: 'pass', isDraft: false, conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: [], merge: { state: 'ready', reasons: [] } };
const repo: Repo = { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden', fetchedAt: 1, viewer: 'sample', prs: [pr] };
const view: ReviewView = { title: pr.title, url: pr.url, open: true, branch: pr.branch, base: 'main', commit: '3f9c1d2', additions: 4, deletions: 2, changed: 2,
  files: [file('src/beds.py'), file('notes.txt')], head: 'abc', rev: 1, viewed: ['notes.txt'] };
const acts = {} as ReviewActs;
const page = (more: Partial<Shown> = {}) => renderToStaticMarkup(<ReviewScreen repo={repo} number={8} view={view} acts={acts} status={{ now: 5000, updated: 1000, error: '' }}
  hash="#secret" {...more} />).replaceAll('<!-- -->', '');
const drafted = (comments: ReviewNote[], more = {}) => page({ view: { ...view, draft: { id: 'd', summary: '', comments, ...more } } });
const plain = (html: string) => html.replace(/<[^>]*>/g, '').replaceAll('&#x27;', '\'');

it('shows the diff with a comment button on each line that takes one', () => {
  const shown = page();
  expect(plain(shown)).toContain('garden / Pull requests / #8Add the scheduleexample/garden · PR #8 · issue/6-x → main · commit 3f9c1d2 · 2 files · +4 −2 · updated 4 s ago');
  expect(plain(shown)).toContain('Files · 2 · 1 viewed');
  expect([...shown.matchAll(/aria-label="(Comment on [^"]*)"/g)].map(([, name]) => name)).toEqual(['Comment on line 1', 'Comment on deleted line 2', 'Comment on line 2', 'Comment on line 3']);
  expect(shown).toContain('href="/repos/garden#secret"');
  // The code is text, and the viewed file is folded.
  expect(shown).toContain('&lt;b&gt;beans&lt;/b&gt;');
  expect(shown).not.toContain('<b>beans');
  expect(shown).toMatch(/aria-expanded="false" aria-label="Show notes.txt"/);
  expect(shown).toContain('disabled="" title="Comment on a line first">Send review</button>');
  expect(shown).not.toContain('Discard draft');
});

it('says why a file has no lines, or not all of them', () => {
  const texts = (more: Partial<ReviewFile>) => { const found = file('a', more); return gap(found, parsePatch(found.patch ?? '')); };
  expect([texts({}), texts({ patch: undefined }), texts({ patch: undefined, additions: 0, deletions: 0 }), texts({ additions: 9 })])
    .toEqual([undefined, 'GitHub shows no diff for a file this large.', 'No lines to show: binary, empty, or only moved.', 'Part of this diff is missing.']);
  const long = `@@ -0,0 +1,3024 @@${'\n+x'.repeat(3024)}`;
  const shown = page({ view: { ...view, viewed: [], changed: 3214, files: [file('new.py', { from: 'old.py', status: 'renamed' }), file('long.txt', { patch: long, additions: 3024, deletions: 0 })] } });
  for (const text of ['old.py → new.py', 'Show 3,024 lines', 'GitHub lists only 2 of the 3,214 changed files.']) expect(plain(shown)).toContain(text);
});

it('shows draft comments at their lines and lost ones above the file', () => {
  const shown = drafted([note('a', { body: 'Use <i>3</i>' }), note('b', { side: 'LEFT', text: 'old = 1' }), note('c', { lost: 'line', text: 'gone()', commit: '1234567' }),
    note('d', { lost: 'file', path: 'away.py' })], { newer: { commits: 1 } });
  const text = plain(shown);
  for (const part of ['Draft · line 2EditRemoveUse &lt;i&gt;3&lt;/i&gt;', 'Draft · deleted line 2', 'The line of this comment changedEditRemovegone()', 'away.py is no longer in this PR',
    'It goes into the review\'s summary with its file and line, unless you remove it or comment on a line again.',
    'This PR has 1 new commit since you started your draft.2 comments kept their line, 2 lost it.', '3 comments', 'Discard draft…', 'Send review · 4']) expect(text).toContain(part);
  expect(text.indexOf('gone()')).toBeLessThan(text.indexOf('@@ -1,2'));
  expect(shown).toContain('class="primary">Send review · 4</button>');
});

it('names what a push did to the comments', () => {
  const lost = note('x', { lost: 'line' });
  const say = (comments: ReviewNote[], newer?: { commits?: number }) => newerText({ id: 'd', summary: '', comments, newer })?.join(' ');
  expect(say([note('a')])).toBeUndefined();
  expect(say([note('a')], { commits: 2 })).toBe('This PR has 2 new commits since you started your draft. 1 comment kept its line.');
  expect(say([note('a'), lost], {})).toBe('This PR changed since you started your draft. 1 comment kept its line, 1 lost it.');
  expect(say([lost], {})).toMatch(/ 1 comment lost its line\.$/);
  expect(say([lost, lost], {})).toMatch(/ 2 comments lost their line\.$/);
});

it('locks a review whose fate is unclear, and a draft that cannot be read', () => {
  for (const shown of [drafted([note('a')], { locked: true }), page({ view: { ...view, problem: 'The draft can\'t be read.' } })]) {
    expect(shown).toMatch(/disabled=""[^>]*>Send review/);
    expect(shown).not.toMatch(/>Edit<|aria-label="Comment on/);
  }
  expect(plain(drafted([note('a')], { locked: true }))).toContain('This review was just sent.It can be changed once GitHub says whether it arrived.');
  expect(page({ view: { ...view, problem: 'x' }, asking: 'discard' })).toContain('kept under another name');
});

it('asks before the review is sent, and lists every comment in the order of the diff', () => {
  const comments = [note('later', { path: 'notes.txt' }), note('b', { line: 3 }), note('a', { lost: 'line' })];
  const shown = plain(page({ view: { ...view, draft: { id: 'd', summary: 'Mostly names', comments } }, asking: 'send' }));
  for (const part of ['Send this review to PR #8?', 'Posts one Comment review on github.com as sample. The agent sees it when you resume it.', 'Comments · 3', 'Summary (optional)Mostly names',
    'src/beds.py · line 2 · changed since, so it goes into the summary']) expect(shown).toContain(part);
  // What was typed for a draft that is over stays out of the next one.
  expect(summaryKey('review:garden#8', { id: 'd', summary: '', comments })).not.toBe(summaryKey('review:garden#8', { id: 'e', summary: '', comments }));
  expect(inOrder({ ...view, draft: { id: 'd', summary: '', comments } }).map(item => item.id)).toEqual(['a', 'b', 'later']);
});

it('reads the diff again only for something newer', () => {
  expect([isBehind(3, 'a', 'a', 3), isBehind(3, 'a', 'a', 2), isBehind(3, undefined, 'a'), isBehind(3, 'a', undefined)]).toEqual([false, false, false, false]);
  expect([isBehind(3, 'a', 'a', 4), isBehind(3, 'a', 'b', 3), isBehind(3, 'a', '')]).toEqual([true, true, true]);
});

it('gives back what was typed for a line that is gone, and offers no way to put it on another one', () => {
  const at: Box = { path: 'src/beds.py', side: 'RIGHT', line: 2, text: 'new = 2' };
  const boxes: Box[] = [at, { ...at, text: 'new = 1' }, { ...at, path: 'away.py' }, { ...at, id: 'a' }, { ...at, id: 'z' }];
  expect(strays(boxes, { ...view, draft: { id: 'd', summary: '', comments: [note('a')] } })).toEqual([boxes[1], boxes[2], boxes[4]]);
  expect(plain(page({ boxes: [at] }))).toContain('Comment on line 2Ctrl Enter adds itCancelAdd comment');
  const stray = plain(page({ boxes: [boxes[2]] }));
  expect(stray).toContain('This line of away.py is no longer in the diff. Copy your text before you close the box.');
  expect(stray).not.toContain('Add comment');
});

it('shows a failed read, and keeps the last diff after a later one', () => {
  expect(plain(page({ view: undefined }))).toContain('Reading the diff…');
  expect(plain(page({ view: undefined, problem: 'No answer' }))).toMatch(/No answerTry again/);
  expect(plain(page({ problem: 'No answer' }))).toMatch(/No answerThis is the diff as it was last read.Try again.*Files · 2/);
  expect(plain(page({ view: { ...view, open: false } }))).toContain('This PR is no longer open.');
});

const issue: WorkIssue = { number: 6, title: 'Add the schedule', url: 'https://github.com/example/garden/issues/6', labels: [], assignees: [], milestone: '', createdAt: '', status: '', inWork: true, notes: [] };
const session = (more: Partial<Session>): Session => ({ host: 'claude', id: 's', group: 'review', state: 'finished', last: 'finished', at: 1, repo: 'garden', issue: 6, limited: false, phase: 'pr-open', ...more });
const waiting = { reviews: [7], comments: 3, url: 'https://github.com/example/garden/pull/8#pullrequestreview-7', since: 9 };
const sent = { id: 'review-sent:garden#8:7', kind: 'review-sent' as const, repo: 'garden', number: 8, title: 'Your review of PR #8 waits for the agent', since: 9, action: { type: 'repo' as const, folder: 'garden' } };
/** The repo's screen, as buttons and text. */
function row(marks: ReviewMark[], sessions: Session[] = [], inbox: State['inbox'] = [], more: Partial<Repo> = {}) {
  const state: State = { sample: true, repos: [{ ...repo, issues: [issue], reviews: marks, ...more }], updated: 1, error: '', homeView: 'list', sessions, inbox };
  const shown = renderToStaticMarkup(<Dashboard state={state} route="repo" folder="garden" error="" now={5000} hash="#secret" />).replaceAll('<!-- -->', '');
  const buttons = /<div class="row-actions">.*?<\/div>(?=<\/li>|<(?:div|details) class="answer)/.exec(shown)?.[0] ?? '';
  return { shown, text: plain(shown), buttons: [...buttons.matchAll(/<(?:button|a)\b([^>]*)>([^<]*)/g)].map(([, more, text]) => more.includes('primary') ? `${text} main` : text) };
}

it('a row opens the diff and says that a draft waits', () => {
  expect(row([]).buttons).toEqual(['Merge', 'Review', 'Resume']);
  expect(row([]).shown).toContain('href="/repos/garden/pulls/8#secret"');
  const draft = row([{ pr: 8, rev: 2, comments: 1 }]);
  expect(draft.buttons).toContain('Continue review · 1');
  expect(draft.text).toContain('Review draft with 1 comment');
  expect(row([{ pr: 8, rev: 2, comments: 0 }]).text).not.toContain('Review draft');
  expect(row([{ pr: 8, rev: 2, comments: 2, locked: true }]).text).toContain('Review sent; GitHub has not confirmed it yet');
  expect(row([{ pr: 8, rev: 0, comments: 0, problem: 'The draft can\'t be read.' }]).text).toContain('The draft can\'t be read.');
});

it('a sent review is told with Resume once the agent can take it', () => {
  const marks = [{ pr: 8, rev: 3, comments: 0, waiting }];
  const idle = row(marks, [session({ replies: true })], [sent]);
  expect(idle.buttons).toEqual(['Resume main', 'Merge', 'Review', 'Dismiss review']);
  expect(idle.text).toContain('Review sent');
  expect(idle.text).toContain('Your review with 3 comments waits for the agent');
  expect(idle.shown).toContain(`href="${waiting.url}"`);
  const none = row(marks, [], [sent]);
  expect(none.buttons).toEqual(['Resume main', 'Merge', 'Review', 'Dismiss review']);
  expect(none.shown).toContain('Resumes #6 with a background Claude agent and points it at your review. This uses tokens.');
  const busy = row(marks, [session({ group: 'working', state: 'working', phase: undefined })], [{ ...sent, fixing: true }]);
  expect(busy.buttons).toEqual(['Merge', 'Review', 'Dismiss review']);
  expect(busy.text).toContain('Your review with 3 comments waits until Claude\'s turn ends');
  const away = row(marks, [session({ terminal: true, actions: ['terminal'] })], [sent]);
  expect(away.buttons).not.toContain('Resume main');
  expect(away.text).toContain('Your review with 3 comments waits. Tell Claude in its terminal');
  const two = row([{ ...marks[0], waiting: { ...waiting, reviews: [7, 9] } }], [], [sent]);
  expect(two.text).toContain('Your 2 reviews with 3 comments wait for the agent');
});

it('a draft outlives its pull request', () => {
  const closed = row([{ pr: 8, rev: 3, comments: 2 }, { pr: 9, rev: 1, comments: 0 }], [], [], { prs: [] });
  expect(closed.text).toContain('Drafts for closed pull requests · 1PR #8Review draft with 2 commentsContinue review · 2');
});

it('the address of a pull request opens its diff', () => {
  const state: State = { sample: true, repos: [repo], updated: 1, error: '', homeView: 'list' };
  const open = vi.fn(() => new Promise<never>(() => {}));
  const shown = renderToStaticMarkup(<Dashboard state={state} route="review" folder="garden" pull={8} error="" now={5000} hash="" actions={{ reviews: { open } } as never} />).replaceAll('<!-- -->', '');
  expect(plain(shown)).toContain('Add the schedule');
  expect(plain(shown)).toContain('Reading the diff…');
  expect(shown).toMatch(/aria-current="page"[^>]*><span>Repos/);
});
