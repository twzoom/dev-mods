import { useState } from 'react';
import { ago, DEFAULTS, mergeQuestion } from '../../../plugins/gh-status/hooks/gh';
import { Confirm } from './Confirm';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { repoPath } from './routes';
import type { InboxItem, MergeResult, Repo } from './state';

export type Merge = (folder: string, number: number, head: string) => Promise<MergeResult>;
type MergeAction = Extract<InboxItem['action'], { type: 'merge' }>;

const labels: Record<string, [string, string]> = {
  'agent-waiting': ['ASKING', 'asking'], 'agent-resume': ['RESUME', 'asking'], mockups: ['MOCKUPS', 'asking'],
  'pr-ready': ['READY', 'passing'], 'ci-failing': ['FAILING', 'failing'],
  'update-failed': ['FAILED', 'failing'],
};

/** Merging from a list of items: asks first, then reports the result. */
export function useInboxMerge(repos: Repo[], merge: Merge) {
  const [asking, setAsking] = useState<{ action: MergeAction; question: string; answer: string }>();
  const [merging, setMerging] = useState(false);
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');

  function ask(action: MergeAction) {
    const pr = repos.find(repo => repo.folder === action.folder)?.prs?.find(item => item.number === action.number);
    if (!pr) { setFailure(`#${action.number} is no longer open`); return; }
    const asked = mergeQuestion(pr, DEFAULTS.mergeMethod, DEFAULTS.deleteBranch);
    setFailure('blocked' in asked ? asked.blocked : '');
    if (!('blocked' in asked)) setAsking({ action, ...asked });
  }

  async function run({ folder, number, head }: MergeAction) {
    setMerging(true);
    setNote(`Merging #${number}…`);
    setFailure('');
    try {
      const result = await merge(folder, number, head);
      setNote(result.merged ? result.message : '');
      if (!result.merged) setFailure(result.message);
    } catch (problem) {
      setNote('');
      setFailure((problem as Error).message);
    } finally {
      setMerging(false);
    }
  }

  const dialog = asking && <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
    setAsking(undefined);
    if (confirmed) void run(asking.action);
  }} />;
  return { ask, merging, note, failure, dialog };
}

type Rows = { items: InboxItem[]; now: number; hash: string; onGo: (path: string) => void };

export function InboxList({ items, now, hash, onGo, merging, onMerge }: Rows & {
  merging: boolean; onMerge: (action: MergeAction) => void;
}) {
  const link = (address: string, text: string, className?: string) =>
    <a className={className} href={address + hash} onClick={event => follow(event, address + hash, onGo)}>{text}</a>;
  function action({ action, kind }: InboxItem) {
    if (action.type === 'agents') return link('/agents', kind === 'agent-resume' ? 'Resume agent' : 'Open agent', 'button');
    if (action.type === 'tools') return link('/tools', 'Open Tools', 'button');
    if (action.type === 'link') return <a className="button" href={action.url} target="_blank" rel="noreferrer">{kind === 'mockups' ? 'Open mockups' : 'Open run'}</a>;
    if (action.type === 'merge') return <button type="button" disabled={merging} onClick={() => onMerge(action)}>Merge</button>;
    return null;
  }
  return <ul className="rows inbox">{items.map(item => {
    const [label, color] = labels[item.kind] ?? [item.kind.toUpperCase(), 'muted'];
    const where = [item.repo ?? item.place, item.number && `#${item.number}`].filter(Boolean).join(' ');
    return <li key={item.id}>
      <span className={`chip ${color}`}>{label}</span>
      <span className="what">{item.repo ? link(repoPath(item.repo), where) : <span className="secondary">{where}</span>}{' '}
        <span>{item.title}</span></span>
      {item.since > 0 && <span className="muted">{ago(new Date(item.since).toISOString(), now)} ago</span>}
      {action(item)}
    </li>;
  })}</ul>;
}

export type Notifications = { on: boolean; problem: string; onToggle: () => void };

export function Inbox({ items, repos, status, hash, onGo, merge, notifications }: {
  items?: InboxItem[]; repos: Repo[]; status: Status; hash: string; onGo: (path: string) => void;
  merge: Merge; notifications: Notifications;
}) {
  const merger = useInboxMerge(repos, merge);
  const totals = items?.length ? `${items.length} ${items.length === 1 ? 'item' : 'items'}, newest first` : undefined;
  const error = [status.error, merger.failure, notifications.problem].filter(Boolean).join(' · ');
  return <>
    <Header title="Inbox" totals={totals} note={merger.note} status={{ ...status, error }}>
      <button type="button" aria-pressed={notifications.on} onClick={notifications.onToggle}>
        Notifications: {notifications.on ? 'on' : 'off'}</button>
    </Header>
    {items && (items.length
      ? <InboxList items={items} now={status.now} hash={hash} onGo={onGo} merging={merger.merging} onMerge={merger.ask} />
      : <p className="empty">Nothing needs you right now.</p>)}
    {merger.dialog}
  </>;
}
