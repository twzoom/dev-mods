import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { graphPrs, restRuns, parseOpenIssues } from '../../plugins/gh-status/hooks/gh.ts';
import type { Runner } from '../../plugins/gh-status/hooks/gh.ts';
import type { Repo } from './repos.ts';

export type Quota = { remaining: number; limit: number; reset: number };
type Page = { body: any; etag?: string; next?: string };
const PR_QUERY = `query($owner:String!, $name:String!, $cursor:String) {
  repository(owner:$owner,name:$name) { pullRequests(first:50,states:OPEN,after:$cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { id number title author { login } isDraft reviewDecision mergeStateStatus mergeable
      isCrossRepository headRefName headRefOid url updatedAt labels(first:100) { nodes { name } }
      closingIssuesReferences(first:100) { nodes { url } }
      commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:100) { nodes {
        ... on CheckRun { name status conclusion } ... on StatusContext { context state }
      } } } } } }
    }
  } }
}`;
const CHECK_QUERY = `query($ids:[ID!]!) { nodes(ids:$ids) { id
  ... on CheckSuite { status conclusion }
  ... on PullRequest { commits(last:1) { nodes { commit { statusCheckRollup { state } } } } }
} }`;

export const slug = (repo: Repo) => `${repo.host}/${repo.owner}/${repo.name}`.toLowerCase();

function response(text: string) {
  const match = /^HTTP\/\S+\s+(\d+)[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw Error('GitHub response unavailable');
  const headers = new Map<string, string>();
  for (const line of match[2].split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(match[1]), headers, body: match[3] };
}

export class GitHub {
  private pages = new Map<string, Page>();
  private quotas = new Map<string, Map<string, Quota>>();
  private queues = new Map<string, Promise<unknown>>();
  private readonly runner: (repo: Repo) => Runner;
  private readonly now: () => number;
  constructor(runner: (repo: Repo) => Runner, now = Date.now) { this.runner = runner; this.now = now; }

  budgets() {
    return Object.fromEntries([...this.quotas].map(([host, resources]) => [host, Object.fromEntries(resources)]));
  }

  fraction(host: string) {
    return Math.min(1, ...[...(this.quotas.get(host)?.values() ?? [])]
      .filter(q => q.reset > this.now()).map(q => q.remaining / q.limit));
  }

  private async request(repo: Repo, endpoint: string, fields: string[] = []): Promise<Page> {
    // Serialize calls sharing a host so each request sees the last quota headers.
    const previous = this.queues.get(repo.host) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => this.fetchPage(repo, endpoint, fields));
    this.queues.set(repo.host, current);
    try { return await current; }
    finally { if (this.queues.get(repo.host) === current) this.queues.delete(repo.host); }
  }

  private async fetchPage(repo: Repo, endpoint: string, fields: string[]): Promise<Page> {
    if (this.fraction(repo.host) === 0) throw Error('GitHub budget exhausted');
    const key = `${slug(repo)}:${endpoint}`;
    const previous = fields.length ? undefined : this.pages.get(key);
    const args = ['gh', 'api', '--hostname', repo.host, '--include', endpoint, ...fields];
    if (previous?.etag) args.push('-H', `If-None-Match: ${previous.etag}`);
    const result = await this.runner(repo)(args);
    const { status, headers, body } = response(result.stdout);
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const limit = Number(headers.get('x-ratelimit-limit'));
    const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
    if (headers.has('x-ratelimit-remaining') && Number.isFinite(remaining) && remaining >= 0 && limit > 0 && reset > 0) {
      const resources = this.quotas.get(repo.host) ?? new Map<string, Quota>();
      resources.set(headers.get('x-ratelimit-resource') ?? 'core', { remaining, limit, reset });
      this.quotas.set(repo.host, resources);
    }
    if (result.isStdoutTruncated) throw Error('GitHub response truncated');
    if (status === 304 && previous) return previous;
    if (status < 200 || status >= 300 || result.exitCode) throw Error('GitHub request failed');
    const parsed = JSON.parse(body);
    if (parsed.errors?.length) throw Error('GitHub GraphQL request failed');
    if (endpoint.includes('/actions/runs?') && (!Array.isArray(parsed.workflow_runs) ||
        parsed.workflow_runs.some((r: any) => !Number.isInteger(r.id)))) throw Error('Invalid runs');
    if (endpoint.includes('/issues?') && (!Array.isArray(parsed) ||
        parsed.some((r: any) => !Number.isInteger(r.number)))) throw Error('Invalid issues');
    const link = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
    const next = link ? new URL(link).searchParams.get('page') : undefined;
    if (link && (!next || !/^\d+$/.test(next))) throw Error('Invalid pagination');
    const page = { body: parsed, etag: headers.get('etag'), next: next ?? undefined };
    if (!fields.length) this.pages.set(key, page);
    return page;
  }

  private async graph(repo: Repo, query: string, fields: string[]) {
    return (await this.request(repo, 'graphql', ['-f', `query=${query}`, ...fields])).body.data;
  }

  async snapshot(repo: Repo) {
    const base = `repos/${repo.owner}/${repo.name}`;
    const runs = (await this.request(repo, `${base}/actions/runs?per_page=8`)).body.workflow_runs;
    const issues = [];
    let page = '1';
    do {
      const result = await this.request(repo, `${base}/issues?state=open&per_page=100&page=${page}`);
      issues.push(...result.body.filter(r => !r.pull_request));
      if (result.next && Number(result.next) <= Number(page)) throw Error('Invalid pagination');
      page = result.next ?? '';
    } while (page);
    const prs = [];
    let cursor: string | undefined;
    do {
      const data = await this.graph(repo, PR_QUERY, ['-f', `owner=${repo.owner}`, '-f', `name=${repo.name}`,
        ...(cursor ? ['-f', `cursor=${cursor}`] : [])]);
      const connection = data?.repository?.pullRequests;
      if (!Array.isArray(connection?.nodes) || connection.nodes.some((r: any) => !Number.isInteger(r.number))) throw Error('Invalid PRs');
      prs.push(...connection.nodes);
      const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : undefined;
      if (connection.pageInfo.hasNextPage && (!next || next === cursor)) throw Error('Invalid pagination');
      cursor = next;
    } while (cursor);
    const parsedRuns = restRuns(runs);
    const parsedPrs = graphPrs(prs);
    const pending = [
      ...runs.filter((_: any, i: number) => parsedRuns[i].state === 'pending').map((r: any) => r.check_suite_node_id),
      ...prs.filter((_: any, i: number) => parsedPrs[i].checks === 'pending').map((r: any) => r.id),
    ].filter((id: unknown): id is string => typeof id === 'string');
    return { runs: parsedRuns, prs: parsedPrs, ...parseOpenIssues(issues.map(r => JSON.stringify(r)).join('\n')), pending };
  }

  async checks(repo: Repo, ids: string[]) {
    const data = await this.graph(repo, CHECK_QUERY, ids.flatMap(id => ['-F', `ids[]=${id}`]));
    if (!Array.isArray(data?.nodes) || data.nodes.length !== ids.length || data.nodes.some((node: any) => !node))
      throw Error('Invalid checks');
    return data.nodes.some((node: any) => node.status ? node.status !== 'COMPLETED'
      : ['PENDING', 'EXPECTED'].includes(node.commits?.nodes[0]?.commit.statusCheckRollup?.state));
  }
}

export const liveGitHub = (root: string) => new GitHub(repo => commandRunner(`${root}/${repo.folder}`));
