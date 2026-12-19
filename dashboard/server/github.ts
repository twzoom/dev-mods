import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { graphPrs, restRuns, parseOpenIssues, githubApiArgv, dashboardPrFields, dashboardCheckFields,
  dashboardPrPage, dashboardDefaultBranch, dashboardPending, dashboardChecksPending, validateRestRuns, validateRestIssues } from '../../plugins/gh-status/hooks/gh.ts';
import type { Runner } from '../../plugins/gh-status/hooks/gh.ts';
import type { Repo } from './repos.ts';
import type { Quota } from '../types.ts';

type Page = { body: any; etag?: string; next?: string };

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

export class GitHub {
  private pages = new Map<string, Page>();
  private quotas = new Map<string, Map<string, Quota>>();
  private pauses = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private readonly runner: (repo: Repo) => Runner;
  private readonly now: () => number;
  constructor(runner: (repo: Repo) => Runner, now = Date.now) { this.runner = runner; this.now = now; }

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
    if (until) throw Error(`GitHub limit reached, resumes at ${new Date(until).toLocaleTimeString()}`);
  }

  private async request(repo: Repo, endpoint: string, fields: string[], active: () => boolean, runner = this.runner): Promise<Page> {
    // Serialize calls sharing a host so each request sees the last quota headers.
    const previous = this.queues.get(repo.host) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => {
      if (!active()) throw Error('Refresh cancelled');
      return this.fetchPage(repo, endpoint, fields, runner);
    });
    this.queues.set(repo.host, current);
    try { return await current; }
    finally { if (this.queues.get(repo.host) === current) this.queues.delete(repo.host); }
  }

  private async fetchPage(repo: Repo, endpoint: string, fields: string[], runner: (repo: Repo) => Runner): Promise<Page> {
    this.assertAvailable(repo.host);
    const key = `${slug(repo)}:${endpoint}`;
    const previous = fields.length ? undefined : this.pages.get(key);
    const args = githubApiArgv(repo.host, endpoint, fields, previous?.etag);
    const result = await runner(repo)(args);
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
    if (result.isStdoutTruncated) throw Error('GitHub response truncated');
    const link = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
    const next = link ? new URL(link).searchParams.get('page') : undefined;
    if (link && (!next || !/^\d+$/.test(next))) throw Error('Invalid pagination');
    if (status === 304 && previous) {
      if (headers.has('link')) previous.next = next ?? undefined;
      return previous;
    }
    if (status < 200 || status >= 300 || result.exitCode) throw Error('GitHub request failed');
    let parsed = JSON.parse(body);
    if (parsed.errors?.length) throw Error('GitHub GraphQL request failed');
    if (endpoint.includes('/actions/runs?')) validateRestRuns(parsed);
    if (endpoint.includes('/issues?')) validateRestIssues(parsed);
    if (endpoint.includes('/comments?')) {
      if (!Array.isArray(parsed)) throw Error('Invalid comments');
      parsed = parsed.filter(c => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association)
        && typeof c.body === 'string' && c.body.startsWith('<!-- py-flow:model:v1 '))
        .map(({ id, body, author_association }) => ({ id, body, author_association }));
    }
    const page = { body: parsed, etag: headers.get('etag'), next: next ?? undefined };
    if (!fields.length) this.pages.set(key, page);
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
    const pending = dashboardPending(runs, prs);
    const issueBodies = new Map<number, string>(issues.map(r => [r.number, r.body ?? '']));
    return { defaultBranch, runs: parsedRuns, prs: parsedPrs, issueBodies,
      ...parseOpenIssues(issues.map(r => JSON.stringify(r)).join('\n')), pending };
  }

  /** A file's text at a ref, read again only when it changed. */
  async file(repo: Repo, path: string, ref: string, active = () => true, runner = this.runner): Promise<string> {
    const endpoint = `repos/${repo.owner}/${repo.name}/contents/${path}?ref=${ref}`;
    const { body } = await this.request(repo, endpoint, [], active, runner);
    if (typeof body.content !== 'string') throw Error('GitHub file unavailable');
    return Buffer.from(body.content, 'base64').toString('utf8');
  }

  async checks(repo: Repo, ids: string[], active = () => true) {
    const data = await this.graph(repo, dashboardCheckFields(ids), active);
    return dashboardChecksPending(data, ids);
  }

  /** Comment pages use the same quota and conditional requests as other REST reads. */
  async modelComments(repo: Repo, number: number, active = () => true) {
    const comments: { id: number; body: string; author_association: string }[] = [];
    let page = '1';
    do {
      const result = await this.request(repo, `repos/${repo.owner}/${repo.name}/issues/${number}/comments?per_page=100&page=${page}`, [], active);
      if (!Array.isArray(result.body)) throw Error('Invalid comments');
      comments.push(...result.body);
      if (result.next && Number(result.next) <= Number(page)) throw Error('Invalid pagination');
      page = result.next ?? '';
    } while (page);
    return comments;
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

export const liveGitHub = (root: string) => new GitHub(repo => commandRunner(`${root}/${repo.folder}`));
