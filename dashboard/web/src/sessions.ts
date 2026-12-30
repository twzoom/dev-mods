import { hostNames } from './host';
import type { AgentWork, Session, SessionGroup } from './state';

const waiting: Record<string, string> = {
  permission_prompt: 'Waiting for permission', elicitation_dialog: 'Asking a question',
};
const colors: Record<SessionGroup, string> = {
  'needs-input': 'asking', review: 'muted', working: 'running', completed: 'muted',
};
export const sessionColor = (session: Session) => colors[session.group];

export function stateName(session: Session) {
  const phases = { 'plan-review': 'Plan review', 'code-review': 'Code review', mockups: 'Mockup review',
    'fixing-ci': 'Fixing CI', 'fixing-conflict': 'Resolving conflict', blocked: 'Waiting for you', stalled: 'Stalled',
    'pr-open': 'PR open', 'pr-closed': 'PR closed', done: 'Done', idle: 'Idle', unknown: 'Activity unknown' };
  if (session.phase === 'pr-closed' && session.closedPr) return `PR #${session.closedPr.number} ${session.closedPr.merged ? 'merged' : 'closed'}`;
  if (session.blank) return 'Ready';
  if (session.phase) return phases[session.phase];
  if (session.group === 'needs-input') return waiting[session.notification ?? ''] ?? 'Waiting for you';
  if (session.group === 'completed') return session.last === 'moved to a terminal' ? 'Moved to terminal' : 'Session ended';
  return session.group === 'review' ? 'Idle' : 'Working';
}

export function duration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86400)} d`;
}

/** Its kind in the list of what an agent launched. A plugin's name in front of it says nothing here. */
export const shortName = ({ kind, type }: Pick<AgentWork, 'kind' | 'type'>) => kind === 'command' ? 'command'
  : type && type !== 'general-purpose' ? type.slice(type.lastIndexOf(':') + 1) : kind === 'subagent' ? 'subagent' : 'background task';
/** The same in a sentence. */
const nameIn = (item: Pick<AgentWork, 'kind' | 'type'>) => {
  const name = shortName(item);
  return name === 'command' ? 'a background command' : ['subagent', 'background task', 'monitor'].includes(name) ? `a ${name}` : name;
};
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);
const ended = { finished: 'finished', failed: 'failed', stopped: 'stopped', unknown: 'ended', running: 'ended' };

/** What an agent waits for after its turn, or that it waits for nothing. */
export function waitText(session: Session, now: number): string | undefined {
  const { waits, group, phase } = session;
  if (!waits || group === 'completed') return;
  const { state, on, more, since, scheduled } = waits;
  if (state === 'running') {
    if (!on) return 'Something it started still runs';
    return `Waiting on ${nameIn(on)}${more ? ` and ${more} more` : ''}${since === undefined ? '' : `, ${duration(now - since)}`}`;
  }
  // Its request matters more than what became of its work.
  if (phase === 'blocked') return;
  if (state === 'waking') return `${sentence(on ? nameIn(on) : 'its work')} ${ended[on?.state ?? 'unknown']}, its next turn should start`;
  if (state === 'stalled') {
    // Without a time nobody saw it end.
    const how = on?.endedAt === undefined ? 'is gone' : `${ended[on.state]} ${ago(on.endedAt, now)}`;
    return `${sentence(on ? nameIn(on) : 'its work')} ${how}, but no turn followed`;
  }
  // It waits for the owner, which its status says.
  if (group === 'needs-input' && phase !== 'idle') return;
  if (state === 'unknown') return "Can't tell whether it waits on anything";
  return scheduled ? 'Waiting on a scheduled wake-up' : `Not waiting on anything${since === undefined ? '' : ` for ${duration(now - since)}`}`;
}

/** What of its work an agent would lose, for a question to the owner. */
function lost({ work = [] }: Session) {
  const running = work.filter(item => item.state === 'running').map(nameIn);
  const counted = [...new Set(running)].map(name => { const count = running.filter(item => item === name).length; return count > 1 ? `${name} (${count})` : name; });
  return counted.length ? new Intl.ListFormat('en').format(counted) : undefined;
}
export function endsText(session: Session) {
  const name = hostNames[session.host], what = lost(session);
  return what ? `${name} still runs ${what}. Going on now ends that work.`
    : `${name} still has background work or is about to go on by itself. Going on now can end that work.`;
}
export function stopText(session: Session) {
  const what = lost(session);
  return what ? ` It ${session.host === 'claude' ? 'also ends' : 'can also end'} what it still runs: ${what}.` : '';
}

/** The session that already works on an issue. A Codex session from elsewhere never reports its end. */
export const liveAgent = (sessions: Session[], folder: string, number: number) => sessions.find(session =>
  session.repo === folder && session.issue === number && !session.limited && session.state !== 'ended');

export function ago(at: number, now: number) {
  return `${duration(now - at)} ago`;
}
