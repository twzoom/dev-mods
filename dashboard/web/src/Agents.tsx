import type { Session, SessionGroup } from './state';

const groups: { id: SessionGroup; title: string }[] = [
  { id: 'needs-input', title: 'Needs input' }, { id: 'review', title: 'Ready for review' },
  { id: 'working', title: 'Working' }, { id: 'completed', title: 'Completed' },
];
const waiting: Record<string, string> = {
  permission_prompt: 'Waiting for permission', elicitation_dialog: 'Asking a question',
};
const colors: Record<SessionGroup, string> = {
  'needs-input': 'asking', review: 'passing', working: 'running', completed: 'muted',
};

function stateName(session: Session) {
  if (session.group === 'needs-input') return waiting[session.notification ?? ''] ?? 'Waiting for you';
  return { review: 'Ready for review', working: 'Working', completed: 'Completed' }[session.group];
}

export function ago(at: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function Row({ session, now }: { session: Session; now: number }) {
  const tool = session.host === 'codex' ? 'Codex' : 'Claude';
  const where = session.repo ?? session.folder ?? 'Unknown folder';
  const details = [
    session.repo ? session.branch : 'not a discovered repository',
    session.worktree && `worktree ${session.worktree}`,
    `${session.last} · ${ago(session.at, now)}`,
  ].filter(Boolean).join(' · ');
  return <li>
    <div>
      <span className={`tool ${session.host}`}>{tool}</span>
      <strong>{session.issue ? `${where} · #${session.issue}` : where}</strong>
      <span className={`details ${colors[session.group]}`}>{stateName(session)}</span>
    </div>
    <div className="details muted">{details}</div>
    {session.limited && <div className="details muted">Codex reports only start and stop, so it never shows as waiting.</div>}
  </li>;
}

export function Agents({ sessions, now }: { sessions: Session[]; now: number }) {
  if (sessions.length === 0) {
    return <p className="empty">No agent sessions yet. Sessions appear once the agent-events plugin is installed (just update) and a Claude Code or Codex session starts.</p>;
  }
  return <>{groups.map(group => {
    const rows = sessions.filter(session => session.group === group.id);
    return rows.length > 0 && <section key={group.id} className="section" aria-label={group.title}>
      <div className="section-head"><h2>{`${group.title} · ${rows.length}`}</h2></div>
      <ul className="rows">{rows.map(session => <Row key={`${session.host}:${session.id}`} session={session} now={now} />)}</ul>
    </section>;
  })}</>;
}
