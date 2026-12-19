import { useEffect, useState, type ReactNode } from 'react';
import { ago, DEFAULTS, mergeFirst, mergeQuestion, runTiming, sortedRows, tierText } from '../../../plugins/gh-status/hooks/gh';
import { Confirm } from './Confirm';
import { Header, type Status } from './Header';
import { ciSymbols } from './Repos';
import { SetupPane } from './Setup';
import type { MergeResult, Repo, WorkIssue } from './state';

export type RepoActions = {
  merge: (folder: string, number: number, head: string) => Promise<MergeResult>;
  search: (folder: string, query: string) => Promise<WorkIssue[]>;
};

type Pr = NonNullable<Repo['prs']>[number];
const runClass = { pass: 'passing', pending: 'running', fail: 'failing' } as const;
const mergeText = { ready: ['passing', '✓ ready to merge'], waiting: ['running', '● waiting'], blocked: ['failing', '✗ blocked'] } as const;
const checkMark = { pass: ['passing', '✓'], pending: ['running', '●'], fail: ['failing', '✗'], none: ['muted', '–'] } as const;

function Section({ title, count, recent, onSort, empty, children }: {
  title: string; count: number; recent?: boolean; onSort?: () => void; empty: string; children: ReactNode;
}) {
  return <section className="section">
    <div className="section-head">
      <h2>{title} · {count}</h2>
      {onSort && <button type="button" className="small" onClick={onSort}>Sort: {recent ? 'Most recent' : 'Lowest number'}</button>}
    </div>
    {count ? <ul className="rows">{children}</ul> : <p className="empty">{empty}</p>}
  </section>;
}

const Link = ({ url }: { url: string }) => <a href={url} target="_blank" rel="noreferrer">Link</a>;

function IssueRow({ issue }: { issue: WorkIssue }) {
  return <li>
    <div><Link url={issue.url} /><span className="secondary">[{tierText(issue)}]</span><span>#{issue.number} · {issue.title}</span></div>
    <div className="details">
      {mergeFirst(issue.labels).map(label => <span key={label} className="muted">{label}</span>)}
      {issue.milestone && <span className="muted">⚑ {issue.milestone}</span>}
      {issue.notes.length > 0 && <span className="secondary">{issue.notes.join(' · ')}</span>}
    </div>
  </li>;
}

export function RepoDetail({ repo, status, actions, pane = false, onPane = () => {} }: {
  repo: Repo; status: Status; actions: RepoActions; pane?: boolean; onPane?: (open: boolean) => void;
}) {
  const [recent, setRecent] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  // A new object on every submit, so the same words search again.
  const [searched, setSearched] = useState<{ query: string }>();
  const [found, setFound] = useState<{ query: string; issues: WorkIssue[] }>();
  const [searchFailure, setSearchFailure] = useState('');
  const [merging, setMerging] = useState<number>();
  const [asking, setAsking] = useState<{ pr: Pr; question: string; answer: string }>();
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');
  const sort = (section: string) => () => setRecent(current => ({ ...current, [section]: !current[section] }));
  const sorted = <T extends { number: number; updatedAt?: string }>(rows: T[], section: string) =>
    sortedRows(rows, recent[section]);

  const counts = [repo.ahead && `↑${repo.ahead}`, repo.behind && `↓${repo.behind}`, repo.dirty && `~${repo.dirty}`];
  const totals = [`${repo.owner}/${repo.name}`, [repo.branch, ...counts].filter(Boolean).join(' '),
    repo.fetchedAt && `GitHub data ${ago(new Date(repo.fetchedAt).toISOString(), status.now)} ago`].filter(Boolean).join(' · ');
  const error = [status.error, repo.stale && 'GitHub refresh failed; showing the last data', failure, searchFailure].filter(Boolean).join(' · ');

  const runs = repo.runs ?? [];
  const prs = repo.prs ?? [];
  const inWork = (repo.issues ?? []).filter(issue => issue.inWork);
  const listed = found ? found.issues : (repo.issues ?? []).filter(issue => !issue.inWork);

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
      <button type="button" aria-pressed={pane} onClick={() => onPane(!pane)}>
        Setup{repo.setup?.differences ? ` · ${repo.setup.differences} differ` : ''}
      </button>
    </Header>
    <div className={pane ? 'split' : undefined}><div>
    {repo.fetchedAt === undefined ? <p className="empty">Waiting for GitHub…</p> : <>
      <Section title="CI" count={runs.length} empty="no runs">{runs.map(run => <li key={run.id}>
        <div><span className={runClass[run.state]}>{ciSymbols[runClass[run.state]]}</span>
          <a href={run.url} target="_blank" rel="noreferrer">{run.workflow}</a><span className="muted">{run.branch}</span></div>
        <div className="details muted">{runTiming(run, status.now)}</div>
      </li>)}</Section>
      <Section title="Pull requests" count={prs.length} empty="none open" recent={recent.prs} onSort={sort('prs')}>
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
        {sorted(inWork, 'work').map(issue => <IssueRow key={issue.number} issue={issue} />)}
      </Section>
      <form className="issue-search" onSubmit={event => { event.preventDefault(); search(); }}>
        <input value={query} maxLength={256} aria-label="Search all open issues" placeholder="Search all open issues"
          onChange={event => setQuery(event.target.value)} />
        <button type="submit">Search</button>
        <button type="button" onClick={() => { setQuery(''); clear(); }}>Clear</button>
      </form>
      <Section title={found ? `Issues matching "${found.query}"` : 'Issues'} count={listed.length}
        empty={found ? 'no matches' : 'none waiting'} recent={recent.issues} onSort={sort('issues')}>
        {sorted(listed, 'issues').map(issue => <IssueRow key={issue.number} issue={issue} />)}
      </Section>
    </>}
    </div>{pane && <SetupPane repo={repo} onClose={() => onPane(false)} />}</div>
    {asking && <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
      setAsking(undefined);
      if (confirmed) void merge(asking.pr);
    }} />}
  </>;
}
