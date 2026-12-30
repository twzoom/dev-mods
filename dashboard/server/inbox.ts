import { failingRun, fixOf, issuePr } from '../ci.ts';
import { conflictFixOf, isConflicting, isResolving, mainConflict } from '../conflict.ts';
import { isManual } from '../queue.ts';
import { affected } from '../batch.ts';
import { nextFor, reviewIssue } from '../review.ts';
import { limitDetail, limitWait } from '../startLimits.ts';
import type { CiFix, ConflictFix, InboxItem, InboxKind, MergePr, RepoSnapshot, Session, ToolsState } from '../types.ts';

type Input = { repos: RepoSnapshot[]; sessions?: Session[]; tools?: ToolsState };

function agents(input: Input, include: (session: Session) => boolean, kind: InboxKind, state: string): InboxItem[] {
  return (input.sessions ?? []).filter(include).map(session => ({
    // Another question of the same agent is announced again.
    id: [kind, session.host, session.id, ...session.asks?.slice(0, 1).map(ask => ask.id) ?? []].join(':'), kind, repo: session.repo, place: session.folder, number: session.issue,
    title: `${session.host === 'codex' ? 'Codex' : 'Claude'} ${state}`, since: session.at, action: { type: 'agents' },
  }));
}

const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

const hostName = { claude: 'Claude', codex: 'Codex' } as const;

/** A failing issue pull request: quiet while an automatic fix is under way, else the owner's. */
function failingPr(folder: string, pr: MergePr, issue: number, fix: CiFix | undefined): InboxItem {
  const what = `${fix?.workflow || pr.failures?.[0] || 'CI'} failed`;
  const fixing = `${what} · ${fix?.host ? hostName[fix.host] : 'an agent'} is fixing it`;
  const quiet = fix && {
    checking: `${what} · checking the runs`, pending: `${what} · a fix starts when the other runs finish`,
    held: `${what} · a fix starts when the agent on #${issue} stops`, starting: fixing, fixing,
  }[fix.stage as string];
  const owner = fix?.stage === 'out' ? `${what} on #${pr.number} · the automatic fixes ran out (${fix.attempts} of ${fix.limit})`
    : fix?.stage === 'used' ? `${what} on #${pr.number} · the automatic fix ended without a new commit`
    : fix?.stage === 'failed' ? `${what} on #${pr.number} · the automatic fix did not start: ${fix.reason}`
    : `${what} on #${pr.number}`;
  return {
    // The id changes when the failure passes to the owner, so that it is announced.
    id: `ci-failing:${folder}#${pr.number}:${pr.head}:${quiet ? 'agent' : 'owner'}`, kind: 'ci-failing', repo: folder,
    number: pr.number, title: quiet || owner, since: Date.parse(pr.updatedAt ?? '') || 0,
    ...quiet ? { fixing: true, action: { type: 'agents' } } : { action: { type: 'link', url: fix?.url || pr.url } },
  };
}

/** A pull request that can't merge: quiet while its agent resolves the conflict or waits for its turn, else the owner's. */
function conflictingPr(repo: RepoSnapshot, pr: MergePr, fix: ConflictFix | undefined): InboxItem {
  const { folder } = repo;
  const conflict = mainConflict(repo, pr);
  const what = `conflicts with ${pr.base}`;
  const quiet = isResolving(fix) && {
    checking: 'its agent starts on it soon', held: fix!.reason ?? `a fix starts when the agent on #${fix!.issue} stops`,
    queued: `PR #${fix!.ahead} merges first, then its agent resolves it`,
  }[fix!.stage as string];
  const owner = fix?.stage === 'out' ? `the automatic fixes ran out (${fix.attempts} of ${fix.limit})`
    : fix?.stage === 'used' ? 'the automatic fix ended without a new commit'
    : fix?.stage === 'failed' ? `the automatic fix did not start: ${fix.reason}`
    : fix?.stage === 'skipped' ? `no agent takes it, as ${fix.reason}` : undefined;
  const item = { kind: 'conflict' as const, repo: folder, number: pr.number, since: conflict?.since ?? (Date.parse(pr.updatedAt ?? '') || 0) };
  // The id changes when the conflict passes to the owner, as for a failing pull request.
  const id = `conflict:${folder}#${pr.number}:${pr.head}`;
  if (isResolving(fix)) {
    return { ...item, id: id + ':agent', fixing: true, action: { type: 'agents' },
      title: `${sentence(what)} · ${quiet || `${fix!.host ? hostName[fix!.host] : 'an agent'} is resolving it`}` };
  }
  const issue = issuePr(repo, pr);
  return { ...item, id: id + ':owner',
    title: [`PR #${pr.number} ${what}${conflict ? ` in ${conflict.files.join(', ')}` : ''}`, owner].filter(Boolean).join(' · '),
    action: conflict ? { type: 'conflict', folder, conflict, issues: issue ? [issue.number] : [] } : { type: 'link', url: pr.url } };
}

/** One producer per kind. A new kind adds its producer here and its label on the screen. */
const producers: ((input: Input) => InboxItem[])[] = [
  // Two branches that conflict only with each other ask nothing of anyone: the one that merges second takes the first one in.
  ({ repos }) => repos.flatMap(repo => (repo.prs ?? []).filter(pr => isConflicting(repo, pr))
    .map(pr => conflictingPr(repo, pr, conflictFixOf(repo, pr)))),
  input => agents(input, session => session.group === 'needs-input' && session.state === 'waiting', 'agent-waiting', 'is waiting for your answer'),
  // Its ID is the end of the turn, so another request of the same agent is announced again.
  ({ sessions }) => (sessions ?? []).filter(session => session.phase === 'blocked').map(({ host, id, repo, folder, issue, at }) => ({
    id: `agent-blocked:${host}:${id}:${at}`, kind: 'agent-blocked' as const, repo, place: folder, number: issue,
    title: `${hostName[host]} needs you to go on`, since: at, action: { type: 'agents' as const },
  })),
  input => agents(input, session => session.resume === true, 'agent-resume', 'needs you to resume it'),
  // Its ID is the end of the turn, as the time of the stall can become known better.
  // It names no work, as an Inbox item can go into a notification.
  ({ sessions }) => (sessions ?? []).filter(session => session.phase === 'stalled').map(({ host, id, repo, folder, issue, waits, at }) => ({
    id: `agent-stalled:${host}:${id}:${at}`, kind: 'agent-stalled' as const, repo, place: folder, number: issue,
    title: `${hostName[host]} stalled: what it waited on is over`, since: waits?.since ?? at, action: { type: 'agents' as const },
  })),
  ({ sessions }) => (sessions ?? []).flatMap(session => {
    const { cache, host, id } = session;
    // An agent whose process ended is not waiting for anyone. Its row says so beside Continue.
    if (!cache || session.group === 'completed') return [];
    const name = hostName[host];
    const context = cache.context === undefined ? '' : ` · ${Math.round(cache.context / 1000)}k tokens of context`;
    const time = new Date(cache.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return [{
      id: `agent-cache:${host}:${id}:${session.idleSince}`, kind: 'agent-cache' as const, repo: session.repo, place: session.folder,
      number: session.issue, title: cache.expired ? `${name}'s cache has expired${context}` : `${name}'s cache expires at ${time}`,
      since: cache.expired ? cache.expiresAt : cache.warnedAt,
      action: { type: 'agents' as const },
    }];
  }),
  input => [...new Map((input.sessions ?? []).flatMap(session => {
    if (session.phase !== 'mockups' || !session.mockupsUrl) return [];
    const item: InboxItem = { id: `mockups:${session.mockupsUrl}`, kind: 'mockups', repo: session.repo, number: session.issue,
      title: 'Mockups to approve', since: session.at, action: { type: 'link', url: session.mockupsUrl } };
    return [[item.id, item] as const];
  })).values()],
  ({ repos }) => repos.flatMap(repo => (repo.prs ?? [])
    .filter(pr => pr.merge.state === 'ready' && isManual(pr.labels))
    .map(pr => ({
      id: `pr-ready:${repo.folder}#${pr.number}`, kind: 'pr-ready' as const, repo: repo.folder, number: pr.number,
      title: pr.title, since: Date.parse(pr.updatedAt ?? '') || 0,
      action: { type: 'merge' as const, folder: repo.folder, number: pr.number, head: pr.head ?? '' },
    }))),
  ({ repos }) => repos.flatMap(({ folder, prs, mergeRun, mergeStopped: stopped }) =>
    stopped && !mergeRun && prs?.some(pr => pr.number === stopped.pr && pr.head === stopped.head) ? [{
      id: `merge-stopped:${folder}#${stopped.pr}:${stopped.at}`, kind: 'merge-stopped' as const, repo: folder, number: stopped.pr,
      title: `Merge ready stopped: ${stopped.error}`, since: stopped.at, action: { type: 'repo' as const, folder },
    }] : []),
  ({ repos }) => repos.flatMap(repo => {
    const run = failingRun(repo);
    return run ? [{
      id: `ci-failing:${repo.folder}:${run.id}`, kind: 'ci-failing' as const, repo: repo.folder,
      title: `${run.workflow} failed on ${run.branch}`, since: Date.parse(run.updatedAt || run.createdAt) || 0,
      action: { type: 'link' as const, url: run.url },
    }] : [];
  }),
  ({ repos }) => repos.flatMap(repo => (repo.prs ?? []).flatMap(pr => {
    const issue = pr.checks === 'fail' ? issuePr(repo, pr) : undefined;
    return issue ? [failingPr(repo.folder, pr, issue.number, fixOf(repo, pr))] : [];
  })),
  // One notice for all free issues waiting on this tool, including across duplicate checkouts.
  ({ repos }) => [...new Map(repos.flatMap(({ folder, batch }) => {
    if (!batch || batch.stopped || batch.finished) return [];
    const waiting = batch.issues.filter(issue => issue.hold);
    const hold = waiting[0]?.hold;
    if (!hold) return [];
    const numbers = new Intl.ListFormat('en').format(waiting.map(issue => `#${issue.number}`));
    return [{ id: `batch-limit:${batch.id}`, kind: 'batch-limit' as const, repo: folder, since: Math.max(batch.at, hold.readAt),
      title: `${hostName[waiting[0].holder ?? batch.host]} ${limitDetail(hold)} · ${limitWait(hold)} for ${numbers}`, action: { type: 'repo' as const, folder } }];
  }).map(item => [item.id, item] as const)).values()],
  // An issue that another item already asks for is named here only when others in the batch wait for it.
  ({ repos }) => [...new Map(repos.flatMap(({ folder, batch, batchError }) => {
    const item = { kind: 'batch' as const, repo: folder, action: { type: 'repo' as const, folder } };
    if (batchError) return [{ ...item, id: `batch-file:${folder}`, title: batchError, since: 0 }];
    return (batch?.issues ?? []).flatMap(({ number, reason, ask, pr }) => {
      if (!ask) return [];
      const held = affected(batch!.issues, number).slice(1).map(item => `#${item}`);
      if (ask.elsewhere && !held.length) return [];
      const others = held.length ? `${new Intl.ListFormat('en').format(held)} ${held.length > 1 ? 'wait' : 'waits'} for it` : '';
      return [{ ...item, id: `batch:${batch!.id}#${number}:${ask.kind}:${pr ?? '-'}`, number, since: ask.since,
        title: [sentence(reason), others].filter(Boolean).join(' · ') }];
    });
  }).map(item => [item.id, item] as const)).values()],
  // While the agent is in a turn, the review waits for it and not for the owner.
  ({ repos, sessions = [] }) => repos.flatMap(repo => (repo.reviews ?? []).flatMap(({ pr, waiting }) => {
    const issue = waiting && reviewIssue(repo, pr, sessions);
    return issue === undefined ? [] : [{
      id: `review-sent:${repo.folder}#${pr}:${waiting!.reviews.join('-')}`, kind: 'review-sent' as const, repo: repo.folder, number: pr,
      title: `Your review of PR #${pr} waits for the agent`, since: waiting!.since, action: { type: 'repo' as const, folder: repo.folder },
      ...nextFor(sessions, repo.folder, issue).kind === 'wait' && { fixing: true },
    }];
  })),
  ({ tools }) => {
    const own = tools?.own?.last;
    return [...tools?.rows ?? [], ...own && !own.ok ? [{ id: 'dev-mods', name: 'dev-mods', failure: own }] : []].flatMap(row => row.failure ? [{
      id: `update-failed:${row.id}:${row.failure.at}`, kind: 'update-failed' as const, place: 'Update',
      title: `${row.name} update failed: ${row.failure.error}`, since: row.failure.at, action: { type: 'tools' as const },
    }] : []);
  },
];

/** Everything that needs the owner, newest first. Derived from each scan, so a gone cause drops its item. */
export const inboxItems = (input: Input): InboxItem[] =>
  producers.flatMap(produce => produce(input)).sort((a, b) => b.since - a.since);
