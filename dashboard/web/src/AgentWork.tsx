import { duration, shortName } from './sessions';
import type { AgentWork as Item, Session } from './state';

const states: Record<Item['state'], [string, string]> = {
  running: ['running', 'running'], finished: ['finished', 'muted'], failed: ['failed', 'failing'], stopped: ['stopped', 'asking'], unknown: ['ended', 'muted'],
};

function stateText({ state, startedAt, endedAt }: Item, now: number) {
  const [text] = states[state];
  if (startedAt === undefined || state !== 'running' && endedAt === undefined) return text;
  return state === 'running' ? `${text} ${duration(now - startedAt)}` : `${text} after ${duration(endedAt! - startedAt)}`;
}

/** What an agent launched: the subagents of its current or last turn, and everything that still runs. */
export function AgentWork({ session, label, now }: { session: Session; label: string; now: number }) {
  if (!session.work?.length) return null;
  return <ul className="agent-work" aria-label={label}>{session.work.map(item => <li key={item.id}>
    <span className={states[item.state][1]}>{stateText(item, now)}</span>
    <span className="name">{shortName(item)}</span>
    {item.description && <span className="muted description" title={item.description}>{item.description}</span>}
    {item.quietSince !== undefined && <span className="asking">last active {duration(now - item.quietSince)} ago</span>}
  </li>)}</ul>;
}
