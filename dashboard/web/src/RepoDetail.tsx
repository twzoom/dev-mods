import { useEffect, useState, type ReactNode } from 'react';
import { ago, DEFAULTS, mergeFirst, mergeQuestion, runTiming, sortedRows, tierText } from '../../../plugins/gh-status/hooks/gh';
import { ActivitySection, BranchUpdates, useMergeReady, type ReadyActions } from './Branches';
import { ChangesSection, type ChangeActions } from './Changes';
import { liveAgent, stateName, sessionColor } from './Agents';
import { BatchSection, useBatch, type BatchActions } from './Batch';
import { CleanupDialog, type CleanupActions } from './Cleanup';
import { Confirm } from './Confirm';
import { Header, type Status } from './Header';
import { ciSymbols } from './Repos';
import { SetupPane } from './Setup';
import { useStart, workWarning } from './Start';
import { follow } from './follow';
import { hostNames, saveHost, savedHost } from './host';
import type { MergeResult, Repo, Session, SessionHost, StartAction, StartRequest, StartResult, WorkIssue } from './state';

export type RepoActions = ChangeActions & CleanupActions & ReadyActions & BatchActions & {
  merge: (folder: string, number: number, head: string) => Promise<MergeResult>;
  search: (folder: string, query: string) => Promise<WorkIssue[]>;
  start: (request: StartRequest) => Promise<StartResult>;
};

type Pr = NonNullable<Repo['prs']>[number];
const runClass = { pass: 'passing', pending: 'running', fail: 'failing' } as const;
const mergeText = { ready: ['passing', '✓ ready to merge'], waiting: ['running', '● waiting'], blocked: ['failing', '✗ blocked'] } as const;
const checkMark = { pass: ['passing', '✓'], pending: ['running', '●'], fail: ['failing', '✗'], none: ['muted', '–'] } as const;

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

const Link = ({ url }: { url: string }) => <a href={url} target="_blank" rel="noreferrer">Link</a>;

/** The checkbox of a row while issues are picked for a batch. */
type Pick = { checked: boolean; onToggle: () => void };
type Starts = { host: SessionHost; busy: boolean; agentsLink: (session: Session) => ReactNode; onStart: (issue: WorkIssue, action: StartAction) => void };

function IssueRow({ issue, agent, pick, host, busy, agentsLink, onStart }: { issue: WorkIssue; agent?: Session; pick?: Pick } & Starts) {
  const button = (action: StartAction, label: string, what: string) =>
    <button type="button" className="small" disabled={busy} onClick={() => onStart(issue, action)}
      title={`${what} #${issue.number} with a background ${hostNames[host]} agent. This uses tokens.`}>{label}</button>;
  return <li>
    <div>{pick && <input type="checkbox" checked={pick.checked} onChange={pick.onToggle} aria-label={`Pick #${issue.number}`} />}
      {agent ? agentsLink(agent) : !pick && <>
      {issue.inWork ? button('resume', 'Resume', 'Resume') : button('work', 'Work', 'Start work on')}</>}
      <Link url={issue.url} /><span className="secondary">[{tierText(issue)}]</span><span>#{issue.number} · {issue.title}</span></div>
    <div className="details">
      {mergeFirst(issue.labels).map(label => <span key={label} className="muted">{label}</span>)}
      {issue.milestone && <span className="muted">⚑ {issue.milestone}</span>}
      {issue.notes.length > 0 && <span className="secondary">{issue.notes.join(' · ')}</span>}
    </div>
  </li>;
}

export function RepoDetail({ repo, status, actions, pane = false, onPane = () => {}, picking = false, onPick = () => {}, sessions = [], hosts = ['claude'], hash = '', onGo = () => {} }: {
  repo: Repo; status: Status; actions: RepoActions; pane?: boolean; onPane?: (open: boolean) => void;
  picking?: boolean; onPick?: (picking: boolean) => void;
  sessions?: Session[]; hosts?: SessionHost[]; hash?: string; onGo?: (path: string) => void;
}) {
  const [preferred, setPreferred] = useState(savedHost);
  const host = hosts.includes(preferred) ? preferred : hosts[0] ?? 'claude';
  const [recent, setRecent] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  // A new object on every submit, so the same words search again.
  const [searched, setSearched] = useState<{ query: string }>();
  const [found, setFound] = useState<{ query: string; issues: WorkIssue[] }>();
  const [searchFailure, setSearchFailure] = useState('');
  const [merging, setMerging] = useState<number>();
  const [asking, setAsking] = useState<{ pr: Pr; question: string; answer: string }>();
  const [note, setNote] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [failure, setFailure] = useState('');
  const launch = useStart(actions.start, setNote, setFailure);
  const ready = useMergeReady(repo, actions, setNote, setFailure);
  const batch = useBatch({ repo, sessions, host, actions, picking, onPick, onNote: setNote, onFailure: setFailure });
  const sort = (section: string) => () => setRecent(current => ({ ...current, [section]: !current[section] }));
  const sorted = <T extends { number: number; updatedAt?: string }>(rows: T[], section: string) =>
    sortedRows(rows, recent[section]);

  const counts = [repo.ahead && `↑${repo.ahead}`, repo.behind && `↓${repo.behind}`, repo.dirty && `~${repo.dirty}`];
  const totals = [`${repo.owner}/${repo.name}`, [repo.branch, ...counts].filter(Boolean).join(' '),
    repo.fetchedAt && `GitHub data ${ago(new Date(repo.fetchedAt).toISOString(), status.now)} ago`].filter(Boolean).join(' · ');
  const error = [status.error, repo.flightError, repo.stale && 'GitHub refresh failed; showing the last data', failure, searchFailure].filter(Boolean).join(' · ');

  const runs = repo.runs ?? [];
  const prs = repo.prs ?? [];
  const isInWork = (issue: WorkIssue) => issue.inWork || !!liveAgent(sessions, repo.folder, issue.number);
  const inWork = (repo.issues ?? []).filter(isInWork);
  const listed = found ? found.issues : (repo.issues ?? []).filter(issue => !isInWork(issue));

  function ask(pr: Pr) {
    const asked = mergeQuestion(pr, DEFAULTS.mergeMethod, DEFAULTS.deleteBranch);
    setFailure('blocked' in asked ? asked.blocked : '');
    if (!('blocked' in asked)) setAsking({ pr, ...asked });
  }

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

  async function merge(pr: Pr) {
    setMerging(pr.number);
    setNote(`Merging #${pr.number}…`);
    setFailure('');
    try {
      const result = await actions.merge(repo.folder, pr.number, pr.head ?? '');
      setNote(result.merged ? result.message : '');
      if (!result.merged) setFailure(result.message);
    } catch (problem) {
      setNote('');
      setFailure((problem as Error).message);
    } finally {
      setMerging(undefined);
    }
  }

  function startAgent(picked: WorkIssue, action: StartAction, agent: SessionHost) {
    const current = repo.issues?.find(item => item.number === picked.number) ?? picked;
    launch.start({ folder: repo.folder, number: picked.number, action, host: agent }, action === 'work' ? workWarning(current, repo) : undefined);
  }

  const issueRow = (issue: WorkIssue) => <IssueRow key={issue.number} issue={issue} host={host} busy={launch.busy}
    pick={picking ? { checked: batch.picked.includes(issue.number), onToggle: () => batch.toggle(issue.number) } : undefined}
    agent={liveAgent(sessions, repo.folder, issue.number)}
    agentsLink={session => <a className={sessionColor(session)} href={'/agents' + hash} onClick={event => follow(event, '/agents' + hash, onGo)}>
      {hostNames[session.host]} {session.phase ? stateName(session) : session.group === 'working' ? 'is working' : session.group === 'review' ? 'idle' : 'needs you'}</a>}
    onStart={(picked, action) => startAgent(picked, action, host)} />;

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

  return <>
    <Header title={repo.folder} totals={totals} note={note} status={{ ...status, error }}>
      {hosts.length > 1 && <fieldset className="switch" aria-label="Agent for Work and Resume">{hosts.map(id => <label key={id}>
        <input type="radio" name="agent" checked={host === id} onChange={() => { setPreferred(id); saveHost(id); }} />{hostNames[id]}</label>)}
      </fieldset>}
      <button type="button" onClick={() => setCleaning(true)}>Clean up…</button>
      <button type="button" aria-pressed={pane} onClick={() => onPane(!pane)}>
        Setup{repo.setup?.differences ? ` · ${repo.setup.differences} differ` : ''}
      </button>
    </Header>
    <div className={pane ? 'split' : undefined}><div>
    <BatchSection repo={repo} sessions={sessions} now={status.now} busy={batch.busy || launch.busy} hash={hash} onGo={onGo} onStop={batch.stop}
      onStart={issue => startAgent(issue, issue.inWork ? 'resume' : 'work', repo.batch!.host)} />
    <ChangesSection repo={repo} actions={actions} onNote={setNote} onFailure={setFailure} />
    {repo.flights && repo.flights.branches.length > 0 && <section className="section">
      <div className="section-head"><h2>Files in flight · {repo.flights.branches.length} branches</h2></div>
      <ul className="rows">
        {repo.flights.conflicts.map(({ branches, files }) => <li key={JSON.stringify(branches)}>
          <div className="failing">Conflict · {branches.join(' and ')} · {files.join(', ')}</div>
        </li>)}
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
    <BranchUpdates repo={repo} />
    {repo.fetchedAt === undefined ? <p className="empty">Waiting for GitHub…</p> : <>
      <Section title="CI" count={runs.length} empty="no runs">{runs.map(run => <li key={run.id}>
        <div><span className={runClass[run.state]}>{ciSymbols[runClass[run.state]]}</span>
          <a href={run.url} target="_blank" rel="noreferrer">{run.workflow}</a><span className="muted">{run.branch}</span></div>
        <div className="details muted">{runTiming(run, status.now)}</div>
      </li>)}</Section>
      <Section title="Pull requests" count={prs.length} empty="none open" recent={recent.prs} onSort={sort('prs')} control={ready.control}>
        {sorted(prs, 'prs').map(pr => {
          const [checkClass, mark] = checkMark[pr.checks];
          const [mergeClass, text] = mergeText[pr.merge.state];
          return <li key={pr.number}>
            <div>{pr.merge.state !== 'blocked' && <button type="button" className="small" disabled={merging !== undefined} onClick={() => ask(pr)}>Merge</button>}
              <Link url={pr.url} /><span className={checkClass}>{mark}</span>
              <span>#{pr.number}{pr.isDraft && ' [draft]'} · {pr.title}{pr.branch === repo.branch && ' ◀'}</span></div>
            {!!pr.failures?.length && <div className="details failing">failing: {pr.failures.join(', ')}</div>}
            <div className="details">
              <span className={mergeClass}>{text}{pr.merge.reasons.length > 0 && `: ${pr.merge.reasons.join(', ')}`}</span>
              {mergeFirst(pr.labels).map(label => <span key={label} className="muted">{label}</span>)}
            </div>
          </li>;
        })}
      </Section>
      <Section title="In work" count={inWork.length} empty="nothing in work" recent={recent.work} onSort={sort('work')}>
        {sorted(inWork, 'work').map(issueRow)}
      </Section>
      <form className="issue-search" onSubmit={event => { event.preventDefault(); search(); }}>
        <input value={query} maxLength={256} aria-label="Search all open issues" placeholder="Search all open issues"
          onChange={event => setQuery(event.target.value)} />
        <button type="submit">Search</button>
        <button type="button" onClick={() => { setQuery(''); clear(); }}>Clear</button>
      </form>
      <Section title={found ? `Issues matching "${found.query}"` : 'Issues'} count={listed.length}
        empty={found ? 'no matches' : 'none waiting'} recent={recent.issues} onSort={sort('issues')} control={batch.control}>
        {sorted(listed, 'issues').map(issueRow)}
      </Section>
      {batch.bar}
    </>}
    <ActivitySection repo={repo} now={status.now} />
    </div>{pane && <SetupPane repo={repo} onClose={() => onPane(false)} />}</div>
    {launch.dialog}
    {ready.dialog}
    {batch.dialog}
    {cleaning && <CleanupDialog folder={repo.folder} actions={actions} onClose={() => setCleaning(false)} />}
    {asking && <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
      setAsking(undefined);
      if (confirmed) void merge(asking.pr);
    }} />}
  </>;
}
