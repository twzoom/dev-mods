import { useState } from 'react';
import { Confirm } from './Confirm';
import { Header, type Status } from './Header';
import { hostNames } from './host';
import { MergeButton, notReady, useMerge, type Merge } from './Merge';
import type { Repo, Session, SessionAction, SessionGroup } from './state';

const groups: { id: SessionGroup; title: string }[] = [
  { id: 'needs-input', title: 'Needs input' }, { id: 'working', title: 'Working' },
  { id: 'review', title: 'Inactive' }, { id: 'completed', title: 'Completed' },
];
const waiting: Record<string, string> = {
  permission_prompt: 'Waiting for permission', elicitation_dialog: 'Asking a question',
};
const colors: Record<SessionGroup, string> = {
  'needs-input': 'asking', review: 'muted', working: 'running', completed: 'muted',
};
export const sessionColor = (session: Session) => colors[session.group];

export function stateName(session: Session) {
  const phases = { 'plan-review': 'Plan review', 'code-review': 'Code review', mockups: 'Mockup review',
    'fixing-ci': 'Fixing CI',
    'pr-open': 'PR open', 'pr-closed': 'PR closed', done: 'Done', idle: 'Idle', unknown: 'Activity unknown' };
  if (session.phase === 'pr-closed' && session.closedPr) return `PR #${session.closedPr.number} ${session.closedPr.merged ? 'merged' : 'closed'}`;
  if (session.phase) return phases[session.phase];
  if (session.group === 'needs-input') return waiting[session.notification ?? ''] ?? 'Waiting for you';
  if (session.group === 'completed') return session.last === 'moved to a terminal' ? 'Moved to terminal' : 'Session ended';
  return session.group === 'review' ? 'Idle' : 'Working';
}

/** The session that already works on an issue. A Codex session from elsewhere never reports its end. */
export const liveAgent = (sessions: Session[], folder: string, number: number) => sessions.find(session =>
  session.repo === folder && session.issue === number && !session.limited && session.state !== 'ended');

export function ago(at: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

export const labels: Record<SessionAction, string> = { terminal: 'Open terminal', stop: 'Stop', transcript: 'Open transcript folder',
  dismiss: 'Dismiss' };
const place = (session: Session) => {
  const where = session.repo ?? session.folder ?? 'Unknown folder';
  return session.issue ? `${where} · #${session.issue}` : where;
};

type Pr = NonNullable<Repo['prs']>[number];

function Row({ session, now, busy, onAct, pr, onMerge }: {
  session: Session; now: number; busy: boolean; onAct: (session: Session, action: SessionAction) => void;
  /** The open pull request of a `pr-open` agent, with what Merge does for it. */
  pr?: Pr; onMerge?: () => void;
}) {
  const joinsThread = session.host === 'codex' && session.actions?.includes('stop');
  const details = [
    session.repo ? session.branch : 'not a discovered repository',
    session.worktree && `worktree ${session.worktree}`,
    !['ended', 'moved to a terminal'].includes(session.last) && session.last,
    ago(session.at, now),
  ].filter(Boolean).join(' · ');
  return <li>
    <div>
      <span className={`tool ${session.host}`}>{hostNames[session.host]}</span>
      <strong>{place(session)}</strong>
      <span className={`details ${sessionColor(session)}`}>{stateName(session)}</span>
    </div>
    <div className="details muted">{details}</div>
    {session.limited && <div className="details muted">Codex reports only start and stop, so it never shows as waiting.</div>}
    {pr && <div className="details muted">PR #{pr.number}{notReady(pr) && ` · can't merge yet: ${notReady(pr)}`}</div>}
    {(!!session.actions?.length || pr) && <div>{pr && <MergeButton pr={pr} busy={busy} onMerge={onMerge!} />}{session.actions?.map(action =>
      <button key={action} type="button" className="small" disabled={busy} onClick={() => onAct(session, action)}
        title={action === 'terminal' && joinsThread ? 'Joins the same Codex session without interrupting its work'
          : action === 'dismiss' ? 'Moves it to Completed. This does not stop Codex, and new activity brings it back' : undefined}>
        {labels[action]}</button>)}</div>}
  </li>;
}

export type Act = (session: Pick<Session, 'host' | 'id'>, action: SessionAction) => Promise<string>;

export function Agents({ sessions, status, act, repos = [], merge = () => Promise.reject(new Error('Merge is unavailable')) }: {
  sessions?: Session[]; status: Status; act: Act; repos?: Repo[]; merge?: Merge;
}) {
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState<Session>();
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');
  const merger = useMerge(repos, merge, setNote, setFailure);

  async function run(session: Session, action: SessionAction) {
    setBusy(true);
    setNote('');
    setFailure('');
    try { setNote(await act(session, action)); }
    catch (problem) { setFailure((problem as Error).message); }
    finally { setBusy(false); }
  }

  return <>
    <Header title="Agents" note={note} status={{ ...status, error: [status.error, failure].filter(Boolean).join(' · ') }} />
    {sessions && <List sessions={sessions} now={status.now} busy={busy || merger.merging} repos={repos} onMerge={merger.ask}
      onAct={(session, action) => action === 'stop' ? setStopping(session) : void run(session, action)} />}
    {merger.dialog}
    {stopping && <Confirm question={`Stop ${hostNames[stopping.host]} on ${place(stopping)}? This interrupts its work.`} answer="Stop"
      onAnswer={confirmed => { setStopping(undefined); if (confirmed) void run(stopping, 'stop'); }} />}
  </>;
}

function List({ sessions, now, busy, onAct, repos, onMerge }: {
  sessions: Session[]; now: number; busy: boolean; onAct: (session: Session, action: SessionAction) => void;
  repos: Repo[]; onMerge: (target: { folder: string; number: number }) => void;
}) {
  if (sessions.length === 0) {
    return <p className="empty">No agent sessions yet. Sessions appear once the agent-events plugin is installed (just update) and a Claude Code or Codex session starts.</p>;
  }
  return <>{groups.map(group => {
    const rows = sessions.filter(session => session.group === group.id);
    return rows.length > 0 && <section key={group.id} className="section" aria-label={group.title}>
      <div className="section-head"><h2>{`${group.title} · ${rows.length}`}</h2></div>
      <ul className="rows">{rows.map(session => {
        const pr = session.phase === 'pr-open' ? repos.find(repo => repo.folder === session.repo)?.prs?.find(item => item.number === session.pr) : undefined;
        return <Row key={`${session.host}:${session.id}`} session={session} now={now} busy={busy} onAct={onAct} pr={pr}
          onMerge={() => onMerge({ folder: session.repo!, number: pr!.number })} />;
      })}</ul>
    </section>;
  })}</>;
}
