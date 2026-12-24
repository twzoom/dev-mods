/** Keeps the owner's draft of a review per pull request, posts it once, and tells the agent of it. */
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { lineMap, offered, parsePatch } from '../diff.ts';
import { nextFor, reviewIssue, reviewText } from '../review.ts';
import type { Repo, RepoSnapshot, ReviewChange, ReviewDraft, ReviewMark, ReviewNote, ReviewSend, ReviewSide, ReviewState, ReviewView,
  Session, SessionHost, WriteResult } from '../types.ts';
import { HELD, replaceFile, whenFree } from './atomic.ts';
import { Refused } from './git.ts';
import { Paused, RequestFailed, slug, type GitHub, type PullDiff, type PullFile, type ReviewComment } from './github.ts';
import { Outdated } from './mockups.ts';
import type { AgentRequests } from './starts.ts';

/** `head`, `mergeBase` and `sha`, the file's blob, say where it was written. They never change, so that moves do not add up. */
type Comment = {
  id: string; rev: number; at: number; body: string; path: string; from?: string; side: ReviewSide; line: number; text: string;
  head: string; mergeBase: string; sha: string;
};
type Draft = {
  id: string; at: number; head: string; commits: number; summary: string; comments: Comment[];
  /** Set before the review is posted, until it is clear whether GitHub took it. `ended`: when that attempt was over. */
  sending?: { at: number; ended?: number };
};
type Waiting = { review: number; comments: number; at: number };
export type SavedReview = { v: 1; repo: string; pr: number; rev: number; viewed: Record<string, string>; draft?: Draft; waiting: Waiting[] };

export type ReviewStore = {
  /** Every saved pull request of a repository; one without `saved` can't be read. */
  list: (repo: Repo) => Promise<{ pr: number; saved?: SavedReview }[]>;
  write: (repo: Repo, saved: SavedReview) => Promise<void>;
  /** Moves a file that can't be read out of the way. */
  aside: (repo: Repo, pr: number) => Promise<void>;
};

const DAY = 86_400_000;
/** How long a file that holds only Viewed marks stays. */
const KEPT = 30 * DAY;
/** How long GitHub may take to finish what it received, once `gh` gave up. */
const SETTLE = 60_000;
/** The runner ends `gh` after this long. */
const RUN = 30_000;
const COMMENTS = 100;
/** GitHub's own limit for one text. */
const BODY = 65_536;
/** Pull requests whose diffs stay in memory, and heads of each. */
const [PULLS, HEADS] = [4, 2];

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string';

/** Only a file this version wrote. */
function parse(text: string, repo: string, pr: number): SavedReview | undefined {
  let data: any;
  try { data = JSON.parse(text); } catch { return; }
  const { draft } = data ?? {};
  const good = data?.v === 1 && data.repo === repo && data.pr === pr && isCount(data.rev) && data.viewed && typeof data.viewed === 'object'
    && Object.values(data.viewed).every(isText)
    && Array.isArray(data.waiting) && data.waiting.every((item: any) => [item?.review, item?.comments, item?.at].every(isCount))
    && (draft === undefined || (isText(draft?.id) && /^[a-f0-9]{16}$/.test(draft.id) && isText(draft.summary) && isText(draft.head)
      && [draft.at, draft.commits].every(isCount) && Array.isArray(draft.comments)
      && (draft.sending === undefined || (isCount(draft.sending?.at) && (draft.sending.ended === undefined || isCount(draft.sending.ended))))
      && draft.comments.every((item: any) => [item?.id, item?.body, item?.path, item?.text, item?.head, item?.mergeBase, item?.sha].every(isText)
        && [item.rev, item.at, item.line].every(isCount) && ['LEFT', 'RIGHT'].includes(item.side) && (item.from === undefined || isText(item.from)))));
  return good ? data : undefined;
}

/** One file per pull request, in `~/.dev-mods/reviews/<host>/<owner>/<name>/`. */
export class ReviewFiles implements ReviewStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly read: (file: string) => Promise<string>;
  constructor(directory: string, now = Date.now, read = (file: string) => readFile(file, 'utf8')) {
    this.directory = join(directory, 'reviews'); this.now = now; this.read = read;
  }

  private folder(repo: Repo) {
    const parts = slug(repo).split('/');
    if (parts.length !== 3 || parts.some(part => !/^[\w.-]+$/.test(part) || /^\.+$/.test(part))) throw Error('Invalid repository name');
    return join(this.directory, ...parts);
  }

  async list(repo: Repo) {
    const folder = this.folder(repo);
    let names: string[];
    try { names = await readdir(folder); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const found: { pr: number; saved?: SavedReview }[] = [];
    for (const name of names) {
      const pr = Number(/^([1-9]\d{0,8})\.json$/.exec(name)?.[1]);
      if (!pr) continue;
      const file = join(folder, name);
      const text = await whenFree(() => this.read(file)).catch((error: NodeJS.ErrnoException) => {
        // A good draft that another program holds must not count as a broken one. The next scan lists them again.
        if (HELD.includes(error.code ?? '')) throw error;
        return '';
      });
      const saved = parse(text, slug(repo), pr);
      if (saved && !saved.draft && !saved.waiting.length) {
        const old = await stat(file).then(info => this.now() - info.mtimeMs > KEPT, () => false);
        if (old && await rm(file, { force: true }).then(() => true, () => false)) continue;
      }
      found.push({ pr, saved });
    }
    return found;
  }

  write(repo: Repo, saved: SavedReview) {
    return replaceFile(join(this.folder(repo), `${saved.pr}.json`), JSON.stringify(saved, null, 2) + '\n');
  }

  aside(repo: Repo, pr: number) {
    const folder = this.folder(repo);
    return rename(join(folder, `${pr}.json`), join(folder, `${pr}.unreadable-${this.now()}.json`));
  }
}

/** Where a comment stands in a diff. */
type Place = { path: string; line: number; lost?: 'line' | 'file' };
type Loaded = { diff: PullDiff; lines: Map<string, Map<string, string>>; texts: Map<string, Promise<string | undefined>>; places: Map<string, Promise<Place>> };
type Entry = {
  repo: Repo; pr: number; saved: SavedReview; broken: boolean; loaded: Loaded[]; used: number; work: Promise<unknown>;
  posting: boolean; checking: boolean; checkAt: number; telling: boolean;
  /** Changed since the start, so a tab can show something older. */
  changed: boolean;
};
export type ReviewTools = {
  github: Pick<GitHub, 'pullDiff' | 'text' | 'reviews' | 'postReview' | 'assertAvailable'>;
  store: ReviewStore;
  agents: Pick<AgentRequests, 'reply' | 'start'>;
  /** The sessions after asking for them again. */
  look: () => Promise<{ sessions: Session[]; read: boolean }>;
  /** Whether Claude agents may be running here, so that they have to be listed first. */
  claudeOn: () => boolean;
  /** Why this CLI can't start an agent now. */
  unavailable: (host: SessionHost) => string | undefined;
  now?: () => number;
};

const mark = (draft: Draft) => `<!-- dev-mods:review:${draft.id} -->`;
const newId = () => randomBytes(8).toString('hex');
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const clean = (text: string) => text.replace(/\r\n?/g, '\n').trim();

/** Code of any content, in ticks that it can't close. */
function fence(text: string, least: number) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  return '`'.repeat(Math.max(least, longest + 1));
}
function inline(text: string) {
  const ticks = fence(text, 1);
  return ticks.length > 1 ? `${ticks} ${text} ${ticks}` : ticks + text + ticks;
}

/** A comment whose line is gone, for the review's summary. */
function lostText({ path, side, line, text, head, body }: Comment) {
  const ticks = fence(text, 3);
  return `**${inline(path)}, ${side === 'LEFT' ? 'deleted line' : 'line'} ${line}** at ${head.slice(0, 7)}, changed since:\n\n${ticks}\n${text.replace(/\r$/, '')}\n${ticks}\n\n${body}`;
}

/** The file of the diff that a comment's file is now. */
const fileNow = (diff: PullDiff, { path, from }: Comment): PullFile | undefined => diff.files.find(file => file.path === path)
  ?? diff.files.find(file => file.from !== undefined && (file.from === path || file.from === from));

export class Reviews {
  private readonly tools: ReviewTools;
  private readonly now: () => number;
  private readonly entries = new Map<string, Map<number, Entry>>();
  private readonly listing = new Map<string, Promise<void>>();
  /** Reviews whose agent was told, in case the file could not be written then. */
  private readonly told = new Set<string>();
  constructor(tools: ReviewTools) { this.tools = tools; this.now = tools.now ?? Date.now; }

  /** Reads a repository's files once. From then on this process is their only writer. */
  private async known(repo: Repo): Promise<Map<number, Entry>> {
    const key = slug(repo);
    let reading = this.listing.get(key);
    if (!reading) {
      reading = this.tools.store.list(repo).then(found => {
        this.entries.set(key, new Map(found.map(({ pr, saved }) => [pr, this.make(repo, pr, saved, !saved)])));
      });
      this.listing.set(key, reading);
      reading.catch(() => this.listing.delete(key));
    }
    await reading;
    return this.entries.get(key)!;
  }

  private make(repo: Repo, pr: number, saved?: SavedReview, broken = false): Entry {
    return { repo, pr, saved: saved ?? { v: 1, repo: slug(repo), pr, rev: 0, viewed: {}, waiting: [] }, broken, loaded: [], used: 0,
      work: Promise.resolve(), posting: false, checking: false, checkAt: 0, telling: false, changed: false };
  }

  /** A rate limit says when it ends, wherever it was met. */
  private async limited<T>(run: () => Promise<T>, more = ''): Promise<T> {
    try { return await run(); }
    catch (error) { throw error instanceof Paused ? new Refused(error.message + more) : error; }
  }

  private async entry(repo: Repo, pr: number): Promise<Entry> {
    const all = await this.known(repo).catch(({ code }: NodeJS.ErrnoException) => {
      throw new Refused(`Your drafts could not be read${code ? ` (${code})` : ''}. Try again in a moment.`);
    });
    let entry = all.get(pr);
    if (!entry) all.set(pr, entry = this.make(repo, pr));
    return entry;
  }

  /** One change of a pull request's draft at a time. */
  private turn<T>(entry: Entry, run: () => Promise<T>): Promise<T> {
    const turn = entry.work.then(run);
    entry.work = turn.catch(() => {});
    return turn;
  }

  /** The file first: what could not be saved did not happen. */
  private async save(entry: Entry, change: Partial<SavedReview>) {
    const saved = { ...entry.saved, ...change, rev: entry.saved.rev + 1 };
    try { await this.tools.store.write(entry.repo, saved); }
    catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      throw new Refused(`The draft could not be saved${code ? ` (${code})` : ''}. Nothing changed.`);
    }
    entry.saved = saved;
    entry.changed = true;
  }

  private problem(entry: Entry) {
    return entry.broken ? `The draft in ~/.dev-mods/reviews/${slug(entry.repo)}/${entry.pr}.json can't be read. Discard it to start a new one; the file is kept.` : undefined;
  }

  /** The diff as GitHub has it now. */
  private async load(entry: Entry): Promise<Loaded> {
    const diff = await this.tools.github.pullDiff(entry.repo, entry.pr).catch(error => {
      if (error instanceof RequestFailed && error.status === 404) throw new Refused(`PR #${entry.pr} was not found on ${entry.repo.host}.`);
      throw error;
    });
    const same = entry.loaded.find(item => item.diff.head === diff.head && item.diff.mergeBase === diff.mergeBase);
    const loaded: Loaded = same ? { ...same, diff } : { diff, lines: new Map(), texts: new Map(), places: new Map() };
    entry.loaded = [loaded, ...entry.loaded.filter(item => item !== same)].slice(0, HEADS);
    entry.used = this.now();
    const others = [...this.entries.values()].flatMap(all => [...all.values()]).filter(item => item !== entry && item.loaded.length);
    for (const old of others.sort((a, b) => b.used - a.used).slice(PULLS - 1)) old.loaded = [];
    return loaded;
  }

  private linesOf(loaded: Loaded, file: PullFile) {
    let lines = loaded.lines.get(file.path);
    if (!lines) loaded.lines.set(file.path, lines = offered(parsePatch(file.patch ?? '')));
    return lines;
  }

  private place(entry: Entry, loaded: Loaded, comment: Comment): Promise<Place> {
    const known = loaded.places.get(comment.id);
    if (known) return known;
    const found = this.find(entry, loaded, comment);
    loaded.places.set(comment.id, found);
    // A read that failed says nothing about the line.
    found.catch(() => loaded.places.delete(comment.id));
    return found;
  }

  /** Follows a comment's line to a newer diff. What is not certain is lost, never guessed. */
  private async find(entry: Entry, loaded: Loaded, comment: Comment): Promise<Place> {
    const { diff } = loaded;
    const { side, line, text } = comment;
    const file = fileNow(diff, comment);
    if (!file) return { path: comment.path, line, lost: 'file' };
    const read = (path: string, ref: string) => {
      const key = `${ref}:${path}`;
      let reading = loaded.texts.get(key);
      if (!reading) {
        loaded.texts.set(key, reading = this.tools.github.text(entry.repo, path, ref));
        reading.catch(() => loaded.texts.delete(key));
      }
      return reading;
    };
    const [was, is] = side === 'RIGHT' ? [[comment.path, comment.head], [file.path, diff.head]]
      : [[comment.from ?? comment.path, comment.mergeBase], [file.from ?? file.path, diff.mergeBase]];
    let now: number | undefined = line;
    if (side === 'RIGHT' ? file.sha !== comment.sha : was[0] !== is[0] || was[1] !== is[1]) {
      const [before, after] = [await read(was[0], was[1]), await read(is[0], is[1])];
      now = before === undefined || after === undefined ? undefined : lineMap(before, after).get(line);
    }
    // GitHub takes only lines of the new diff.
    return now !== undefined && this.linesOf(loaded, file).get(`${side}:${now}`) === text ? { path: file.path, line: now }
      : { path: file.path, line, lost: 'line' };
  }

  private async view(entry: Entry, loaded: Loaded): Promise<ReviewState> {
    const { diff } = loaded;
    const { saved } = entry;
    const viewed = diff.files.filter(file => Object.hasOwn(saved.viewed, file.path) && saved.viewed[file.path] === file.sha).map(file => file.path);
    const state: ReviewState = { head: diff.head, rev: saved.rev, viewed, ...entry.broken && { problem: this.problem(entry) } };
    if (!saved.draft) return state;
    const { id, summary, sending, comments, commits, head } = saved.draft;
    const notes = await Promise.all(comments.map(async (comment): Promise<ReviewNote> => ({ id: comment.id, rev: comment.rev, body: comment.body,
      side: comment.side, text: comment.text, ...await this.place(entry, loaded, comment),
      ...comment.head !== diff.head && { commit: comment.head.slice(0, 7) } })));
    const draft: ReviewDraft = { id, summary, comments: notes, ...sending && { locked: true },
      ...head !== diff.head && { newer: diff.commits > commits ? { commits: diff.commits - commits } : {} } };
    return { ...state, draft };
  }

  /** The pull request's diff and the draft on it. */
  async open(repo: Repo, number: number): Promise<ReviewView> {
    const entry = await this.entry(repo, number);
    if (entry.saved.draft?.sending) await this.settle(entry).catch(() => {});
    const [loaded, shown] = await this.limited(async () => {
      const loaded = await this.load(entry);
      return [loaded, await this.view(entry, loaded)] as const;
    });
    const { title, url, open, branch, base, additions, deletions, changed, files } = loaded.diff;
    return { title, url, open, branch, base, additions, deletions, changed, commit: loaded.diff.head.slice(0, 7),
      files: files.map(({ sha: _, ...file }) => file), ...shown };
  }

  /** Changes the draft and answers with it as it is then. */
  async change(repo: Repo, number: number, change: ReviewChange): Promise<ReviewState | Record<string, never>> {
    const entry = await this.entry(repo, number);
    return this.turn(entry, () => this.limited(async () => {
      if (entry.broken && change.type !== 'discard') throw new Refused(this.problem(entry)!);
      if (change.type === 'dismiss') {
        await this.save(entry, { waiting: entry.saved.waiting.filter(item => !change.reviews.includes(item.review)) });
        return {};
      }
      // Read first, so that a change is either refused or both saved and shown.
      const loaded = entry.loaded[0] ?? await this.load(entry);
      if (change.type === 'discard') {
        if (change.rev !== entry.saved.rev) throw new Outdated('The draft changed in another tab. Look at it again.');
        this.unlocked(entry);
        if (entry.broken) {
          try { await this.tools.store.aside(repo, number); }
          catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            if (code !== 'ENOENT') throw new Refused(`The file could not be moved${code ? ` (${code})` : ''}. Nothing changed.`);
          }
          entry.broken = false;
          entry.saved = { ...entry.saved, rev: entry.saved.rev + 1 };
        } else await this.save(entry, { draft: undefined });
        return this.view(entry, loaded);
      }
      if (change.type === 'viewed') {
        const file = this.at(entry, change.head).diff.files.find(item => item.path === change.path);
        if (!file) throw new Outdated('That file is no longer in this pull request.');
        const { [change.path]: _, ...others } = entry.saved.viewed;
        await this.save(entry, { viewed: change.on ? { ...others, [change.path]: file.sha } : others });
        return this.view(entry, loaded);
      }
      this.unlocked(entry);
      await this.save(entry, { draft: change.type === 'add' ? await this.added(entry, loaded, change) : this.edited(entry, change) });
      return this.view(entry, loaded);
    }));
  }

  private unlocked({ saved }: Entry) {
    if (saved.draft?.sending) throw new Refused('This review was just sent. It can be changed once GitHub says whether it arrived.');
  }

  /** The diff a tab still shows, which can be the one before the newest. */
  private at(entry: Entry, head: string): Loaded {
    const shown = entry.loaded.find(item => item.diff.head === head);
    if (!shown) throw new Outdated('This pull request moved on since the page showed it. Look at it again.');
    return shown;
  }

  private async added(entry: Entry, newest: Loaded, { head, path, side, line, body }: Extract<ReviewChange, { type: 'add' }>): Promise<Draft> {
    const shown = this.at(entry, head);
    const file = shown.diff.files.find(item => item.path === path);
    const text = file && this.linesOf(shown, file).get(`${side}:${line}`);
    if (!file || text === undefined) throw new Refused('GitHub takes no comment on that line.');
    const at = this.now();
    const { diff } = shown;
    const draft = entry.saved.draft ?? { id: newId(), at, head, commits: diff.commits, summary: '', comments: [] };
    if (draft.comments.length >= COMMENTS) throw new Refused(`A review holds at most ${COMMENTS} comments. Send this one first.`);
    const comment: Comment = { id: newId(), rev: 1, at, body: clean(body), path, ...file.from !== undefined && { from: file.from }, side, line, text,
      head, mergeBase: diff.mergeBase, sha: file.sha };
    await this.place(entry, newest, comment);
    return { ...draft, comments: [...draft.comments, comment] };
  }

  /** Without its last comment a draft is over. */
  private edited(entry: Entry, change: Extract<ReviewChange, { type: 'edit' | 'remove' }>): Draft | undefined {
    const { draft } = entry.saved;
    if (!draft || draft.comments.find(item => item.id === change.id)?.rev !== change.rev) {
      throw new Outdated('That comment changed in another tab. Look at it again.');
    }
    const comments = draft.comments.flatMap(item => item.id !== change.id ? [item]
      : change.type === 'edit' ? [{ ...item, rev: item.rev + 1, body: clean(change.body) }] : []);
    return comments.length ? { ...draft, comments } : undefined;
  }

  /** Posts the whole draft as one Comment review, exactly once. */
  async send(repo: Repo, number: number, { head, rev, summary }: ReviewSend): Promise<WriteResult> {
    const entry = await this.entry(repo, number);
    if (entry.posting) throw new Refused('This review is already being sent.');
    entry.posting = true;
    try {
      const { draft, review } = await this.turn(entry, () => this.limited(async () => {
        this.unlocked(entry);
        if (entry.broken) throw new Refused(this.problem(entry)!);
        const { draft } = entry.saved;
        if (!draft) throw new Outdated('This draft is gone. It was sent or discarded in another tab.');
        if (entry.saved.rev !== rev) throw new Outdated('The draft changed in another tab. Nothing was sent; look at it again.');
        const loaded = await this.load(entry);
        if (loaded.diff.head !== head) throw new Outdated('This pull request has new commits. Nothing was sent; look at them first.');
        const comments: ReviewComment[] = [];
        const lost: string[] = [];
        for (const comment of draft.comments) {
          const place = await this.place(entry, loaded, comment);
          if (place.lost) lost.push(lostText(comment));
          else comments.push({ path: place.path, line: place.line, side: comment.side, body: comment.body });
        }
        const body = [clean(summary), ...lost, mark(draft)].filter(Boolean).join('\n\n');
        if (body.length > BODY) throw new Refused('The summary is too long for GitHub, together with the comments that lost their line. Nothing was sent.');
        this.tools.github.assertAvailable(repo.host);
        const sending: Draft = { ...draft, summary, sending: { at: this.now() } };
        await this.save(entry, { draft: sending });
        return { draft: sending, review: { head, body, comments } };
      }, '. Nothing was sent.'));
      let id: number | undefined;
      try { ({ id } = await this.tools.github.postReview(repo, number, review)); }
      catch (error) {
        const refused = error instanceof Paused || (error instanceof RequestFailed && error.status >= 400 && error.status < 500 && error.status !== 408);
        await this.turn(entry, () => this.save(entry, { draft: { ...draft, sending: refused ? undefined : { ...draft.sending!, ended: this.now() } } }));
        if (refused) throw this.refusal(error);
        // GitHub may have taken it all the same.
        if (!await this.check(entry).catch(() => false)) {
          throw new Refused('GitHub did not say whether it took the review. The draft is locked until that is clear, which takes about a minute.');
        }
      }
      // It is on GitHub, so this is no failure: the next scan finds it there by its mark.
      if (id !== undefined) await this.turn(entry, () => this.sent(entry, id)).catch(() => {});
      return { ok: true, message: `Review with ${plural(draft.comments.length, 'comment')} sent to PR #${number}` };
    } finally { entry.posting = false; }
  }

  /** GitHub took nothing. Its own words can repeat the comments, so they are only compared. */
  private refusal(error: Error) {
    if (error instanceof Paused) return new Refused(`${error.message}. Nothing was sent.`);
    const { status, reason } = error as RequestFailed;
    if (/pending review/i.test(reason)) return new Refused('You have a pending review on GitHub. Submit or discard it there first. Nothing was sent.');
    if (status === 422) return new Outdated('GitHub did not take these comments. Nothing was sent; look at the diff again.');
    return new Refused(status === 401 || status === 403 || status === 429 ? 'GitHub refused the review. Check your sign-in and its limits. Nothing was sent.'
      : `GitHub refused the review (${status}). Nothing was sent.`);
  }

  private async sent(entry: Entry, id: number) {
    const { draft, waiting } = entry.saved;
    // The other of the two ways to learn of it was faster.
    if (!draft?.sending) return;
    await this.save(entry, { draft: undefined, waiting: [...waiting.filter(item => item.review !== id), { review: id, comments: draft.comments.length, at: this.now() }] });
  }

  /** Looks for a review whose answer never came. Tells whether it is there. */
  private async check(entry: Entry): Promise<boolean> {
    const { draft } = entry.saved;
    if (!draft?.sending) return false;
    const { at, ended = at + RUN } = draft.sending;
    const over = this.now() >= ended + SETTLE;
    const text = mark(draft);
    const found = (await this.tools.github.reviews(entry.repo, entry.pr)).find(review => review.body.includes(text));
    await this.turn(entry, async () => {
      if (entry.saved.draft?.id !== draft.id || !entry.saved.draft.sending) return;
      if (found) await this.sent(entry, found.id);
      // Everything GitHub received is done by now, so it never got this one.
      else if (over) await this.save(entry, { draft: { ...entry.saved.draft, sending: undefined } });
    });
    return Boolean(found);
  }

  private async settle(entry: Entry) {
    if (entry.posting || entry.checking) return;
    entry.checking = true;
    try { await this.check(entry); }
    finally { entry.checking = false; }
  }

  /** Tells the issue's agent of the reviews that wait: in its session, or in a new one. */
  async resume(repo: RepoSnapshot, number: number, preferred: SessionHost): Promise<{ status: number; body: { message: string } }> {
    const entry = await this.entry(repo, number);
    if (entry.telling) throw new Refused('The agent is already being resumed.');
    entry.telling = true;
    try {
      const waiting = this.waiting(entry);
      if (!waiting.length) throw new Refused('No review waits for this agent any more.');
      const { sessions, read } = await this.tools.look();
      if (!read && this.tools.claudeOn()) throw new Refused('Claude\'s agents could not be read. Try again in a moment.');
      const issue = repo.issues?.find(item => item.number === reviewIssue(repo, number, sessions));
      if (!issue) throw new Refused(`PR #${number} belongs to no open issue.`);
      const next = nextFor(sessions, repo.folder, issue.number);
      if (next.kind === 'wait') throw new Refused('That agent is in a turn. Resume it once the turn ends.');
      if (next.kind === 'away') throw new Refused('Tell that agent in its terminal, or stop it first.');
      const reviews = waiting.map(item => ({ id: item.review, url: this.address(entry, item.review) }));
      const tell = () => {
        if (next.kind === 'reply') return this.tools.agents.reply(next.session.host, next.session.id, next.session.at, reviewText(number, reviews, false));
        const host = next.host && !this.tools.unavailable(next.host) ? next.host : preferred;
        const off = this.tools.unavailable(host);
        if (off) throw new Refused(`${off}.`);
        return this.tools.agents.start({ repo, issue, action: 'resume', host, context: reviewText(number, reviews, true) });
      };
      const reply = await tell();
      if (reply.status === 200 || ('maybe' in reply.body && reply.body.maybe)) {
        for (const { id } of reviews) this.told.add(`${slug(repo)}:${id}`);
        await this.forget(entry);
      }
      return reply;
    } finally { entry.telling = false; }
  }

  private waiting = (entry: Entry) => entry.saved.waiting.filter(item => !this.told.has(`${entry.saved.repo}:${item.review}`));
  private address = ({ repo, pr }: Entry, review: number) =>
    `https://${repo.host}/${repo.owner}/${repo.name}/pull/${pr}#pullrequestreview-${review}`;

  /** Drops what no longer waits from the file. It is tried again on the next scan. */
  private forget(entry: Entry, all = false) {
    return this.turn(entry, async () => {
      const waiting = all ? [] : this.waiting(entry);
      if (waiting.length !== entry.saved.waiting.length) await this.save(entry, { waiting });
    }).catch(() => {});
  }

  /** What every scan shows of a repository's reviews. It also settles what is unclear, and drops what is over. */
  async state(repo: RepoSnapshot, sessions: Session[] = []): Promise<ReviewMark[]> {
    let all: Map<number, Entry>;
    try { all = await this.known(repo); } catch { return []; }
    const marks: ReviewMark[] = [];
    for (const entry of all.values()) {
      const { saved, pr } = entry;
      const { draft } = saved;
      if (draft?.sending && !entry.posting && !entry.checking && this.now() >= entry.checkAt) {
        // Right away once, and then when the answer is final.
        const { at, ended = at + RUN } = draft.sending;
        entry.checkAt = Math.max(this.now() + RUN, Math.min(ended + SETTLE, this.now() + SETTLE));
        void this.settle(entry).catch(() => {});
      }
      const known = repo.fetchedAt !== undefined && !repo.stale;
      if (saved.waiting.length && (this.waiting(entry).length < saved.waiting.length || known && !repo.prs?.some(item => item.number === pr))) {
        void this.forget(entry, known && !repo.prs?.some(item => item.number === pr));
      }
      const waiting = reviewIssue(repo, pr, sessions) === undefined ? [] : this.waiting(entry);
      if (!draft && !waiting.length && !entry.broken) {
        // A tab that shows this diff still has to learn that the draft is over.
        if (entry.loaded.length || entry.changed) marks.push({ pr, rev: saved.rev, comments: 0 });
        continue;
      }
      marks.push({ pr, rev: saved.rev, comments: draft?.comments.length ?? 0, ...draft?.sending && { locked: true },
        ...entry.broken && { problem: this.problem(entry) },
        ...waiting.length && { waiting: { reviews: waiting.map(item => item.review), comments: waiting.reduce((sum, item) => sum + item.comments, 0),
          url: this.address(entry, waiting[0].review), since: Math.max(...waiting.map(item => item.at)) } } });
    }
    return marks.sort((a, b) => a.pr - b.pr);
  }
}
