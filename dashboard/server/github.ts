import { execFile } from 'node:child_process';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { graphPrs, restRuns, parseOpenIssues, githubApiArgv, dashboardPrFields, dashboardCheckFields, mergeStatus,
  dashboardPrPage, dashboardDefaultBranch, dashboardPending, dashboardChecksPending, validateRestRuns, validateRestIssues } from '../../plugins/gh-status/hooks/gh.ts';
import type { Runner } from '../../plugins/gh-status/hooks/gh.ts';
import type { Repo } from './repos.ts';
import { isAuto, isManual } from '../queue.ts';
import type { Quota } from '../types.ts';
import { finishedTasks } from './finished.ts';

const VIEWER = 60 * 60_000;
const PASSED = ['success', 'neutral', 'skipped'];
type CommentMarker = { id: number; at: number; mockup: boolean; owner: boolean; decision?: string };
/** The mark in a decision that the dashboard posted on mockups; see `marker` in mockups.ts. */
const DECISION = /<!-- dev-mods:mockups:\d+:[a-f0-9]{16} -->\s*$/;
const PNG = 'iVBORw0KGgo';
/** An issue another one is linked to. `repo` is `owner/name`, which can be another repository. */
export type LinkedIssue = { repo: string; number: number; open: boolean };
/** Whether an issue has open blockers or open sub-issues. `undefined`: the list did not say, so ask for them. */
export type IssueLinks = { blocked: boolean | undefined; parts: boolean | undefined;
  /** GitHub's numbers of both, which change with the links. */
  counts?: string };
/** GitHub answered with an error. `reason` is its own text, which can repeat what was sent: match it, never show or log it. */
export class RequestFailed extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) { super('GitHub request failed'); this.status = status; this.reason = reason; }
}
/** The host takes no requests until its limit resets, so nothing was sent. */
export class Paused extends Error {}
class Truncated extends Error {}
/** A pull request's file as GitHub lists it. `sha` is the blob, `patch` is missing when GitHub shows no lines. */
export type PullFile = { path: string; from?: string; status: string; sha: string; additions: number; deletions: number; patch?: string };
export type PullDiff = {
  title: string; url: string; open: boolean; branch: string; base: string; author: string; commits: number;
  head: string; mergeBase: string; additions: number; deletions: number;
  /** How many files changed, which can be more than GitHub lists. */
  changed: number; files: PullFile[];
};
export type ReviewComment = { path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string };
/** GitHub lists no more files of a pull request. */
const LISTED = 3000;
type MakeRunner = (repo: Repo, input?: string) => Runner;
export type Outcome = 'open' | 'merged' | 'closed';
type Page = { body: any; etag?: string; next?: string; markers?: CommentMarker[] };

export const slug = (repo: Repo) => `${repo.host}/${repo.owner}/${repo.name}`.toLowerCase();

function response(text: string) {
  const separator = /\r?\n\r?\n/.exec(text);
  if (!separator) throw Error('GitHub response unavailable');
  const [statusLine, ...lines] = text.slice(0, separator.index).split(/\r?\n/);
  const match = /^HTTP\/\S+\s+(\d+)/.exec(statusLine);
  if (!match) throw Error('GitHub response unavailable');
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(match[1]), headers, body: text.slice(separator.index + separator[0].length) };
}

/** GitHub's explanation of an error, for comparison only. */
function reasonOf(body: string) {
  try {
    const { message, errors } = JSON.parse(body);
    return [message, ...Array.isArray(errors) ? errors.map(item => typeof item === 'string' ? item : item?.message) : []].filter(item => typeof item === 'string').join(' ');
  } catch { return ''; }
}

const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/');

export class GitHub {
  private pages = new Map<string, Page>();
  private quotas = new Map<string, Map<string, Quota>>();
  private pauses = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private viewers = new Map<string, { login: string; at: number }>();
  private readonly runner: MakeRunner;
  private readonly now: () => number;
  constructor(runner: MakeRunner, now = Date.now) { this.runner = runner; this.now = now; }

  budgets(hosts = [...this.quotas.keys()]) {
    return Object.fromEntries(hosts.map(host => [host, Object.fromEntries(
      [...(this.quotas.get(host) ?? [])].filter(([, quota]) => quota.reset > this.now()))]));
  }

  fraction(host: string) {
    if (this.pausedUntil(host)) return 0;
    return Math.min(1, ...[...(this.quotas.get(host)?.values() ?? [])]
      .filter(q => q.reset > this.now()).map(q => q.remaining / q.limit));
  }

  pausedUntil(host: string) {
    const reset = Math.max(this.pauses.get(host) ?? 0, ...[...(this.quotas.get(host)?.values() ?? [])]
      .filter(q => q.remaining === 0).map(q => q.reset));
    return reset > this.now() ? reset : undefined;
  }

  pausedHosts() {
    return [...new Set([...this.quotas.keys(), ...this.pauses.keys()])].filter(host => this.pausedUntil(host));
  }

  assertAvailable(host: string) {
    const until = this.pausedUntil(host);
    if (until) throw new Paused(`GitHub limit reached, resumes at ${new Date(until).toLocaleTimeString()}`);
  }

  private async request(repo: Repo, endpoint: string, fields: string[], active: () => boolean, runner = this.runner, keep = true, input?: string): Promise<Page> {
    // Serialize calls sharing a host so each request sees the last quota headers.
    const previous = this.queues.get(repo.host) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => {
      if (!active()) throw Error('Refresh cancelled');
      return this.fetchPage(repo, endpoint, fields, runner, keep, input);
    });
    this.queues.set(repo.host, current);
    try { return await current; }
    finally { if (this.queues.get(repo.host) === current) this.queues.delete(repo.host); }
  }

  private async fetchPage(repo: Repo, endpoint: string, fields: string[], runner: MakeRunner, keep: boolean, input?: string): Promise<Page> {
    this.assertAvailable(repo.host);
    const key = `${slug(repo)}:${endpoint}`;
    const previous = fields.length ? undefined : this.pages.get(key);
    const args = githubApiArgv(repo.host, endpoint, fields, previous?.etag);
    const result = await runner(repo, input)(args);
    const { status, headers, body } = response(result.stdout);
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const limit = Number(headers.get('x-ratelimit-limit'));
    const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
    if (status === 403 || status === 429) {
      const retry = headers.get('retry-after');
      const primary = headers.get('x-ratelimit-remaining') === '0' ? reset : 0;
      const secondary = retry === undefined ? 0 : /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry);
      const until = Math.max(this.pauses.get(repo.host) ?? 0, primary || 0, secondary || 0);
      if (until > this.now()) this.pauses.set(repo.host, until);
    }
    if (headers.has('x-ratelimit-remaining') && Number.isFinite(remaining) && remaining >= 0 && limit > 0 && reset > 0) {
      const resources = this.quotas.get(repo.host) ?? new Map<string, Quota>();
      resources.set(headers.get('x-ratelimit-resource') ?? 'core', { remaining, limit, reset });
      this.quotas.set(repo.host, resources);
    }
    if (result.isStdoutTruncated) throw new Truncated('GitHub response truncated');
    const link = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
    const next = link ? new URL(link).searchParams.get('page') : undefined;
    if (link && (!next || !/^\d+$/.test(next))) throw Error('Invalid pagination');
    if (status === 304 && previous) {
      if (headers.has('link')) previous.next = next ?? undefined;
      return previous;
    }
    if (status < 200 || status >= 300 || result.exitCode) throw new RequestFailed(status, reasonOf(body));
    let parsed = JSON.parse(body);
    if (parsed.errors?.length) throw Error('GitHub GraphQL request failed');
    // Anchored, as the path of a file can hold the same words.
    const list = /^repos\/[^/]+\/[^/]+\/(actions\/runs|issues|issues\/\d+\/comments)\?/.exec(endpoint)?.[1];
    if (list === 'actions/runs') validateRestRuns(parsed);
    if (list === 'issues') validateRestIssues(parsed);
    let markers: CommentMarker[] | undefined;
    if (list?.endsWith('/comments')) {
      if (!Array.isArray(parsed)) throw Error('Invalid comments');
      markers = parsed.flatMap(c => {
        const at = Date.parse(c.created_at);
        if (!Number.isFinite(at) || !Number.isSafeInteger(c.id)) return [];
        const team = ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association) && typeof c.body === 'string';
        return [{ id: c.id, at, owner: c.author_association === 'OWNER',
          decision: team ? DECISION.exec(c.body)?.[0].trim() : undefined,
          mockup: team && /^(?:#{1,6}\s+|\*\*)?Mockups(?:\*\*)?\s*(?:\r?\n|$)/.test(c.body) }];
      });
      // Nothing of a comment is kept but its marker.
      parsed = [];
    }
    const page = { body: parsed, etag: headers.get('etag'), next: next ?? undefined, markers };
    if (!fields.length && keep) this.pages.set(key, page);
    return page;
  }

  private async graph(repo: Repo, fields: string[], active: () => boolean) {
    return (await this.request(repo, 'graphql', fields, active)).body.data;
  }

  async snapshot(repo: Repo, active = () => true) {
    const base = `repos/${repo.owner}/${repo.name}`;
    const runs = (await this.request(repo, `${base}/actions/runs?per_page=8`, [], active)).body.workflow_runs;
    const issues = [];
    let page = '1';
    do {
      const result = await this.request(repo, `${base}/issues?state=open&per_page=100&page=${page}`, [], active);
      issues.push(...result.body.filter(r => !r.pull_request));
      if (result.next && Number(result.next) <= Number(page)) throw Error('Invalid pagination');
      page = result.next ?? '';
    } while (page);
    const prs = [];
    let cursor: string | undefined;
    let defaultBranch = '';
    do {
      const data = await this.graph(repo, dashboardPrFields(repo.owner, repo.name, cursor), active);
      const connection = dashboardPrPage(data);
      defaultBranch ||= dashboardDefaultBranch(data);
      prs.push(...connection.nodes);
      const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : undefined;
      if (connection.pageInfo.hasNextPage && (!next || next === cursor)) throw Error('Invalid pagination');
      cursor = next ?? undefined;
    } while (cursor);
    const parsedRuns = restRuns(runs);
    const parsedPrs = graphPrs(prs);
    // The merge workflow starts after the checks, so a passed `merge:auto` PR can merge with nothing pending.
    const ready = parsedPrs.flatMap((pr, i) => (isManual(pr.labels) && mergeStatus(pr).state === 'ready') || (isAuto(pr.labels) && pr.checks === 'pass')
      ? [{ id: prs[i].id as string, head: pr.head }] : []);
    const pending = dashboardPending(runs, prs);
    const issueBodies = new Map<number, string>(issues.map(r => [r.number, r.body ?? '']));
    const issueLinks = new Map<number, IssueLinks>(issues.map(r => [r.number, {
      blocked: Number.isFinite(r.issue_dependencies_summary?.blocked_by) ? r.issue_dependencies_summary.blocked_by > 0 : undefined,
      parts: Number.isFinite(r.sub_issues_summary?.total) ? r.sub_issues_summary.total > r.sub_issues_summary.completed : undefined,
      counts: [r.issue_dependencies_summary?.blocked_by, r.issue_dependencies_summary?.total_blocked_by,
        r.sub_issues_summary?.total, r.sub_issues_summary?.completed].join() }]));
    return { defaultBranch, runs: parsedRuns, prs: parsedPrs, issueBodies, issueLinks, ...ready.length && { ready },
      ...parseOpenIssues(issues.map(r => JSON.stringify(r)).join('\n')), pending };
  }

  /** What was finished last. The list is by update, and nothing is closed later than its last update. */
  async finished(repo: Repo, active: () => boolean) {
    const own = `${repo.owner}/${repo.name}`;
    const { body } = await this.request(repo, `repos/${own}/issues?state=closed&sort=updated&direction=desc&per_page=50`, [], active);
    return finishedTasks(body, own);
  }

  /** The issues that block this one, or its sub-issues. */
  async linked(repo: Repo, number: number, kind: 'dependencies/blocked_by' | 'sub_issues'): Promise<LinkedIssue[]> {
    const found: LinkedIssue[] = [];
    let page = '1';
    do {
      const { body, next } = await this.request(repo,
        `repos/${repo.owner}/${repo.name}/issues/${number}/${kind}?per_page=100&page=${page}`, [], () => true);
      if (!Array.isArray(body)) throw Error('Invalid linked issues');
      for (const row of body) {
        const name = /\/repos\/([^/]+\/[^/]+)$/.exec(row?.repository_url)?.[1];
        if (!name || !Number.isSafeInteger(row.number) || !['open', 'closed'].includes(row.state)) throw Error('Invalid linked issues');
        found.push({ repo: name, number: row.number, open: row.state === 'open' });
      }
      if (next && Number(next) <= Number(page)) throw Error('Invalid pagination');
      page = next ?? '';
    } while (page);
    return found;
  }

  /** Whether an issue or pull request of any repository on this host is open. */
  async isOpen(repo: Repo, name: string, number: number): Promise<boolean> {
    const { body } = await this.request(repo, `repos/${name}/issues/${number}`, [], () => true);
    if (!['open', 'closed'].includes(body?.state)) throw Error('GitHub issue unavailable');
    return body.state === 'open';
  }

  /** How an issue ended. It is `merged` only by a pull request into the default branch: `pr`, or one that closed it. */
  async outcome(repo: Repo, number: number, base: string, pr?: number): Promise<Outcome> {
    if (pr !== undefined) {
      const known = await this.pull(repo, pr);
      if (known.commit && known.base === base) return 'merged';
    }
    const query = `query { repository(owner: ${JSON.stringify(repo.owner)}, name: ${JSON.stringify(repo.name)}) { issue(number: ${number}) { state closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { nodes { merged baseRefName repository { nameWithOwner } } } } } }`;
    const issue = (await this.graph(repo, ['-f', `query=${query}`], () => true))?.repository?.issue;
    if (!['OPEN', 'CLOSED'].includes(issue?.state)) throw Error('GitHub issue unavailable');
    if (issue.state === 'OPEN') return 'open';
    const own = `${repo.owner}/${repo.name}`.toLowerCase();
    return issue.closedByPullRequestsReferences.nodes.some(node => node.merged && node.baseRefName === base
      && node.repository.nameWithOwner.toLowerCase() === own) ? 'merged' : 'closed';
  }

  /** Squash merges leave the original head outside the history of the default branch. */
  async landed(repo: Repo, branch: string, head: string, base: string, active: () => boolean): Promise<number | undefined> {
    const own = `${repo.owner}/${repo.name}`.toLowerCase();
    const query = new URLSearchParams({ state: 'closed', head: repo.owner + ':' + branch, base, per_page: '5' });
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/pulls?${query}`, [], active);
    const match = body.find(pr => pr?.state === 'closed' && Number.isFinite(Date.parse(pr.merged_at))
      && pr.head?.ref === branch && pr.head.sha === head && pr.head.repo?.full_name?.toLowerCase() === own
      && pr.base?.ref === base && pr.base.repo?.full_name?.toLowerCase() === own && Number.isSafeInteger(pr.number));
    return match?.number;
  }

  /** A file's text at a ref, read again only when it changed. */
  async file(repo: Repo, path: string, ref: string, active = () => true, runner = this.runner): Promise<string> {
    const endpoint = `repos/${repo.owner}/${repo.name}/contents/${path}?ref=${ref}`;
    const { body } = await this.request(repo, endpoint, [], active, runner);
    if (typeof body.content !== 'string') throw Error('GitHub file unavailable');
    return Buffer.from(body.content, 'base64').toString('utf8');
  }

  /** The account `gh` is signed in to on this host, read again every hour as it can be switched. */
  async viewer(repo: Repo): Promise<string> {
    const known = this.viewers.get(repo.host);
    if (known && this.now() - known.at < VIEWER) return known.login;
    const { body } = await this.request(repo, 'user', [], () => true);
    if (typeof body.login !== 'string' || !body.login) throw Error('GitHub account unavailable');
    this.viewers.set(repo.host, { login: body.login, at: this.now() });
    return body.login;
  }

  /** One pull request as it is now. `commit` is the commit its merge made, `closedAt` when it was merged or closed. */
  async pull(repo: Repo, number: number) {
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/pulls/${number}`, [], () => true);
    if (typeof body.head?.sha !== 'string' || typeof body.base?.ref !== 'string') throw Error('GitHub pull request unavailable');
    return { open: body.state === 'open', head: body.head.sha as string, base: body.base.ref as string,
      fork: body.head.repo?.full_name !== body.base.repo?.full_name,
      labels: ((body.labels ?? []) as { name: string }[]).map(label => label.name),
      commit: body.merged && typeof body.merge_commit_sha === 'string' ? body.merge_commit_sha as string : undefined,
      ...Number.isFinite(Date.parse(body.closed_at)) && { closedAt: Date.parse(body.closed_at) } };
  }

  /** Merges the base into a pull request's branch on GitHub, unless it moved on from `head`. */
  async updateBranch(repo: Repo, number: number, head: string) {
    await this.request(repo, `repos/${repo.owner}/${repo.name}/pulls/${number}/update-branch`,
      ['-X', 'PUT', '-f', `expected_head_sha=${head}`], () => true);
  }

  /** A commit's workflow runs: how many there are, how many have not finished, and the newest runs that did not pass. */
  async headRuns(repo: Repo, head: string) {
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/actions/runs?head_sha=${head}&per_page=50`,
      [], () => true);
    const runs: { id: number; workflow_id: number; event: string; status: string; conclusion: string | null;
      name?: string; html_url?: string }[] = body.workflow_runs;
    // A newer run of the same workflow replaces one it cancelled.
    const newest = new Map<string, typeof runs[number]>();
    for (const run of runs) {
      const key = `${run.workflow_id} ${run.event}`;
      if (run.id > (newest.get(key)?.id ?? 0)) newest.set(key, run);
    }
    const failures = [...newest.values()].filter(run => run.status === 'completed' && !PASSED.includes(run.conclusion!))
      .map(run => ({ id: run.id, workflow: run.name ?? '', url: run.html_url ?? '', conclusion: run.conclusion ?? '' }));
    return { total: runs.length, unfinished: runs.filter(run => run.status !== 'completed').length,
      failed: failures.length, failures };
  }

  /** A merge outside the dashboard sends no event. Read only the state and tip of the PRs that can merge any moment. */
  async readyChanged(repo: Repo, ready: { id: string; head?: string }[], active: () => boolean) {
    const query = 'query($ids:[ID!]!) { nodes(ids:$ids) { id ... on PullRequest { state headRefOid } } }';
    const { nodes } = await this.graph(repo, ['-f', 'query=' + query, ...ready.flatMap(({ id }) => ['-f', 'ids[]=' + id])], active);
    if (!Array.isArray(nodes) || nodes.length !== ready.length || nodes.some((node, i) =>
      node?.id !== ready[i].id || !['OPEN', 'CLOSED', 'MERGED'].includes(node.state) || typeof node.headRefOid !== 'string')) {
      throw Error('Invalid pull request states');
    }
    return nodes.some((node, i) => node.state !== 'OPEN' || node.headRefOid !== ready[i].head);
  }

  async checks(repo: Repo, ids: string[], active = () => true) {
    const data = await this.graph(repo, dashboardCheckFields(ids), active);
    return dashboardChecksPending(data, ids);
  }

  /** Reads the markers of an issue's comments, with the same quota and conditional requests as other REST reads. */
  async readComments(repo: Repo, number: number, active = () => true) {
    let page = '1';
    do {
      const result = await this.request(repo, `repos/${repo.owner}/${repo.name}/issues/${number}/comments?per_page=100&page=${page}`, [], active);
      if (!Array.isArray(result.body)) throw Error('Invalid comments');
      if (result.next && Number(result.next) <= Number(page)) throw Error('Invalid pagination');
      page = result.next ?? '';
    } while (page);
  }

  /** The latest Mockups comment as it is now, and the dashboard's decisions on the issue by their mark. */
  async latestMockups(repo: Repo, number: number) {
    await this.readComments(repo, number);
    const found = this.mockup(repo, number);
    if (!found) return;
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/issues/comments/${found.id}`, [], () => true);
    if (typeof body?.body !== 'string') throw Error('GitHub comment unavailable');
    return { id: found.id, url: found.url, decisions: found.decisions, body: body.body as string };
  }

  /** Posts a comment and returns its address. */
  async comment(repo: Repo, number: number, text: string): Promise<string> {
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/issues/${number}/comments`,
      ['-X', 'POST', '-f', `body=${text}`], () => true);
    if (typeof body?.html_url !== 'string') throw Error('GitHub did not confirm the comment');
    return body.html_url;
  }

  /** A file's content at a commit as base64. Nothing of it is kept. */
  private async content(repo: Repo, path: string, ref: string): Promise<string | undefined> {
    const base = `repos/${repo.owner}/${repo.name}`;
    const file = (await this.request(repo, `${base}/contents/${encoded(path)}?ref=${ref}`, [], () => true, undefined, false)).body;
    // The first request leaves out the content of a file over 1 MB.
    const content = file?.content || typeof file?.sha !== 'string' ? file?.content
      : (await this.request(repo, `${base}/git/blobs/${file.sha}`, [], () => true, undefined, false)).body.content;
    return typeof content === 'string' ? content.replace(/\s/g, '') : undefined;
  }

  /** A PNG file's content as base64. */
  async image(repo: Repo, path: string, ref: string): Promise<string> {
    const data = await this.content(repo, path, ref);
    if (!data?.startsWith(PNG)) throw Error('GitHub image unavailable');
    return data;
  }

  /** A file's text at a commit; nothing when there is no such file. */
  async text(repo: Repo, path: string, ref: string): Promise<string | undefined> {
    try {
      const data = await this.content(repo, path, ref);
      return data === undefined ? undefined : Buffer.from(data, 'base64').toString('utf8');
    } catch (error) {
      if (error instanceof RequestFailed && error.status === 404) return;
      throw error;
    }
  }

  /** A pull request's own diff: its files at one head, each with the lines that take a comment. */
  async pullDiff(repo: Repo, number: number): Promise<PullDiff> {
    const base = `repos/${repo.owner}/${repo.name}`;
    const read = async (endpoint: string) => (await this.request(repo, endpoint, [], () => true, undefined, false)).body;
    /** Files from `start` on. Large patches can exceed what one answer may hold, so such a page is read in smaller ones. */
    const page = async (start: number, size: number): Promise<any[]> => {
      try {
        const rows = await read(`${base}/pulls/${number}/files?per_page=${size}&page=${start / size + 1}`);
        if (!Array.isArray(rows)) throw Error('GitHub files unavailable');
        return rows;
      } catch (error) {
        if (!(error instanceof Truncated) || size === 1) throw error;
        const rows: any[] = [];
        for (let at = start; at < start + size; at += size / 10) {
          const part = await page(at, size / 10);
          rows.push(...part);
          if (part.length < size / 10) break;
        }
        return rows;
      }
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const pull = await read(`${base}/pulls/${number}`);
      const head = pull?.head?.sha, tip = pull?.base?.sha;
      if (typeof head !== 'string' || typeof tip !== 'string' || !Number.isSafeInteger(pull.changed_files)) throw Error('GitHub pull request unavailable');
      const rows: any[] = [];
      for (let start = 0; start < Math.min(pull.changed_files, LISTED); start += 100) {
        const part = await page(start, 100);
        rows.push(...part);
        if (part.length < 100) break;
      }
      if (rows.some(row => typeof row?.filename !== 'string' || typeof row.contents_url !== 'string')) throw Error('GitHub files unavailable');
      // A push in between: the files belong to another head than the one just read.
      if (rows.some(row => new URL(row.contents_url).searchParams.get('ref') !== head)) continue;
      const mergeBase = (await read(`${base}/compare/${tip}...${head}?per_page=1&page=2`))?.merge_base_commit?.sha;
      if (typeof mergeBase !== 'string') throw Error('GitHub merge base unavailable');
      return { title: String(pull.title ?? ''), url: String(pull.html_url ?? ''), open: pull.state === 'open', branch: String(pull.head.ref ?? ''),
        base: String(pull.base.ref ?? ''), author: String(pull.user?.login ?? ''), commits: Number(pull.commits) || 0, head, mergeBase,
        additions: Number(pull.additions) || 0, deletions: Number(pull.deletions) || 0, changed: pull.changed_files,
        files: rows.map(row => ({ path: row.filename, ...typeof row.previous_filename === 'string' && { from: row.previous_filename },
          status: String(row.status), sha: String(row.sha), additions: Number(row.additions) || 0, deletions: Number(row.deletions) || 0,
          ...typeof row.patch === 'string' && { patch: row.patch } })) };
    }
    throw Error('GitHub pull request keeps changing');
  }

  /** The submitted reviews of a pull request, oldest first. */
  async reviews(repo: Repo, number: number): Promise<{ id: number; url: string; body: string }[]> {
    const found: { id: number; url: string; body: string }[] = [];
    let page = '1';
    do {
      const { body, next } = await this.request(repo, `repos/${repo.owner}/${repo.name}/pulls/${number}/reviews?per_page=100&page=${page}`,
        [], () => true, undefined, false);
      if (!Array.isArray(body)) throw Error('Invalid reviews');
      for (const row of body) if (Number.isSafeInteger(row?.id)) found.push({ id: row.id, url: String(row.html_url ?? ''), body: String(row.body ?? '') });
      if (next && Number(next) <= Number(page)) throw Error('Invalid pagination');
      page = next ?? '';
    } while (page);
    return found;
  }

  /** Posts one Comment review. It goes to `gh` on stdin: a command line is limited, and other programs can read it. */
  async postReview(repo: Repo, number: number, review: { head: string; body: string; comments: ReviewComment[] }) {
    const { body } = await this.request(repo, `repos/${repo.owner}/${repo.name}/pulls/${number}/reviews`, ['-X', 'POST', '--input', '-'],
      () => true, undefined, false, JSON.stringify({ commit_id: review.head, event: 'COMMENT', body: review.body, comments: review.comments }));
    if (!Number.isSafeInteger(body?.id)) throw Error('GitHub did not confirm the review');
    return { id: body.id as number, url: String(body.html_url ?? '') };
  }

  mockup(repo: Repo, number: number) {
    const prefix = `${slug(repo)}:repos/${repo.owner}/${repo.name}/issues/${number}/comments?per_page=100&page=`;
    const markers: CommentMarker[] = [];
    let page = '1';
    while (page) {
      const cached = this.pages.get(prefix + page);
      if (!cached) return;
      markers.push(...cached.markers ?? []);
      if (cached.next && Number(cached.next) <= Number(page)) return;
      page = cached.next ?? '';
    }
    const latest = markers.filter(marker => marker.mockup).sort((a, b) => b.at - a.at || b.id - a.id)[0];
    if (!latest) return;
    const decisions = new Map(markers.flatMap(({ id, decision }) =>
      decision ? [[decision, `https://${repo.host}/${repo.owner}/${repo.name}/issues/${number}#issuecomment-${id}`] as const] : []));
    return { id: latest.id, decisions, at: latest.at, url: `https://${repo.host}/${repo.owner}/${repo.name}/issues/${number}#issuecomment-${latest.id}`,
      answered: markers.some(marker => marker.owner && (marker.at > latest.at || marker.at === latest.at && marker.id > latest.id)) };
  }

  async mergedIssues(repo: Repo, number: number, active = () => true) {
    const query = `query { repository(owner: ${JSON.stringify(repo.owner)}, name: ${JSON.stringify(repo.name)}) { pullRequest(number: ${number}) { mergedAt isCrossRepository headRefName closingIssuesReferences(first:100) { nodes { url } } } } }`;
    const data = await this.graph(repo, ['-f', `query=${query}`], active);
    const pr = data?.repository?.pullRequest;
    if (!pr?.mergedAt) return [];
    const at = Date.parse(pr.mergedAt);
    const prefix = `https://${slug(repo)}/issues/`;
    const numbers = (pr.closingIssuesReferences?.nodes ?? []).flatMap((issue: { url: string }) => {
      const url = issue.url.toLowerCase();
      return url.startsWith(prefix) && /^\d+$/.test(url.slice(prefix.length)) ? [Number(url.slice(prefix.length))] : [];
    });
    const branch = !pr.isCrossRepository && /^issue\/(\d+)-/.exec(pr.headRefName);
    if (branch) numbers.push(Number(branch[1]));
    return Number.isFinite(at) ? [...new Set<number>(numbers)].map(number => ({ number, at })) : [];
  }

  pruneModelComments(repo: Repo, open: Set<number>) {
    const prefix = `${slug(repo)}:repos/${repo.owner}/${repo.name}/issues/`;
    for (const key of this.pages.keys()) {
      if (!key.startsWith(prefix)) continue;
      const number = /^([0-9]+)\/comments\?/.exec(key.slice(prefix.length))?.[1];
      if (number && !open.has(Number(number))) this.pages.delete(key);
    }
  }
}

/** Runs a command that reads `input`. */
export const fed = (input: string) => (file: string, args: string[], options: object) => new Promise((done, failed) => {
  const child = execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) =>
    error ? failed(Object.assign(error, { stdout, stderr })) : done({ stdout, stderr }));
  // A command that ends before it read everything closes the pipe, which would end the dashboard.
  child.stdin!.on('error', () => {});
  child.stdin!.end(input);
});

export const liveGitHub = (root: string) => new GitHub((repo, input) =>
  commandRunner(`${root}/${repo.folder}`, input === undefined ? undefined : fed(input)));
