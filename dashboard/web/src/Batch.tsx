import { useState, type ReactNode } from 'react';
import { pickForBatch } from '../../auto';
import { limitDetail, limitWait, startLimits } from '../../startLimits';
import { autoLabel, autoText, autoTitle, startReading, StartUsage } from './Limits';
import { ago, liveAgent } from './sessions';
import { follow } from './follow';
import { hostNames } from './host';
import { Modal } from './Modal';
import { rowPath } from './routes';
import type { BatchIssue, BatchIssueView, BatchPlan, BatchRefusal, Repo, Session, SessionHost, UsageState, WorkIssue } from './state';
import { issueKey } from './work';

export type BatchActions = {
  batchPlan: (folder: string, numbers: number[], host: SessionHost) => Promise<BatchPlan | BatchRefusal>;
  /** With `auto` each issue gets the CLI that Auto picks at its start. */
  startBatch: (folder: string, numbers: number[], host: SessionHost, auto?: true) => Promise<string>;
};

/** What Auto would pick for a batch now, by the server's rule. */
const autoPick = (host: SessionHost, hosts: SessionHost[], usage: UsageState | undefined, now: number) =>
  pickForBatch({ limits: usage?.limits ?? [], hosts, preferred: host, now }, usage?.startLimits ?? startLimits());

/** What the server takes at once. */
const MOST = 50;
const list = (numbers: number[]) => new Intl.ListFormat('en').format(numbers.map(number => `#${number}`));
const plural = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;

/** Why an issue comes after others. */
function why(after: BatchIssue['after']) {
  return after.map(({ number, why: reason, files = [] }) => {
    if (reason === 'part') return `#${number} is its sub-issue`;
    const text = reason === 'link' ? 'depends on it'
      : `both name ${files.slice(0, 2).join(', ')}${files.length > 2 ? ` and ${files.length - 2} more` : ''}`;
    return after.length > 1 ? `#${number}: ${text}` : text;
  }).join(' · ');
}

function Card({ issue, color, status, detail, action }: {
  issue: BatchIssue; color: string; status: ReactNode; detail?: string; action?: ReactNode;
}) {
  return <li className={issue.state === 'waiting' && color === 'muted' ? 'card wait' : 'card'}>
    <div>#{issue.number} · {issue.title}</div>
    <div className="details"><span className={color}>{status}</span>{action}</div>
    {detail && <div className="details muted">{detail}</div>}
  </li>;
}

/** One column per step: every issue in it waits only for issues further left. */
function Lanes<T extends BatchIssue & { lane: number }>({ issues, card }: { issues: T[]; card: (issue: T) => ReactNode }) {
  const steps = [...new Set(issues.map(issue => issue.lane))].sort((a, b) => a - b);
  return <div className="lanes">{steps.map(step => {
    const found = issues.filter(issue => issue.lane === step).sort((a, b) => a.number - b.number);
    return <section key={step} className="lane">
      <h3>{['Starts first', 'Then'][step] ?? 'After that'} · {found.length}</h3>
      <ul>{found.map(card)}</ul>
    </section>;
  })}</div>;
}

const hasPr = (repo: Repo, issue: WorkIssue) => repo.prs?.some(pr => pr.closes.includes(issue.url)
  || (!pr.fork && pr.branch.startsWith(`issue/${issue.number}-`))) ?? false;

/** What a batch would do, before anything starts. */
export function PlanView({ plan, repo, sessions, host: chosen, auto = false, hosts = [chosen], usage, now = Date.now(), busy, onStart, onAdd, onClose }: {
  usage?: UsageState; now?: number; auto?: boolean; hosts?: SessionHost[];
  plan: BatchPlan; repo: Repo; sessions: Session[]; host: SessionHost; busy: boolean; onStart: () => void;
  onAdd: (numbers: number[]) => void; onClose: () => void;
}) {
  const { warnings = [], add = [] } = plan;
  const open = new Map(repo.issues?.map(issue => [issue.number, issue]));
  const begun = new Set(plan.issues.map(({ number }) => number).filter(number => liveAgent(sessions, repo.folder, number)
    || (open.has(number) && hasPr(repo, open.get(number)!))));
  const free = plan.issues.filter(issue => issue.lane === 0 && !begun.has(issue.number)).map(issue => issue.number).sort((a, b) => a - b);
  const pick = auto ? autoPick(chosen, hosts, usage, now) : undefined;
  // Like the server, Auto waits for the first reading of every CLI.
  const host = (pick && hosts.find(id => startReading(usage, id, now).reading)) ?? pick?.host ?? chosen;
  const { hold, reading } = startReading(usage, host, now);
  const wait = hold ? { status: limitWait(hold), detail: limitDetail(hold) }
    : reading ? { status: `Reading ${hostNames[host]} limits` } : undefined;
  const starts = wait ? [] : free.slice(0, plan.free);
  return <>
    <p className="note">An issue starts once the pull requests it waits for have merged. {pick ? `Auto picks the agent at each start, now ${hostNames[pick.host]}: ${autoText(pick, now)}. Agents` : `${hostNames[host]} agents`} run in the background and use tokens.
      {plan.atOnce !== undefined && ` At most ${plan.atOnce} at once, as set in settings.json.`}</p>
    {warnings.length > 0 && <p className="note asking">{warnings.join('. ')}. The batch does not wait for {warnings.length > 1 ? 'them' : 'it'}.</p>}
    <Lanes issues={plan.issues} card={issue => {
      const props = begun.has(issue.number) ? { color: 'muted', status: 'already in work' }
        : issue.lane > 0 ? { color: 'muted', status: `waits for ${list(issue.after.map(item => item.number))}`, detail: why(issue.after) }
          : wait ? { color: 'muted', ...wait }
            : starts.includes(issue.number) ? { color: 'running', status: 'starts now' } : { color: 'muted', status: 'waits for a free place' };
      return <Card key={issue.number} issue={issue} {...props} />;
    }} />
    <div className="actions end">
      <button type="button" autoFocus disabled={busy} onClick={onClose}>Cancel</button>
      {add.length > 0 && <button type="button" disabled={busy} onClick={() => onAdd(add)}>Add {list(add)}</button>}
      <button type="button" className="primary" disabled={busy} onClick={onStart}>
        {starts.length ? `Start ${plural(starts.length, 'agent')} now` : 'Start batch'}</button>
    </div>
  </>;
}

/** Picking issues, the dialogs of a batch and its buttons. */
export function useBatch({ repo, sessions, host, auto = false, hosts, usage, now, actions, picking, onPick, onNote, onFailure }: {
  usage?: UsageState; now?: number; auto?: boolean; hosts?: SessionHost[];
  repo: Repo; sessions: Session[]; host: SessionHost; actions: BatchActions; picking: boolean; onPick: (picking: boolean) => void;
  onNote: (note: string) => void; onFailure: (failure: string) => void;
}) {
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<BatchPlan | BatchRefusal>();
  const { batch } = repo;
  const running = Boolean(batch && !batch.stopped && !batch.finished);
  // An issue that closed meanwhile is no longer picked.
  const picked = [...chosen].filter(number => repo.issues?.some(issue => issue.number === number)).sort((a, b) => a - b);

  async function send(text: string, request: () => Promise<string>) {
    setBusy(true);
    onNote(text);
    onFailure('');
    try { onNote(await request()); }
    catch (problem) { onNote(''); onFailure((problem as Error).message); }
    finally { setBusy(false); }
  }
  const order = (numbers: number[]) => send(`Ordering ${plural(numbers.length, 'issue')}…`, async () => {
    setAnswer(await actions.batchPlan(repo.folder, numbers, host));
    return '';
  });
  const start = (numbers: number[]) => send('Starting the batch…', async () => {
    setAnswer(undefined);
    const message = await actions.startBatch(repo.folder, numbers, host, ...auto ? [true as const] : []);
    setChosen(new Set());
    onPick(false);
    return message;
  });

  const toggle = (number: number) => setChosen(current => {
    const next = new Set(current);
    if (!next.delete(number)) next.add(number);
    return next;
  });
  const control = picking ? <button type="button" className="small" onClick={() => { setChosen(new Set()); onPick(false); }}>Cancel</button>
    : <button type="button" className="small" disabled={running || busy || !repo.issues?.length} onClick={() => onPick(true)}
      title={running ? 'A batch is running here. Stop it to start another one' : 'Pick issues that run together or one after another'}>Start batch</button>;
  const bar = picking && <div className="bar pickbar">
    <strong>{plural(picked.length, 'issue')} picked</strong>
    <span className="muted">{picked.length > MOST ? `A batch takes at most ${MOST}.` : 'Issues already in work can be picked too; they are not started again.'}</span>
    <span className="grow" />
    <button type="button" onClick={() => setChosen(new Set(repo.issues?.map(issue => issue.number)))}>Pick all</button>
    <button type="button" className="primary" disabled={busy || running || !picked.length || picked.length > MOST} onClick={() => void order(picked)}>Start batch…</button>
  </div>;

  const close = () => setAnswer(undefined);
  function add(numbers: number[]) {
    const next = [...new Set([...picked, ...numbers])];
    setChosen(new Set(next));
    close();
    void order(next);
  }
  const dialog = answer && ('issues' in answer
    ? <Modal className="plan" label={`Start a batch of ${plural(answer.issues.length, 'issue')} in ${repo.folder}?`} onCancel={close}>
      <PlanView plan={answer} repo={repo} sessions={sessions} host={host} auto={auto} hosts={hosts} usage={usage} now={now} busy={busy} onClose={close} onAdd={add}
        onStart={() => void start(answer.issues.map(issue => issue.number))} />
    </Modal>
    : <Modal narrow label="This batch can't start" onCancel={close}>
      <p>{answer.message}.</p>
      <div className="actions end"><button type="button" autoFocus onClick={close}>Back</button></div>
    </Modal>);
  return { control, bar, dialog, toggle, picked, busy, order, start };
}

const colors = { waiting: 'muted', running: 'running', asks: 'asking', done: 'passing' } as const;

/** The last batch of a repo: its lanes while it runs, else one line that opens to show them. */
export function BatchSection({ repo, sessions, usage, hosts = [], now, busy, hash, onGo, onStop, onStart }: {
  usage?: UsageState; hosts?: SessionHost[];
  repo: Repo; sessions: Session[]; now: number; busy: boolean; hash: string; onGo: (path: string) => void;
  onStop: () => void; onStart: (issue: WorkIssue, host: SessionHost) => void;
}) {
  const { batch, batchError } = repo;
  if (batchError) return <section className="section"><div className="section-head"><h2>Batch</h2></div><p className="empty failing">{batchError}</p></section>;
  if (!batch) return null;
  const over = Boolean(batch.stopped || batch.finished);
  const pick = batch.auto ? autoPick(batch.host, hosts, usage, now) : undefined;
  const host = pick?.host ?? batch.host;

  function card(issue: BatchIssueView) {
    if (issue.deferred) return <Card key={issue.number} issue={issue} color="muted" status="Deferred for this batch" />;
    if (issue.hold) return <Card key={issue.number} issue={issue} color="muted" status={limitWait(issue.hold)}
      detail={`${hostNames[issue.holder ?? batch!.host]} ${limitDetail(issue.hold)}`} />;
    const { number, state, status, pr, after } = issue;
    const [text, ...more] = issue.reason.split('. ');
    const left = after.filter(item => batch!.issues.find(other => other.number === item.number)?.state !== 'merged');
    const open = repo.issues?.find(item => item.number === number);
    const agent = state !== 'merged' && liveAgent(sessions, repo.folder, number);
    const prLink = pr !== undefined && <a href={`https://${repo.host}/${repo.owner}/${repo.name}/pull/${pr}`} target="_blank" rel="noreferrer">PR #{pr}</a>;
    const mark = state === 'failed' ? '✗ ' : status === 'done' ? '✓ ' : status === 'running' ? '● ' : '';
    const row = rowPath(issueKey(repo.folder, number)) + hash;
    const action = agent ? <a className="button small" href={row} onClick={event => follow(event, row, onGo)}>Open agent</a>
      : open && (issue.ask?.kind === 'failed' || issue.ask?.kind === 'stopped') ? <>
        <StartUsage host={host} usage={usage} now={now} />
        <button type="button" className="small" disabled={busy}
          onClick={() => onStart(open, host)} title={`Start a background ${hostNames[host]} agent on #${number}. This uses tokens.${autoTitle(pick, now)}`}>Start{autoLabel(pick)}…</button></>
        : status !== 'done' && prLink;
    return <Card key={number} issue={issue} color={state === 'failed' ? 'failing' : colors[status]} action={action}
      status={<>{mark}{text}{status === 'done' && prLink && <> · {prLink}</>}</>}
      detail={status === 'waiting' ? why(left) : more.join('. ')} />;
  }

  const lanes = <Lanes issues={batch.issues} card={card} />;
  const merged = `${batch.issues.filter(issue => issue.state === 'merged').length} of ${batch.issues.length} merged`;
  if (!over) {
    return <section className="section" aria-label="Batch">
      <div className="section-head"><h2>Batch · {merged} · started {ago(batch.at, now)}</h2>
        <div className="section-actions"><button type="button" className="small" disabled={busy} onClick={onStop}>Stop batch</button></div></div>
      {lanes}
    </section>;
  }
  const idle = batch.issues.filter(issue => !issue.deferred && (issue.state === 'waiting' || issue.state === 'failed')).map(issue => issue.number);
  return <section className="section" aria-label="Batch"><details className="past">
    <summary>{batch.finished ? <>{batch.issues.every(issue => issue.state === 'merged') && <span className="passing">✓ </span>}Batch finished · {merged} · {ago(batch.finished, now)}</>
      : <>Batch stopped · {merged}{idle.length > 0 && ` · ${list(idle)} did not start`}</>}</summary>
    {lanes}
  </details></section>;
}

/** Asks in which repo to pick issues. */
export function BatchRepos({ repos, onPick, onClose }: { repos: Repo[]; onPick: (folder: string) => void; onClose: () => void }) {
  const found = repos.filter(repo => repo.issues?.length);
  return <Modal narrow label="Start a batch in which repo?" onCancel={onClose}>
    {found.length ? <ul className="files">{found.map(({ folder, issues, batch }) => {
      const running = Boolean(batch && !batch.stopped && !batch.finished);
      return <li key={folder}><div className="line"><span className="path">{folder}</span>
        <span className="muted">{running ? 'a batch is running' : plural(issues!.length, 'open issue')}</span>
        <button type="button" className="small" disabled={running} onClick={() => onPick(folder)}>Pick issues</button></div></li>;
    })}</ul> : <p className="note muted">No repo has open issues.</p>}
    <div className="actions end"><button type="button" autoFocus onClick={onClose}>Cancel</button></div>
  </Modal>;
}
