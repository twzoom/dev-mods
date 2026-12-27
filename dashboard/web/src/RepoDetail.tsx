import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ago, runTiming, sortedRows } from '../../../plugins/gh-status/hooks/gh';
import { ActivitySection, BranchUpdates, useMergeReady, type ReadyActions } from './Branches';
import { ChangesSection, type ChangeActions } from './Changes';
import { BatchSection, useBatch, type BatchActions } from './Batch';
import { CleanupDialog, type CleanupActions } from './Cleanup';
import { Header, type Status } from './Header';
import { StartLimits } from './Limits';
import { Menu } from './Menu';
import { SetupPane } from './Setup';
import { Standing } from './Standing';
import { ciSymbols } from './summary';
import { FixButtons, InspectConflict, type ConflictAction } from './Start';
import type { InboxItem, Repo, Session, SessionHost, UsageState, WorkIssue } from './state';
import { Toast } from './Toast';
import { AgentChoice, AgentSwitch, useWork, type Act, type WorkActions } from './useWork';
import { hasAgent, workItems, type WorkItem } from './work';
import { markText, reviewLink, WorkRow } from './WorkRow';

export type RepoActions = ChangeActions & CleanupActions & ReadyActions & BatchActions & Omit<WorkActions, 'act'> & {
  search: (folder: string, query: string) => Promise<WorkIssue[]>;
};

const runClass = { pass: 'passing', pending: 'running', fail: 'failing' } as const;
const noAct: Act = () => Promise.reject(new Error('Could not reach that agent'));

function Section({ title, count, recent, onSort, empty, control, children }: {
  title: string; count: number; recent?: boolean; onSort?: () => void; empty: string; control?: ReactNode; children: ReactNode;
}) {
  return <section className="section">
    <div className="section-head">
      <h2>{title} · {count}</h2>
      <div className="section-actions">{control}
        {onSort && <button type="button" className="small" onClick={onSort}>Sort: {recent ? 'Most recent' : 'Lowest number'}</button>}</div>
    </div>
    {count ? <ul className="rows">{children}</ul> : <p className="empty">{empty}</p>}
  </section>;
}

/** One repository: its work by kind, then the state of its checkout and branches. */
export function RepoDetail({ repo, status, actions, act = noAct, pane = false, onPane = () => {}, picking = false, onPick = () => {}, onSession = () => {}, sessions = [], inbox = [], usage, hosts = ['claude'], hash = '', onGo = () => {}, said }: {
  repo: Repo; status: Status; actions: RepoActions; act?: Act; pane?: boolean; onPane?: (open: boolean) => void;
  picking?: boolean; onPick?: (picking: boolean) => void; onSession?: () => void; usage?: UsageState;
  sessions?: Session[]; inbox?: InboxItem[]; hosts?: SessionHost[]; hash?: string; onGo?: (path: string) => void;
  /** What the screen before this one did. */
  said?: string;
}) {
  const work = useWork([repo], hosts, { ...actions, act }, sessions, usage, status.now);
  const { setNote, setFailure } = work;
  const [recent, setRecent] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  // A new object on every submit, so the same words search again.
  const [searched, setSearched] = useState<{ query: string }>();
  const [found, setFound] = useState<{ query: string; issues: WorkIssue[] }>();
  const [searchFailure, setSearchFailure] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const ready = useMergeReady(repo, actions, setNote, setFailure);
  const batch = useBatch({ repo, sessions, host: work.manual, auto: Boolean(work.pick), hosts, usage, now: status.now, actions, picking, onPick, onNote: setNote, onFailure: setFailure });
  const sort = (section: string) => () => setRecent(current => ({ ...current, [section]: !current[section] }));

  const counts = [repo.ahead && `↑${repo.ahead}`, repo.behind && `↓${repo.behind}`, repo.dirty && `~${repo.dirty}`];
  const totals = [`${repo.owner}/${repo.name}`, [repo.branch, ...counts].filter(Boolean).join(' '),
    repo.fetchedAt && `GitHub data ${ago(new Date(repo.fetchedAt).toISOString(), status.now)} ago`].filter(Boolean).join(' · ');
  const error = [status.error, repo.flightError, repo.stale && 'GitHub refresh failed; showing the last data', searchFailure].filter(Boolean).join(' · ');

  const runs = repo.runs ?? [];
  // Failing runs on main have their own section here.
  const items = useMemo(() => workItems({ repos: [repo], sessions: sessions.filter(session => session.repo === repo.folder),
    inbox: inbox.filter(ask => ask.repo === repo.folder) }).filter(item => item.issue || item.prs.length || item.sessions.length), [repo, sessions, inbox]);
  const prs = items.filter(item => item.prs.length > 0);
  /** Their rows are gone, but what the owner wrote is not. */
  const closed = (repo.reviews ?? []).filter(mark => markText(mark) && !repo.prs?.some(pr => pr.number === mark.pr));
  const waiting = items.filter(item => item.issue && !item.prs.length && !item.issue.inWork && !hasAgent(item));
  const inWork = items.filter(item => !item.prs.length && !waiting.includes(item) && (item.issue || item.stage !== 'done'));
  const listed = found ? workItems({ repos: [{ ...repo, issues: found.issues }], sessions: sessions.filter(session => session.repo === repo.folder) })
    .filter(item => item.issue) : waiting;

  const conflictOf = (branches: string[]) => inbox.map(ask => ask.action).find((action): action is ConflictAction =>
    action.type === 'conflict' && action.folder === repo.folder && action.conflict.branches.join('\n') === branches.join('\n'));

  // As in the pane, a search runs again whenever GitHub data refreshes. A failure keeps the last results.
  useEffect(() => {
    if (!searched) return;
    let current = true;
    actions.search(repo.folder, searched.query).then(
      issues => { if (current) { setFound({ query: searched.query, issues }); setSearchFailure(''); } },
      (problem: Error) => { if (current) setSearchFailure(problem.message); },
    );
    return () => { current = false; };
  }, [searched, repo.fetchedAt]);

  const rows = (list: WorkItem[], section: string) => sortedRows(list.map(item => ({ item, number: item.number ?? 0,
    updatedAt: new Date(item.at).toISOString() })), recent[section]).map(({ item }) => <WorkRow key={item.key} item={item} now={status.now} work={work}
    hash={hash} onGo={onGo} pick={picking && item.issue ? { checked: batch.picked.includes(item.issue.number), onToggle: () => batch.toggle(item.issue!.number) } : undefined} />);

  function search() {
    const text = query.trim();
    if (text) setSearched({ query: text });
    else clear();
  }

  function clear() {
    setSearched(undefined);
    setFound(undefined);
    setSearchFailure('');
  }

  const tools = <>
    <button type="button" onClick={onSession}>New session</button>
    <button type="button" onClick={() => setCleaning(true)}>Clean up…</button>
    <button type="button" aria-pressed={pane} onClick={() => onPane(!pane)}>
      Setup{repo.setup?.differences ? ` · ${repo.setup.differences} differ` : ''}
    </button>
  </>;
  return <>
    <Header title={repo.folder} totals={totals} status={{ ...status, error }} back={{ address: '/' + hash, label: 'Back to Home' }}
      phone={<Menu label={`More for ${repo.folder}`} title={repo.folder}>{tools}<AgentChoice work={work} /></Menu>}>
      <AgentSwitch work={work} />
      {tools}
    </Header>
    <StartLimits usage={usage} hosts={hosts} now={status.now} />
    <div className={pane ? 'split' : undefined}><div>
    <Standing repo={repo} sessions={sessions} work={work} usage={usage} now={status.now} />
    <BatchSection repo={repo} sessions={sessions} usage={usage} hosts={hosts} now={status.now} busy={batch.busy || work.busy} hash={hash} onGo={onGo} onStop={() => work.resolveBatch(repo)}
      onStart={(issue, host) => work.start(repo, issue, issue.inWork ? 'resume' : 'work', host)} />
    <ChangesSection repo={repo} actions={actions} onNote={setNote} onFailure={setFailure} />
    {repo.fetchedAt === undefined ? <p className="empty">Waiting for GitHub…</p> : <>
      <Section title="Pull requests" count={prs.length} empty="none open" recent={recent.prs} onSort={sort('prs')} control={ready.control}>
        {rows(prs, 'prs')}
      </Section>
      {closed.length > 0 && <Section title="Drafts for closed pull requests" count={closed.length} empty="">{closed.map(mark => <li key={mark.pr}>
        <div><a href={`https://${repo.host}/${repo.owner}/${repo.name}/pull/${mark.pr}`} target="_blank" rel="noreferrer">PR #{mark.pr}</a>
          <span className={mark.problem ? 'failing' : 'secondary'}>{markText(mark)}</span>{reviewLink(repo.folder, mark.pr, mark, hash, onGo)}</div>
      </li>)}</Section>}
      <Section title="In work" count={inWork.length} empty="nothing in work" recent={recent.work} onSort={sort('work')}>
        {rows(inWork, 'work')}
      </Section>
      <Section title={found ? `Issues matching "${found.query}"` : 'Not started'} count={listed.length}
        empty={found ? 'no matches' : 'none waiting'} recent={recent.issues} onSort={sort('issues')} control={<>
          <form className="issue-search" onSubmit={event => { event.preventDefault(); search(); }}>
            <input type="search" value={query} maxLength={256} aria-label="Search all open issues" placeholder="Search all open issues"
              onChange={event => { setQuery(event.target.value); if (!event.target.value) clear(); }} />
            <button type="submit" className="small">Search</button>
          </form>{batch.control}</>}>
        {rows(listed, 'issues')}
      </Section>
      {batch.bar}
      <Section title="CI" count={runs.length} empty="no runs">{runs.map(run => <li key={run.id}>
        <div><span className={runClass[run.state]}>{ciSymbols[runClass[run.state]]}</span>
          <a href={run.url} target="_blank" rel="noreferrer">{run.workflow}</a><span className="muted">{run.branch}</span>
          <span className="details muted">{runTiming(run, status.now)}</span></div>
      </li>)}</Section>
    </>}
    {repo.flights && repo.flights.branches.length > 0 && <section className="section">
      <div className="section-head"><h2>Files in flight · {repo.flights.branches.length} branches</h2></div>
      <ul className="rows">
        {repo.flights.conflicts.map(conflict => {
          const { branches, files } = conflict;
          const action = conflictOf(branches);
          return <li key={JSON.stringify(branches)}>
            <div><span className={action ? 'failing' : undefined}>{action ? 'Conflict' : 'Same lines'} · {branches.join(' and ')} · {files.join(', ')}</span>
              {!action && <span className="secondary">{branches[0] === repo.defaultBranch ? `It takes ${branches[0]} in before it merges`
                : 'The one that merges second takes the first one in'}</span>}
              {action?.issues.length ? <FixButtons small action={action} fix={work.fix} busy={work.busy} />
                : <InspectConflict repo={repo} conflict={conflict} />}</div>
          </li>;
        })}
        {repo.flights.shared.map(({ path, branches }) => <li key={path}>
          <div><span className="running">Shared</span>{path}<span className="secondary">{branches.join(' · ')}</span></div>
        </li>)}
        {repo.flights.branches.map(({ name, files }) => <li key={name}>
          <details><summary>{name} · {files.length} {files.length === 1 ? 'file' : 'files'}</summary>
            {files.map(file => <div key={file} className="details secondary">{file}</div>)}
          </details>
        </li>)}
      </ul>
    </section>}
    {!!repo.flights?.landed?.length && <section className="section">
      <div className="section-head"><h2>Already merged</h2></div>
      <ul className="rows">{repo.flights.landed.map(({ name, base, pr, local, conflicts }) => <li key={name}>
        <div><a href={`https://${repo.host}/${repo.owner}/${repo.name}/pull/${pr}`} target="_blank" rel="noreferrer">PR #{pr}</a>
          {name} merged into {base}. Git still sees the old branch tip as separate.
          {conflicts.map(c => <span className="secondary" key={JSON.stringify(c.branches)}>
            Trial merge with {c.branches.find(b => b !== name)} conflicts in {c.files.join(', ')}.</span>)}
          {local ? <button type="button" className="small" onClick={() => setCleaning(true)}>Review cleanup…</button>
            : <a href={`https://${repo.host}/${repo.owner}/${repo.name}/branches`} target="_blank" rel="noreferrer">Review branches</a>}
        </div>
      </li>)}</ul>
    </section>}
    <BranchUpdates repo={repo} />
    <ActivitySection repo={repo} now={status.now} />
    </div>{pane && <SetupPane repo={repo} onClose={() => onPane(false)} />}</div>
    <Toast note={work.note || said} failure={work.failure} />
    {work.dialog}
    {ready.dialog}
    {batch.dialog}
    {cleaning && <CleanupDialog folder={repo.folder} actions={actions} onClose={() => setCleaning(false)} />}
  </>;
}
