import type { Session, SessionGroup } from './state';

const waiting: Record<string, string> = {
  permission_prompt: 'Waiting for permission', elicitation_dialog: 'Asking a question',
};
const colors: Record<SessionGroup, string> = {
  'needs-input': 'asking', review: 'muted', working: 'running', completed: 'muted',
};
export const sessionColor = (session: Session) => colors[session.group];

export function stateName(session: Session) {
  const phases = { 'plan-review': 'Plan review', 'code-review': 'Code review', mockups: 'Mockup review',
    'fixing-ci': 'Fixing CI', stalled: 'Stalled',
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
